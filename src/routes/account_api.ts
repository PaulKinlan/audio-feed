/**
 * Sign-in and account API (audio-feed-8fc).
 *
 * Every route here is cookie-authenticated or mints the cookie, so every one of
 * them checks Origin first: a POST from another site is refused before anything
 * is read. Admin routes live in compose.ts behind `adminGate`, which accepts an
 * admin session OR the admin token.
 */

import type { AppContext } from "../app.ts";
import type { Handler } from "../router.ts";
import { resolveOrigin } from "../origin.ts";
import { MAX_ACCOUNT_BODY_BYTES, payloadTooLarge, readCappedJson } from "../http.ts";
export { MAX_ACCOUNT_BODY_BYTES, payloadTooLarge };
import {
  clearSessionCookie,
  createSession,
  endSession,
  issueSetupLink,
  peekSetupLink,
  sameOrigin,
  sameSiteRead,
  sessionCookie,
  sessionUser,
} from "../auth/sessions.ts";
import {
  authenticationOptions,
  finishAuthentication,
  finishRegistration,
  PasskeyError,
  registrationOptions,
  relyingParty,
} from "../auth/passkeys.ts";
import {
  approveUser,
  createUser,
  getUserByEmail,
  isValidEmail,
  normaliseEmail,
  rotateFeedToken,
  tokensMatch,
  updatePreferences,
} from "../auth/users.ts";
import {
  createAdminAuthLimiter,
  extractClientIp,
  type FailedAuthLimiter,
  guardSecretAuth,
  SlidingWindowRateLimiter,
} from "../auth/rate_limit.ts";
import { subscribeToFeed, SubscriptionLimitError } from "../ingest/feed.ts";
import { MAX_OPML_BYTES, normalizeOpmlUrl, parseOpml, renderOpml } from "../ingest/opml.ts";
export { MAX_OPML_BYTES };
import {
  bulkDeleteFailedEpisodes,
  bulkRetryFailedEpisodes,
  DEFAULT_BULK_FAILED_DELETE,
  DEFAULT_BULK_FAILED_RETRY,
} from "../compose/account.ts";
import {
  buildScriptView,
  isScriptEditable,
  MAX_SCRIPT_BODY_BYTES,
  validateScriptEdit,
} from "../compose/episode_script.ts";
import { screenErrorForLogging } from "../observability/error_screen.ts";
import {
  articleUrl,
  type DiscoveredFeed,
  discoverFeeds as discoverFeedsOnPage,
  type ExtractedArticle,
  IngestError,
} from "../ingest/url.ts";
import { GEMINI_TTS_VOICES } from "../tts/gemini.ts";
import { isNarrationStyleId, type NarrationStyleId } from "../tts/styles.ts";
import {
  type AudioMode,
  CODE_HANDLINGS,
  type CodeHandling,
  DEFAULT_CODE_HANDLING,
  isAudioMode,
  isSynthesisAuthorized,
  PLAYBACK_MAX_RATE,
  PLAYBACK_MIN_RATE,
  type Source,
  type User,
} from "../types.ts";

export interface AccountHandlers {
  loginOptions: Handler<AppContext>;
  loginVerify: Handler<AppContext>;
  registerOptions: Handler<AppContext>;
  registerVerify: Handler<AppContext>;
  bootstrap: Handler<AppContext>;
  logout: Handler<AppContext>;
  profile: Handler<AppContext>;
  rotateToken: Handler<AppContext>;
  addSource: Handler<AppContext>;
  updateSourcePreferences: Handler<AppContext>;
  exportOpml: Handler<AppContext>;
  importOpml: Handler<AppContext>;
  discoverFeed: Handler<AppContext>;
  deleteSource: Handler<AppContext>;
  deletePasskey: Handler<AppContext>;
  regenerateEpisode: Handler<AppContext>;
  regenerateOutdated: Handler<AppContext>;
  bulkFailedEpisodes: Handler<AppContext>;
  /** Wave M3: read an episode's script (`GET /api/account/episodes/:episodeId/script`). */
  getEpisodeScript: Handler<AppContext>;
  /** Wave M3: edit the script/style/voice and re-queue (`POST .../:episodeId/script`). */
  updateEpisodeScript: Handler<AppContext>;
}

export interface AccountDeps {
  feedTransport?: (url: URL, signal: AbortSignal) => Promise<Response>;
  fetchArticle?: (url: string, signal?: AbortSignal) => Promise<ExtractedArticle>;
  /** Test seam for the discovery read; production uses the SSRF-safe helper. */
  discoverFeeds?: (
    url: string,
    signal?: AbortSignal,
  ) => Promise<{ url: string; title: string; feeds: DiscoveredFeed[] }>;
  /** compose.ts's shared source deletion, scoped to `userId`. */
  deleteUserSource: (req: Request, userId: string, sourceId: string) => Promise<Response>;
  /** compose.ts's shared regenerate, outdated scope; resolves the number queued. */
  regenerateOutdated: (userId: string, scope?: "outdated" | "all" | "failed") => Promise<number>;
  /** Test seam: shared failed admin auth rate limiter (audio-feed-bns). */
  adminAuthLimiter?: FailedAuthLimiter;
  /** Test seam: custom token comparison for lockout ordering verification (audio-feed-pymwh). */
  compareAdminToken?: (provided: string, expected: string) => boolean | Promise<boolean>;
}

const NO_STORE = { "cache-control": "no-store" };

function reply(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

function baseUrl(ctx: AppContext, req: Request): string {
  return resolveOrigin(ctx.config, req).baseUrl;
}

/** The CSRF wall. `null` means the request came from this origin. */
function crossOrigin(ctx: AppContext, req: Request): Response | null {
  return sameOrigin(req, baseUrl(ctx, req))
    ? null
    : reply({ error: "Cross-origin request refused." }, 403);
}

/** The signed-in user for a state change: 401 without a session, 403 from elsewhere. */
async function signedIn(ctx: AppContext, req: Request): Promise<User | Response> {
  const user = await sessionUser(ctx.stores.metadata, req);
  if (!user) return reply({ error: "Sign in first." }, 401);
  return crossOrigin(ctx, req) ?? user;
}

/**
 * Per-subscriber limit on feed discovery requests (audio-feed-oq4pz).
 *
 * 30 requests per 5-minute sliding window allows a user to explore and add feeds normally,
 * while preventing an automated loop or malicious subscriber from using the server as an
 * unbounded outbound fetch proxy.
 */
export const DISCOVER_FEED_RATE = { maxRequests: 30, windowMs: 5 * 60 * 1000 } as const;

/** The window's namespace, so it cannot swap rows with another limiter. */
const DISCOVER_FEED_WINDOW = "discover_feed";

/** Per-subscriber limit on bulk OPML import requests to bound outbound feed-validation traffic. */
export const OPML_IMPORT_RATE = { maxRequests: 10, windowMs: 5 * 60 * 1000 } as const;
const OPML_IMPORT_WINDOW = "opml_import";

/**
 * Per-address limit on the anonymous challenge write (audio-feed-plmhk).
 *
 * `loginOptions` is public by design — it is how a stranger starts signing in — and every
 * request it serves writes a KV challenge row (`authenticationOptions` -> `putChallenge`,
 * TTL 5 minutes, `CHALLENGE_TTL_MS`). The Origin wall refuses browser CSRF, not a direct
 * caller, who can send any Origin it likes, so nothing bounded how often one client could
 * spend those writes.
 *
 * The pattern is the one the `/listen` capability GETs use (audio-feed-l11jx): one
 * `SlidingWindowRateLimiter`, keyed on the client address, windowed in the shared store so the
 * bound holds across isolates, and checked BEFORE the handler mints a challenge. A refused
 * request therefore costs one rate-window write and no challenge row.
 *
 * The numbers:
 *
 * - 60 per 5 minutes = 12 a minute per address. A sign-in attempt needs exactly ONE challenge,
 *   and a person who closes the biometric prompt and retries needs two or three, so 20 people
 *   behind one address (a household, an office NAT) each trying three times still fits inside
 *   one window. It is the same quota as `LISTEN_PAGE_RATE`, deliberately: a sign-in attempt is a
 *   page-level action, not a poll.
 * - The window equals the challenge TTL (5 minutes), so one address can never hold more live
 *   challenge rows than the quota allows: the bound is 60 rows per address, written at most
 *   12 times a minute, instead of unbounded writes at line rate.
 * - Keyed on the ADDRESS and nothing else: an anonymous caller has no identity yet, so a
 *   per-token key would either not exist or be attacker-chosen. `extractClientIp` already maps
 *   clients with no usable address to `UNADDRESSED_CLIENT_KEY`, which the limiter gives its own
 *   deployment-sized bucket (audio-feed-0t8el) rather than one shared per-client quota.
 */
export const LOGIN_OPTIONS_RATE = { maxRequests: 60, windowMs: 5 * 60 * 1000 } as const;

/** The window's namespace, so it cannot swap rows with another limiter (audio-feed-2zvc). */
const LOGIN_OPTIONS_WINDOW = "login_options";

/**
 * The largest JSON body an account or ceremony route will read (audio-feed-81v7j).
 *
 * `loginVerify` and `registerOptions` are public and parse a body before any credential check,
 * so the cap is the only thing standing between a stranger and an arbitrary allocation. 16 KiB
 * is roughly ten times a real WebAuthn assertion (a clientDataJSON plus authenticator data and
 * signature is around a kilobyte) and comfortably holds a registration attestation carrying an
 * x5c certificate chain, so no genuine ceremony is anywhere near it, while an oversized body is
 * refused before it is buffered. The pattern is cwv.ts's (audio-feed-6q9g): a declared
 * `content-length` is a cheap fast path, and the read is bounded by construction.
 */
/**
 * Parse a JSON body, bounded by `MAX_ACCOUNT_BODY_BYTES` before anything is accumulated.
 *
 * Every caller here sends a small object — a setup link, a display name, a WebAuthn response — and
 * two of them (`loginVerify`, `registerOptions`) are public and parse before any credential check,
 * so the cap is applied at this one read rather than per route (audio-feed-81v7j). The refusal is
 * thrown as `HttpError`, which the router already turns into a response, so each call site keeps
 * its existing shape: a normal body is parsed exactly as before and an oversized one never is.
 */
const body = readCappedJson;

export function createAccountHandlers(ctx: AppContext, deps: AccountDeps): AccountHandlers {
  const store = ctx.stores.metadata;

  const signInResponse = async (user: User, status = 200) => {
    const secret = await createSession(store, user.id);
    return reply(
      { ok: true, displayName: user.displayName, isAdmin: user.isAdmin },
      status,
      { "set-cookie": sessionCookie(secret) },
    );
  };

  /** Shared source-subscription path used by both single-feed add and OPML bulk import. */
  const subscribeAccountFeed = (
    user: User,
    input: {
      feedUrl: string;
      title?: string;
      modes?: AudioMode[];
      narrationStyle?: NarrationStyleId;
    },
    maxItems: number,
  ) =>
    subscribeToFeed(
      ctx,
      {
        userId: user.id,
        feedUrl: input.feedUrl,
        title: input.title,
        modes: input.modes,
        narrationStyle: input.narrationStyle,
      },
      { transport: deps.feedTransport, fetchArticle: deps.fetchArticle, maxItems },
    );

  return {
    loginOptions: async ({ req, remoteAddr }) => {
      const refused = crossOrigin(ctx, req);
      if (refused) return refused;
      // BEFORE the challenge write (audio-feed-plmhk): see LOGIN_OPTIONS_RATE. The refusal is
      // prose rather than `problem()`'s machine title because the sign-in page's `post()` shows
      // `error` to the person verbatim (`PASSKEY_CLIENT`, src/routes/shell.ts) — every other
      // refusal in this file reads the same way — and it carries the `retry-after` header the
      // listen and cwv refusals use, so a client is told when the window opens again.
      const limit = await new SlidingWindowRateLimiter(
        LOGIN_OPTIONS_RATE,
        store,
        LOGIN_OPTIONS_WINDOW,
      ).check(extractClientIp(req, Boolean(ctx.config.trustProxyHeaders), remoteAddr));
      if (!limit.allowed) {
        return reply(
          {
            error: "Too many sign-in attempts from this network. Wait a few minutes and try again.",
          },
          429,
          { "retry-after": String(Math.max(1, Math.ceil(limit.resetMs / 1000))) },
        );
      }
      return reply(
        await authenticationOptions(
          store,
          relyingParty(baseUrl(ctx, req), ctx.config.webAuthnRpId),
        ),
      );
    },

    loginVerify: async ({ req }) => {
      const refused = crossOrigin(ctx, req);
      if (refused) return refused;
      try {
        // deno-lint-ignore no-explicit-any
        const response = (await body(req)) as any;
        const user = await finishAuthentication(
          store,
          relyingParty(baseUrl(ctx, req), ctx.config.webAuthnRpId),
          response,
        );
        return await signInResponse(user);
      } catch (error) {
        if (error instanceof PasskeyError) return reply({ error: error.message }, error.status);
        throw error;
      }
    },

    registerOptions: async ({ req }) => {
      const refused = crossOrigin(ctx, req);
      if (refused) return refused;
      const { setupToken } = await body(req);
      const rp = relyingParty(baseUrl(ctx, req), ctx.config.webAuthnRpId);
      let user: User | null;
      let token: string | undefined;
      if (typeof setupToken === "string" && setupToken) {
        const link = await peekSetupLink(store, setupToken);
        user = link ? await store.getUser(link.userId) : null;
        if (!user) {
          return reply({ error: "This setup link has already been used or has expired." }, 400);
        }
        token = setupToken;
      } else {
        // Adding another passkey from a signed-in session.
        user = await sessionUser(store, req);
        if (!user) return reply({ error: "Sign in first, or use a setup link." }, 401);
      }
      return reply({
        options: await registrationOptions(store, rp, user, token),
        user: { displayName: user.displayName, email: user.email },
      });
    },

    registerVerify: async ({ req }) => {
      const refused = crossOrigin(ctx, req);
      if (refused) return refused;
      try {
        // deno-lint-ignore no-explicit-any
        const response = (await body(req)) as any;
        const user = await finishRegistration(
          store,
          relyingParty(baseUrl(ctx, req), ctx.config.webAuthnRpId),
          response,
        );
        // Already signed in as this user (adding a passkey): keep the session.
        const current = await sessionUser(store, req);
        if (current?.id === user.id) return reply({ ok: true }, 201);
        return await signInResponse(user, 201);
      } catch (error) {
        if (error instanceof PasskeyError) return reply({ error: error.message }, error.status);
        throw error;
      }
    },

    bootstrap: async ({ req, remoteAddr }) => {
      const refused = crossOrigin(ctx, req);
      if (refused) return refused;
      const { adminToken, email } = await body(req);
      if (typeof adminToken !== "string" || !adminToken.trim()) {
        return reply({ error: "Admin token is required." }, 400);
      }
      if (typeof email !== "string" || !email.trim()) {
        return reply({ error: "Email is required." }, 400);
      }
      const normalised = normaliseEmail(email.trim());
      if (!isValidEmail(normalised)) {
        return reply({ error: "Valid email is required." }, 400);
      }
      const expected = ctx.config.adminToken;
      if (!expected) {
        return reply({ error: "ADMIN_TOKEN is not configured on this server." }, 503);
      }

      // audio-feed-pymwh: throttle failed admin auth attempts BEFORE evaluating secret compare.
      const clientIp = extractClientIp(req, ctx.config.trustProxyHeaders ?? false, remoteAddr);
      // Shared through the store, so this path and adminGate count against ONE
      // bound even on different isolates (audio-feed-2zvc).
      const limiter = deps.adminAuthLimiter ?? createAdminAuthLimiter(ctx.stores.metadata);

      const denied = await guardSecretAuth({
        limiter,
        clientKey: clientIp,
        compare: () =>
          deps.compareAdminToken
            ? deps.compareAdminToken(adminToken.trim(), expected)
            : tokensMatch(adminToken.trim(), expected),
        onLockedOut: (retryAfterSec) =>
          reply(
            { error: "Too many failed admin authentication attempts. Please try again later." },
            429,
            { "retry-after": retryAfterSec.toString() },
          ),
        onUnauthorized: (attempt) => {
          const headers: Record<string, string> = {};
          if (attempt.remaining === 0) {
            headers["retry-after"] = Math.max(1, Math.ceil(attempt.resetMs / 1000)).toString();
          }
          return reply({ error: "Invalid admin token." }, 401, headers);
        },
      });
      if (denied) return denied;

      const existingUser = await getUserByEmail(store, normalised);
      if (existingUser) {
        // Paul's ruling (audio-feed-xw7): an account that already exists must NOT
        // be re-bootstrapped — do not silently promote, reinstate, or approve it.
        // Bootstrap is strictly for enrolling the initial admin account. Existing
        // accounts must sign in or be managed via the admin console / setup links.
        return reply(
          {
            error:
              "An account already exists for this email. Bootstrap cannot re-enroll or promote existing accounts.",
          },
          409,
        );
      }

      const created = await createUser(store, {
        email: normalised,
        isAdmin: true,
      });
      const user = await approveUser(store, created.id, "bootstrap");

      const { token: setupToken, expiresAt } = await issueSetupLink(store, user.id, "bootstrap");
      return reply({
        ok: true,
        setupToken,
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          isAdmin: user.isAdmin,
        },
        expiresAt,
      });
    },

    logout: async ({ req }) => {
      const refused = crossOrigin(ctx, req);
      if (refused) return refused;
      await endSession(store, req);
      const headers = { "set-cookie": clearSessionCookie() };
      // The header's sign-out is a plain form, so it works with scripting off.
      if (!(req.headers.get("content-type") ?? "").includes("application/json")) {
        return new Response(null, {
          status: 303,
          headers: { ...NO_STORE, ...headers, location: "/" },
        });
      }
      return reply({ ok: true }, 200, headers);
    },

    profile: async ({ req }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      const { displayName, voice } = await body(req);
      if (displayName !== undefined && typeof displayName !== "string") {
        return reply({ error: "Display name must be text." }, 400);
      }
      if (typeof displayName === "string" && displayName.trim().length > 80) {
        return reply({ error: "Keep the display name under 80 characters." }, 400);
      }
      if (
        voice !== undefined && voice !== "" &&
        !(GEMINI_TTS_VOICES as readonly unknown[]).includes(voice)
      ) {
        return reply({ error: "Unknown voice." }, 400);
      }
      const updated = await updatePreferences(store, user.id, {
        displayName: displayName as string | undefined,
        voice: voice as string | undefined,
      });
      return reply({ displayName: updated.displayName, voice: updated.voice ?? null });
    },

    rotateToken: async ({ req }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      const updated = await rotateFeedToken(store, user.id);
      return reply({ feedToken: updated.feedToken });
    },

    addSource: async ({ req }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      // Subscribing queues synthesis, which is the part that costs money.
      if (user.status !== "approved") {
        return reply({ error: "Your account is waiting for approval." }, 403);
      }
      const input = await body(req);
      let feedUrl: string;
      try {
        feedUrl = articleUrl(String(input.feedUrl ?? "")).href;
      } catch (error) {
        const status = error instanceof IngestError ? error.status : 400;
        return reply({ error: "That does not look like a fetchable feed URL." }, status);
      }
      let modes: AudioMode[] | undefined;
      if (Array.isArray(input.modes)) {
        modes = input.modes.filter((m): m is AudioMode => isAudioMode(m));
        if (modes.length === 0) return reply({ error: "Choose direct, deepdive, or both." }, 400);
      }
      let narrationStyle: NarrationStyleId | undefined;
      if (
        input.narrationStyle !== undefined &&
        input.narrationStyle !== null &&
        input.narrationStyle !== ""
      ) {
        if (!isNarrationStyleId(input.narrationStyle)) {
          return reply(
            { error: 'Narration style must be "standard", "brief", or "walkthrough".' },
            400,
          );
        }
        narrationStyle = input.narrationStyle;
      }
      try {
        const { source, poll } = await subscribeAccountFeed(
          user,
          {
            feedUrl,
            title: typeof input.title === "string" && input.title.trim()
              ? input.title.trim()
              : undefined,
            modes,
            narrationStyle,
          },
          5,
        );
        return reply(
          {
            source: {
              id: source.id,
              title: source.title,
              ...(source.narrationStyle ? { narrationStyle: source.narrationStyle } : {}),
            },
            poll,
          },
          201,
        );
      } catch (error) {
        // audio-feed-rt6q6: this response is read by the account holder, so its message must
        // be one this codebase wrote. An IngestError detail is authored for the user ("That
        // URL is not an RSS or Atom feed.") and is shown as-is — the same rule the sibling
        // discoverFeed handler below applies, and the same split bcf40e39 landed for the
        // /api/sources subscriber path. Anything else is a store, provider or transport
        // failure whose text can carry a store key, a bucket path or a provider message, so
        // it is screened into the log seam (the same screen src/server.ts applies to an
        // unhandled error) and answered with a fixed detail instead of the throw.
        //
        // The sibling site is `createCreateSourceHandler` in src/compose/feeds.ts (POST
        // /api/sources). Do NOT tidy it away as a duplicate of this one, or this one as a
        // duplicate of it: the callers are disjoint - this route requires a session cookie
        // and a same-origin request and ignores a feed token, that one reads the token and
        // ignores the cookie - so deleting either leaves a real caller with no guard. What
        // must stay identical in both is the rule: an IngestError keeps its own message AND
        // status, everything else is the fixed detail plus 502, and the throw reaches the log
        // only through screenErrorForLogging. audio-feed-hoodo drives both routes so a drift
        // reds a test rather than reaching a user.
        if (error instanceof IngestError) {
          return reply({ error: error.message }, error.status ?? 422);
        }
        const screened = screenErrorForLogging(error);
        console.warn(
          `[audio-feed] source add failed for user ${user.id}: ${screened.message}`,
        );
        return reply({ error: "Could not subscribe to that feed." }, 502);
      }
    },

    updateSourcePreferences: async ({ req, params }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      const rawSourceId = (params.sourceId ?? "").trim();
      if (!rawSourceId) return reply({ error: "Unknown source." }, 404);
      let existing = await store.getSource(user.id, rawSourceId);
      if (!existing && rawSourceId.includes("%")) {
        try {
          const decoded = decodeURIComponent(rawSourceId);
          if (decoded !== rawSourceId) {
            existing = await store.getSource(user.id, decoded);
          }
        } catch {
          // Malformed percent-encoding: fall through to 404.
        }
      }
      if (!existing || existing.userId !== user.id) {
        return reply({ error: "Unknown source." }, 404);
      }

      const input = await body(req);
      const updated: Source = {
        ...existing,
        voices: { ...(existing.voices ?? {}) },
      };

      if (input.voice !== undefined) {
        if (input.voice === null || input.voice === "") {
          delete updated.voice;
          delete updated.voices.direct;
        } else if (
          typeof input.voice === "string" &&
          (GEMINI_TTS_VOICES as readonly string[]).includes(input.voice)
        ) {
          updated.voice = input.voice;
          updated.voices.direct = input.voice;
        } else {
          return reply({ error: "Unknown voice." }, 400);
        }
      }

      if (input.playbackRate !== undefined) {
        if (input.playbackRate === null) {
          delete updated.playbackRate;
        } else if (
          typeof input.playbackRate === "number" &&
          Number.isFinite(input.playbackRate) &&
          input.playbackRate >= PLAYBACK_MIN_RATE &&
          input.playbackRate <= PLAYBACK_MAX_RATE
        ) {
          updated.playbackRate = Math.round(input.playbackRate * 100) / 100;
        } else {
          return reply({ error: "Playback speed must be between 0.5x and 3.0x." }, 400);
        }
      }

      if (input.modes !== undefined) {
        if (
          !Array.isArray(input.modes) ||
          input.modes.length === 0 ||
          !input.modes.every((m) => isAudioMode(m))
        ) {
          return reply({ error: "Choose direct, deepdive, or both." }, 400);
        }
        const deduped: AudioMode[] = [];
        for (const mode of input.modes) {
          if (!deduped.includes(mode)) deduped.push(mode);
        }
        updated.modes = deduped;
      }

      if (input.codeHandling !== undefined) {
        if (
          typeof input.codeHandling !== "string" ||
          !(CODE_HANDLINGS as readonly string[]).includes(input.codeHandling)
        ) {
          return reply({ error: 'Code handling must be "skip" or "explain".' }, 400);
        }
        updated.codeHandling = input.codeHandling as CodeHandling;
      }

      if (input.narrationStyle !== undefined) {
        if (input.narrationStyle === null || input.narrationStyle === "") {
          delete updated.narrationStyle;
        } else if (isNarrationStyleId(input.narrationStyle)) {
          updated.narrationStyle = input.narrationStyle;
        } else {
          return reply(
            { error: 'Narration style must be "standard", "brief", or "walkthrough".' },
            400,
          );
        }
      }

      await store.putSource(updated);
      return reply({
        ok: true,
        source: {
          id: updated.id,
          title: updated.title,
          voice: updated.voice ?? null,
          playbackRate: updated.playbackRate ?? null,
          modes: updated.modes,
          codeHandling: updated.codeHandling ?? DEFAULT_CODE_HANDLING,
          ...(updated.narrationStyle !== undefined
            ? { narrationStyle: updated.narrationStyle }
            : {}),
        },
      });
    },

    exportOpml: async ({ req }) => {
      const user = await sessionUser(store, req);
      if (!user) return reply({ error: "Sign in first." }, 401);
      if (!sameSiteRead(req, baseUrl(ctx, req))) {
        return reply({ error: "Cross-origin request refused." }, 403);
      }
      const sources = await store.listSources(user.id);
      const xml = renderOpml(sources, {
        title: `${user.displayName} — Audio Feed`,
        ownerName: user.displayName,
        ownerEmail: user.email,
      });
      return new Response(xml, {
        status: 200,
        headers: {
          "content-type": "application/xml; charset=utf-8",
          "content-disposition": 'attachment; filename="audio-feed-subscriptions.opml"',
          "cache-control": "private, no-store",
        },
      });
    },

    importOpml: async ({ req }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      if (user.status !== "approved") {
        return reply({ error: "Your account is waiting for approval." }, 403);
      }
      const limit = await new SlidingWindowRateLimiter(
        OPML_IMPORT_RATE,
        store,
        OPML_IMPORT_WINDOW,
      ).check(user.id);
      if (!limit.allowed) {
        return reply(
          { error: "Too many OPML imports. Please wait a moment and try again." },
          429,
          { "retry-after": String(Math.max(1, Math.ceil(limit.resetMs / 1000))) },
        );
      }

      const input = await readCappedJson(req, MAX_OPML_BYTES);
      if (typeof input.opml !== "string" || !input.opml.trim()) {
        return reply({ error: "Provide an OPML document to import." }, 400);
      }
      if (input.mode !== undefined && input.mode !== "" && !isAudioMode(input.mode)) {
        return reply({ error: "Choose direct or deepdive." }, 400);
      }
      let narrationStyle: NarrationStyleId | undefined;
      if (
        input.narrationStyle !== undefined &&
        input.narrationStyle !== null &&
        input.narrationStyle !== ""
      ) {
        if (!isNarrationStyleId(input.narrationStyle)) {
          return reply(
            { error: 'Narration style must be "standard", "brief", or "walkthrough".' },
            400,
          );
        }
        narrationStyle = input.narrationStyle;
      }
      const mode: AudioMode = isAudioMode(input.mode) ? input.mode : "direct";
      const modes: AudioMode[] = [mode];

      const parsed = parseOpml(input.opml);
      if (!parsed.hasOpmlStructure) {
        return reply({ error: "That file does not look like a valid OPML document." }, 400);
      }

      const existingSources = await store.listSources(user.id);
      const existingUrls = new Set<string>();
      for (const s of existingSources) {
        if (!s.feedUrl) continue;
        existingUrls.add(s.feedUrl);
        const norm = normalizeOpmlUrl(s.feedUrl);
        if (norm) existingUrls.add(norm);
      }

      let added = 0;
      let skipped = 0;
      const failed: Array<{ url: string; reason: string }> = [...parsed.invalid];
      const addedSources: Array<{
        id: string;
        title: string;
        feedUrl: string;
        modes: AudioMode[];
        narrationStyle?: NarrationStyleId;
        lastPolledAt?: string;
      }> = [];
      let sourceCapError: string | null = null;

      for (const entry of parsed.feeds) {
        let feedUrl: string;
        try {
          feedUrl = articleUrl(entry.xmlUrl).href;
        } catch (error) {
          failed.push({
            url: entry.xmlUrl,
            reason: error instanceof IngestError
              ? error.message
              : "That does not look like a fetchable feed URL.",
          });
          continue;
        }
        if (existingUrls.has(feedUrl) || existingUrls.has(entry.xmlUrl)) {
          skipped++;
          continue;
        }
        if (sourceCapError !== null) {
          failed.push({ url: feedUrl, reason: sourceCapError });
          continue;
        }
        try {
          const { source } = await subscribeAccountFeed(
            user,
            { feedUrl, title: entry.title, modes, narrationStyle },
            1,
          );
          added++;
          existingUrls.add(feedUrl);
          addedSources.push({
            id: source.id,
            title: source.title,
            feedUrl: source.feedUrl ?? feedUrl,
            modes: source.modes,
            ...(source.narrationStyle ? { narrationStyle: source.narrationStyle } : {}),
            lastPolledAt: source.lastPolledAt,
          });
        } catch (error) {
          if (error instanceof SubscriptionLimitError) {
            sourceCapError = error.message;
            failed.push({ url: feedUrl, reason: error.message });
          } else if (error instanceof IngestError) {
            failed.push({ url: feedUrl, reason: error.message });
          } else {
            const screened = screenErrorForLogging(error);
            console.warn(
              `[audio-feed] opml source import failed for user ${user.id}: ${screened.message}`,
            );
            failed.push({ url: feedUrl, reason: "Could not subscribe to that feed." });
          }
        }
      }

      return reply({
        added,
        skipped,
        failed,
        sources: addedSources,
        truncated: parsed.truncated,
      });
    },

    /**
     * Feed discovery for the account page (audio-feed-6hw, audio-feed-oq4pz).
     *
     * POST with same-origin CSRF protection (`signedIn`). It fetches a page the
     * SIGNED-IN person asked for, through the same guards as article fetching
     * (`articleUrl` + `publicLookup` + bounded read + per-hop redirect re-validation),
     * rate-limited per subscriber, and answers with feed URLs only.
     */
    discoverFeed: async ({ req }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      const limit = await new SlidingWindowRateLimiter(
        DISCOVER_FEED_RATE,
        store,
        DISCOVER_FEED_WINDOW,
      ).check(user.id);
      if (!limit.allowed) {
        return reply(
          { error: "Too many feed discovery requests. Please wait a moment." },
          429,
          { "retry-after": String(Math.max(1, Math.ceil(limit.resetMs / 1000))) },
        );
      }
      const input = (await body(req)) as { url?: unknown };
      const target = typeof input?.url === "string" && input.url.trim()
        ? input.url.trim()
        : new URL(req.url).searchParams.get("url") ?? "";
      try {
        const page = articleUrl(target);
        const found = await (deps.discoverFeeds ?? discoverFeedsOnPage)(page.href);
        // The helper already validates every candidate; this re-validates at the
        // boundary so a future seam cannot widen what a page reads back — the
        // check that matters is `articleUrl` (public http(s), no credentials or
        // odd port), not a scheme prefix.
        const feeds = (found.feeds ?? []).flatMap((feed) => {
          try {
            return [{ ...feed, url: articleUrl(feed.url).href }];
          } catch {
            return [];
          }
        });
        return reply({ url: found.url, title: found.title, feeds });
      } catch (error) {
        const status = error instanceof IngestError ? error.status : 400;
        const message = error instanceof IngestError
          ? error.message
          : "That does not look like a page to read feeds from.";
        return reply({ error: message }, status);
      }
    },

    deleteSource: async ({ req, params }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      return await deps.deleteUserSource(req, user.id, params.sourceId ?? "");
    },

    deletePasskey: async ({ req, params }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      // The last-passkey guard lives in the store, where the count and the
      // delete are one step; checking here first would race a second delete.
      const outcome = await store.deleteCredential(user.id, params.id ?? "");
      if (outcome === "missing") return reply({ error: "Unknown passkey." }, 404);
      if (outcome === "last") {
        return reply({ error: "This is your only passkey. Add another before removing it." }, 409);
      }
      return reply({ ok: true });
    },

    // Regenerating is TTS spend: owner only, approved only (audio-feed-ktn, audio-feed-6y9).
    regenerateEpisode: async ({ req, params }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      if (!isSynthesisAuthorized(user)) {
        return reply({ error: "Your account is not approved for audio." }, 403);
      }
      const episodeId = params.episodeId ?? "";
      const ep = await store.getEpisode(user.id, episodeId);
      if (!ep) {
        return reply({ error: "Unknown episode." }, 404);
      }
      // audio-feed-6y9: retry failed episodes or requeue ready episodes (audio-feed-1ib3: retry stale synthesizing claims)
      const queued = (ep.status === "failed" || ep.status === "synthesizing")
        ? await store.retryEpisode(user.id, episodeId)
        : await store.requeueEpisode(user.id, episodeId);
      if (queued && ctx.triggerSynthesis) {
        try {
          await ctx.triggerSynthesis(queued.id, user.id, { fresh: true });
        } catch (err) {
          console.warn(`[audio-feed] workflow retry trigger failed for episode ${queued.id}:`, err);
        }
      }
      return reply({ ok: true, queued: queued ? 1 : 0 });
    },

    // Wave M3 — Pre-TTS script inspection. A same-site READ: session required, and the episode is
    // looked up under the SESSION's user id, so another subscriber's episode id is a plain 404.
    getEpisodeScript: async ({ req, params }) => {
      const user = await sessionUser(store, req);
      if (!user) return reply({ error: "Sign in first." }, 401);
      if (!sameSiteRead(req, baseUrl(ctx, req))) {
        return reply({ error: "Cross-origin request refused." }, 403);
      }
      const ep = await store.getEpisode(user.id, params.episodeId ?? "");
      if (!ep) return reply({ error: "Unknown episode." }, 404);
      const article = ep.mode === "direct" && !ep.editedScript && ep.articleId
        ? await store.getArticle(user.id, ep.articleId).catch(() => null)
        : null;
      return reply({ ok: true, script: buildScriptView(ep, article) });
    },

    // Wave M3 — Edit & Re-Synthesize. TTS spend, so owner-only + approved-only + Origin wall, the
    // same posture as regenerateEpisode. The edit is applied INSIDE the store's atomic
    // requeue/retry transition (EpisodeEditPatch), then the existing workflow trigger runs.
    updateEpisodeScript: async ({ req, params }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      if (!isSynthesisAuthorized(user)) {
        return reply({ error: "Your account is not approved for audio." }, 403);
      }
      const episodeId = params.episodeId ?? "";
      const ep = await store.getEpisode(user.id, episodeId);
      if (!ep) return reply({ error: "Unknown episode." }, 404);
      if (!isScriptEditable(ep)) {
        return reply({
          error: "This episode is already queued or synthesizing. Try again when it finishes.",
        }, 409);
      }
      if (!(req.headers.get("content-type") ?? "").includes("application/json")) {
        return reply({ error: "Send the script as application/json." }, 415);
      }
      const input = await readCappedJson(req, MAX_SCRIPT_BODY_BYTES);
      const result = validateScriptEdit(input, ep);
      if (!result.ok) return reply({ error: result.error }, 400);

      const queued = ep.status === "failed"
        ? await store.retryEpisode(user.id, episodeId, result.patch)
        : await store.requeueEpisode(user.id, episodeId, result.patch);
      if (!queued) {
        // A concurrent transition won the compare-and-swap; nothing was written.
        return reply({ error: "The episode changed while saving. Reload and try again." }, 409);
      }
      if (ctx.triggerSynthesis) {
        try {
          await ctx.triggerSynthesis(queued.id, user.id, { fresh: true });
        } catch (err) {
          console.warn(`[audio-feed] workflow script-edit trigger failed for episode ${queued.id}:`, err);
        }
      }
      return reply({ ok: true, queued: 1, script: buildScriptView(queued, null) });
    },

    regenerateOutdated: async ({ req }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      if (!isSynthesisAuthorized(user)) {
        return reply({ error: "Your account is not approved for audio." }, 403);
      }
      // This route called `req.json()` directly before the cap existed, so it parses whatever the
      // content-type says: a header-less {"scope":"all"} still means "all" (audio-feed-3t01u).
      const b = (await readCappedJson(req, MAX_ACCOUNT_BODY_BYTES, {
        requireJsonContentType: false,
      })) as { scope?: unknown };
      const scope = b.scope === "failed" ? "failed" : b.scope === "all" ? "all" : "outdated";
      return reply({ ok: true, queued: await deps.regenerateOutdated(user.id, scope) });
    },

    bulkFailedEpisodes: async ({ req }) => {
      const user = await signedIn(ctx, req);
      if (user instanceof Response) return user;
      const input = await body(req);
      const action = input.action;
      if (action !== "retry" && action !== "delete") {
        return reply({ error: 'Action must be "retry" or "delete".' }, 400);
      }
      if (action === "retry" && !isSynthesisAuthorized(user)) {
        return reply({ error: "Your account is not approved for audio." }, 403);
      }
      let limit: number | undefined;
      if (input.limit !== undefined) {
        if (
          typeof input.limit !== "number" ||
          !Number.isFinite(input.limit) ||
          Math.trunc(input.limit) < 1
        ) {
          return reply({ error: "Limit must be a positive integer." }, 400);
        }
        limit = Math.trunc(input.limit);
      }
      if (action === "retry") {
        const result = await bulkRetryFailedEpisodes(
          ctx,
          user.id,
          limit ?? DEFAULT_BULK_FAILED_RETRY,
        );
        return reply({
          ok: true,
          action: "retry",
          retried: result.retried,
          queued: result.retried,
          episodeIds: result.episodeIds,
          remainingFailed: result.remainingFailed,
        });
      }
      const result = await bulkDeleteFailedEpisodes(
        ctx,
        user.id,
        limit ?? DEFAULT_BULK_FAILED_DELETE,
      );
      return reply({
        ok: true,
        action: "delete",
        deleted: result.deleted,
        episodeIds: result.episodeIds,
        deletedBlobs: result.deletedBlobs,
        failedBlobs: result.failedBlobs,
        remainingFailed: result.remainingFailed,
      });
    },
  };
}
