/**
 * Application wiring — the single place routes are mounted.
 *
 * Lanes do NOT edit the route table by hand-merging into one function body;
 * that is how three lanes produce three conflicting shells. Instead each lane
 * implements a handler module and passes it in through `AppHandlers`. The route
 * paths, the context object, and the dispatch order live here and stay stable.
 *
 * Route map (paths are contract — feed URLs end up in podcast clients and can
 * never be changed once subscribed):
 *
 *   GET  /                                    homepage, human entry point [f2a]
 *   GET  /health                              liveness
 *   GET  /feed/:token/master.xml              master aggregated feed      [7w6]
 *   GET  /feed/:token/:sourceId/:mode.xml     per-source feed             [7w6]
 *   GET  /audio/:key+                         enclosure bytes (Range)     [0h8]
 *   POST /api/ingest                          Send-to-Audio URL ingest    [by7]
 *   GET  /api/episodes                        own episode listing (auth)   [0h8]
 *   POST /api/admin/users/:id/approve         approval gate               [7wn]
 *   GET  /api/admin/stats                     operational metrics         [ndc]
 *   GET  /login, /account                     passkey sign-in, account    [8fc]
 *   POST /api/auth/*, /api/account/*          sessions and account API    [8fc]
 *   POST /api/account/regenerate, .../episodes/:episodeId/regenerate  own [ktn]
 *   GET/POST /api/account/episodes/:episodeId/script  inspect/edit script  [M3]
 *   GET  /api/admin/users/:id/episodes        episodes + regenerate counts [8oz]
 *   POST /api/admin/users/:id/regenerate      regenerate a feed           [8oz]
 *   POST /api/admin/users/:id/episodes/:episodeId/regenerate  one episode [8oz]
 *
 * Owned by: audio-feed-0h8.
 */

import { applySecurityHeaders, type Handler, Router } from "./router.ts";
import { json, problem } from "./http.ts";
import { handleAudio, notImplemented } from "./routes/audio.ts";
import { sessionUser } from "./auth/sessions.ts";
import { handleHome } from "./routes/home.ts";
import { handleAdmin } from "./routes/admin.ts";
import { handleAdminSubscriberDetail, handleAdminSubscribers } from "./routes/admin_subscribers.ts";
import { handleAdminObservability } from "./routes/admin_observability.ts";
import { handleAdminIssues } from "./routes/admin_issues.ts";
import { handleAdminTelemetry } from "./routes/admin_telemetry.ts";
import { handleLogin } from "./routes/login.ts";
import { handleAccount } from "./routes/account.ts";
import {
  handleAppIconPng,
  handleEpisodeChapters,
  handleFeedArtwork,
  handleListenArticle,
} from "./routes/artwork.ts";
import { handleEpisodeTranscript } from "./routes/transcript.ts";
import {
  handleListen,
  handleListenRetry,
  handleListenStatus,
  renderListenLanding,
} from "./routes/listen.ts";
import {
  handleGetPlaybackState,
  handlePostPlaybackState,
} from "./routes/playback_state.ts";
import { handleAsset } from "./routes/assets.ts";
import { htmlResponse, newCspNonce } from "./routes/csp.ts";
import { handleShare } from "./routes/share.ts";
import { handleIcon, handleManifest, handleRobots, handleServiceWorker } from "./routes/pwa.ts";
import { handleWebAuthnRelatedOrigins } from "./routes/webauthn.ts";
import { handleCspReports } from "./routes/reports.ts";
import type { AppConfig, Stores } from "./config.ts";
import { hostGateRefusal, isHostGateExempt, resolveOrigin } from "./origin.ts";
import type { AccountHandlers } from "./routes/account_api.ts";
import {
  type BriefingHandlers,
  handleGenerateBriefing,
  handleGetBriefing,
  handleUpdateBriefing,
} from "./routes/briefing_api.ts";

export interface AppContext {
  config: AppConfig;
  stores: Stores;
  /**
   * Environment the /health deploy fingerprint reads (default Deno.env) —
   * audio-feed-lnnjd. Tests pass a fake rather than mutating process-global
   * DENO_DEPLOYMENT_ID / GIT_COMMIT_SHA, which every concurrently running
   * module would see.
   */
  env?: { get(key: string): string | undefined };
  /**
   * Optional immediate synthesis trigger (Cloudflare Workflows `EPISODE_WORKFLOW` in prod).
   * Called best-effort whenever an episode is queued, retried, or regenerated so synthesis
   * starts immediately without waiting for the 2-minute cron safety net.
   */
  triggerSynthesis?: (
    episodeId: string,
    userId: string,
    opts?: { fresh?: boolean },
  ) => Promise<void>;
}

/**
 * Lane seams. Every one is optional: the skeleton boots and serves with none of
 * them, returning 501 for the unwired features. That means no lane blocks
 * another, and `main` is always runnable.
 */
export interface AppHandlers {
  /** audio-feed-msw — audition samples for the preferred-voice picker. */
  voiceSample?: Handler<AppContext>;
  /** audio-feed-7w6 — RSS 2.0 / iTunes feed generation. */
  masterFeed?: Handler<AppContext>;
  sourceFeed?: Handler<AppContext>;
  /** audio-feed-by7 — Send-to-Audio URL ingest. */
  ingest?: Handler<AppContext>;
  /** File upload ingest (txt, md, html, pdf). */
  upload?: Handler<AppContext>;
  /** audio-feed-s2pi / obs-1 — the authenticated errors feed and its summary. */
  observabilityErrors?: Handler<AppContext>;
  observabilitySummary?: Handler<AppContext>;
  /** audio-feed-i7vi / obs-4 — the real-user Core Web Vitals beacon. */
  cwvBeacon?: Handler<AppContext>;
  /** audio-feed-7wn — multi-user admin approval. */
  approveUser?: Handler<AppContext>;
  /** audio-feed-z2s — the admin console's subscriber list, creation and suspension. */
  listUsers?: Handler<AppContext>;
  createUser?: Handler<AppContext>;
  suspendUser?: Handler<AppContext>;
  /** audio-feed-2e5 — RSS/Atom subscriptions for a subscriber. */
  listSources?: Handler<AppContext>;
  createSource?: Handler<AppContext>;
  /** audio-feed-0h8 — the subscriber's own episode listing (ownership-gated, nx3o). */
  listEpisodes?: Handler<AppContext>;
  /** audio-feed-e3n — admin subscriber management: sources and token rotation. */
  adminListSources?: Handler<AppContext>;
  adminCreateSource?: Handler<AppContext>;
  adminDeleteSource?: Handler<AppContext>;
  adminRotateToken?: Handler<AppContext>;
  /** audio-feed-dsn — manual triggers for background tasks. */
  adminPollNow?: Handler<AppContext>;
  adminSynthesizeNow?: Handler<AppContext>;
  /** audio-feed-ndc — operational metrics for the admin dashboard. */
  adminStats?: Handler<AppContext>;
  /** audio-feed-8fc — admin roles and one-time passkey setup links. */
  adminSetRole?: Handler<AppContext>;
  adminSetupLink?: Handler<AppContext>;
  /** audio-feed-np5 — outbox notifications for chaos-relay. */
  adminListOutbox?: Handler<AppContext>;
  adminAckOutbox?: Handler<AppContext>;
  /** audio-feed-r97 — request access from the front door. */
  requestAccess?: Handler<AppContext>;
  /** audio-feed-8fc — passkey sign-in, sessions and the account page's API. */
  account?: AccountHandlers;
  /** Issue #50 — Morning Briefing digest preferences and on-demand generation API. */
  briefing?: BriefingHandlers;
  /** audio-feed-8oz — regenerate after the TTS prompts change. */
  adminListEpisodes?: Handler<AppContext>;
  adminRegenerateEpisode?: Handler<AppContext>;
  adminRegenerateFeed?: Handler<AppContext>;
  /** audio-feed-kxjg — CSP and Browser Reporting API endpoint. */
  cspReports?: Handler<AppContext>;
}

/** The admin observability route pattern, named once so the route table and its two consumers agree. */
export const ADMIN_OBSERVABILITY_ROUTE = "/admin/observability";

function defaultEnvReader(): { get(key: string): string | undefined } {
  if (typeof Deno !== "undefined" && typeof Deno.env?.get === "function") {
    return Deno.env;
  }
  return { get: () => undefined };
}

export function createRouter(
  handlers: AppHandlers = {},
  // Registration-time env reads (the AUDIO_FEED_TEST_THROW trap door,
  // audio-feed-sw1r) go through this reader: Deno.env by default, injectable
  // so a test passes a fake instead of mutating process-global env
  // (audio-feed-lnnjd).
  env: { get(key: string): string | undefined } = defaultEnvReader(),
): Router<AppContext> {
  const router = new Router<AppContext>();

  // audio-feed-f2a: every other route is machine-facing, so a person arriving
  // at the origin used to get `no route for GET /` and no way to learn what the
  // service was. This is the human entry point.
  router.get("/", handleHome);
  // The admin console shell. Public by design: it carries no subscriber data, and
  // every byte of that data comes from the token-gated /api/admin/users routes
  // (audio-feed-z2s).
  router.get("/admin", handleAdmin);
  router.get("/admin/subscribers", handleAdminSubscribers);
  router.get("/admin/subscribers/:id", handleAdminSubscriberDetail);
  // audio-feed-n6uu: the observability page. Same session + isActiveAdmin gate as /admin (the
  // handler applies it); registered as its own route so the console shell stays data-free.
  // Exported because two other places must name this exact pattern and must not drift from the table:
  // src/server.ts decides whether to hand the request's correlation id to the app, and the handler uses it
  // as the record's route and as the page's own id (audio-feed-xapat).
  router.get(ADMIN_OBSERVABILITY_ROUTE, handleAdminObservability);
  router.get("/admin/observability/issues", handleAdminIssues);
  router.get("/admin/observability/telemetry", handleAdminTelemetry);
  // audio-feed-8fc: passkey sign-in and the signed-in subscriber's own page.
  // audio-feed-sw1r: a DEV/TEST-ONLY surface that THROWS, so the canary invariant test has a request path
  // that reaches the server's unhandled-error record. The screen it exercises is the point; the route exists
  // only when an operator sets AUDIO_FEED_TEST_THROW=1 (never in a deploy) and it reads the ambient env here
  // rather than through config because it must be impossible to enable by a config file alone. The read goes
  // through createRouter's env reader (audio-feed-lnnjd): Deno.env by default, a fake in tests — the reader
  // is in-memory only, not config-file-backed, so the trap door stays exactly as reachable as the ambient
  // env was.
  if (env.get("AUDIO_FEED_TEST_THROW") === "1") {
    router.get("/__test/throw", ({ url }) => {
      // audio-feed-sw1r / audio-feed-z1gs: The error message and name carry ATTACKER-CHOSEN text on purpose:
      // this is the surface the invariant test fuzzes, and it is the exact shape the screen exists for -
      // a request string inside an unhandled error's message or custom name.
      const err = new Error(`test throw: ${url.searchParams.get("m") ?? "no message"}`);
      if (url.searchParams.has("name")) {
        err.name = url.searchParams.get("name")!;
      }
      throw err;
    });
  }
  router.get("/login", handleLogin);
  router.get("/account", handleAccount);
  // audio-feed-ep1: bookmarklet convenience route /add redirecting to /account
  router.get("/add", ({ req, url, ctx }) => {
    const origin = resolveOrigin(ctx.config, req).baseUrl;
    return new Response(null, {
      status: 303,
      headers: { location: `${origin}/account${url.search}`, "cache-control": "no-store" },
    });
  });
  // audio-feed-vtiy: W3C Web Share Target API endpoint
  router.get("/share", handleShare);
  // The listener app (audio-feed-4xb): token-fronted, so a subscriber needs no
  // account — the feed token they already hold is the whole credential.
  //
  // The bare path is the PWA's start_url (audio-feed-b6nr). It used to render a landing page whose
  // client read a remembered capability out of localStorage and redirected; now the SESSION does
  // that here, so a home-screen launch still goes straight to the player without any credential
  // sitting in readable storage. Without a session it is the landing page, as before.
  router.get(
    "/listen",
    async ({ ctx, req }) => {
      const viewer = await sessionUser(ctx.stores.metadata, req);
      if (viewer?.status === "approved") {
        return new Response(null, {
          status: 302,
          headers: {
            location: `/listen/${encodeURIComponent(viewer.feedToken)}`,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          },
        });
      }
      const nonce = newCspNonce();
      return htmlResponse(
        renderListenLanding(resolveOrigin(ctx.config, req).baseUrl, nonce),
        nonce,
        {
          headers: {
            "cache-control": "no-store",
          },
        },
      );
    },
  );
  // audio-feed-3xq: content-addressed static assets (see src/routes/assets.ts).
  router.get("/assets/:name", handleAsset);
  router.get("/listen/:token", handleListen);
  // audio-feed-7s2: the activity panel's poll, and the subscriber's retry. Same capability as
  // the page itself — the token in the path is the credential. The retry is a PAID mutation
  // behind that weaker credential, so it is same-origin walled, rate-limited per
  // (token, address) and per token, and ceilinged per episode for life (audio-feed-8jzgl).
  router.get("/listen/:token/status", handleListenStatus);
  router.get("/listen/:token/state", handleGetPlaybackState);
  router.post("/listen/:token/state", handlePostPlaybackState);
  router.get("/listen/:token/episodes/:episodeId/article", handleListenArticle);
  router.post("/listen/:token/episodes/:episodeId/retry", handleListenRetry);
  // PWA surface, served as routes because this app has no static file pipeline.
  router.get("/sw.js", handleServiceWorker);
  router.get("/manifest.json", handleManifest);
  router.get("/robots.txt", handleRobots);
  router.get("/icon.svg", handleIcon);
  router.get("/icon.png", handleAppIconPng);
  // WebAuthn Related Origin Requests (audio-feed-1o2)
  router.get("/.well-known/webauthn", handleWebAuthnRelatedOrigins);
  // Not /audio/:key+ — that route is an episode enclosure with Range semantics,
  // and this is a preview generated on demand (audio-feed-msw).
  router.get(
    "/assets/voices/:voice",
    handlers.voiceSample ?? (() => notImplemented("Voice samples")),
  );

  router.get("/health", ({ ctx }) => {
    const deploy = deployFingerprint(ctx.env ? (name) => ctx.env?.get(name) : undefined);
    return json({
      status: "ok",
      storage: ctx.stores.describe,
      // Which revision this process is running: production has no other observable
      // identity (every other surface is token- or session-gated). See AGENTS.md,
      // "Verifying a landing against production".
      deploy: deploy.id,
      deploySource: deploy.source,
      // audio-feed-ciia: expose the source commit SHA alongside the deploy ID so
      // production revision questions are answerable directly without Deploy API tokens.
      commit: deploy.commit,
      time: new Date().toISOString(),
    });
  });

  // -- feeds ----------------------------------------------------------------
  // `:token` is the per-user capability: podcast clients cannot authenticate,
  // so the token in the path is the only credential these routes get.
  router.get(
    "/feed/:token/master.xml",
    handlers.masterFeed ?? (() => notImplemented("Master feed")),
  );
  router.get("/feed/:token/art/:target", handleFeedArtwork);
  router.get("/feed/:token/chapters/:episodeId", handleEpisodeChapters);
  router.get("/feed/:token/transcript/:episodeId", handleEpisodeTranscript);
  router.get(
    "/feed/:token/:sourceId/:mode.xml",
    handlers.sourceFeed ?? (() => notImplemented("Per-source feed")),
  );

  // -- audio ----------------------------------------------------------------
  router.get("/audio/:key+", handleAudio);

  // -- api ------------------------------------------------------------------
  router.post("/api/ingest", handlers.ingest ?? (() => notImplemented("URL ingest")));
  router.post("/api/upload", handlers.upload ?? (() => notImplemented("File upload")));
  // audio-feed-i7vi / obs-4: browser-reported metrics. Public by necessity (a browser sends it), so
  // it is bounded and rate-limited, and its payload becomes a TYPED record rather than a request
  // field — see src/observability/cwv.ts.
  router.post("/api/cwv", handlers.cwvBeacon ?? (() => notImplemented("CWV beacon")));
  // Feed subscriptions (audio-feed-2e5). User-scoped: the caller's feed token is
  // the identity, exactly as on /api/ingest.
  router.get("/api/sources", handlers.listSources ?? (() => notImplemented("Source list")));
  router.post(
    "/api/sources",
    handlers.createSource ?? (() => notImplemented("Source subscription")),
  );
  router.get("/api/episodes", handlers.listEpisodes ?? (() => notImplemented("Episode listing")));
  // audio-feed-s2pi / obs-1: the observability API. Behind a shared key, never public, and reading
  // the obs-2 store directly rather than a second copy of the events.
  router.get(
    "/api/observability/errors",
    handlers.observabilityErrors ?? (() => notImplemented("Observability errors")),
  );
  router.get(
    "/api/observability/summary",
    handlers.observabilitySummary ?? (() => notImplemented("Observability summary")),
  );
  router.post(
    "/api/admin/users/:id/approve",
    handlers.approveUser ?? (() => notImplemented("Admin approval")),
  );
  router.post(
    "/api/admin/users/:id/suspend",
    handlers.suspendUser ?? (() => notImplemented("Admin suspension")),
  );
  router.get(
    "/api/admin/users",
    handlers.listUsers ?? (() => notImplemented("Admin user list")),
  );
  router.post(
    "/api/admin/users",
    handlers.createUser ?? (() => notImplemented("Admin user creation")),
  );
  router.get(
    "/api/admin/users/:id/sources",
    handlers.adminListSources ?? (() => notImplemented("Admin list sources")),
  );
  router.post(
    "/api/admin/users/:id/sources",
    handlers.adminCreateSource ?? (() => notImplemented("Admin create source")),
  );
  router.delete(
    "/api/admin/users/:id/sources/:sourceId",
    handlers.adminDeleteSource ?? (() => notImplemented("Admin delete source")),
  );
  router.post(
    "/api/admin/users/:id/rotate-token",
    handlers.adminRotateToken ?? (() => notImplemented("Admin rotate token")),
  );
  router.post(
    "/api/admin/poll-now",
    handlers.adminPollNow ?? (() => notImplemented("Admin poll now")),
  );
  router.post(
    "/api/admin/synthesize-now",
    handlers.adminSynthesizeNow ?? (() => notImplemented("Admin synthesize now")),
  );
  router.get(
    "/api/admin/stats",
    handlers.adminStats ?? (() => notImplemented("Admin stats")),
  );
  router.get(
    "/api/admin/outbox",
    handlers.adminListOutbox ?? (() => notImplemented("List outbox")),
  );
  router.post(
    "/api/admin/outbox/:id/ack",
    handlers.adminAckOutbox ?? (() => notImplemented("Ack outbox")),
  );

  router.post(
    "/api/request-access",
    handlers.requestAccess ?? (() => notImplemented("Request access")),
  );

  router.post(
    "/api/admin/users/:id/role",
    handlers.adminSetRole ?? (() => notImplemented("Admin role")),
  );
  router.post(
    "/api/admin/users/:id/setup-link",
    handlers.adminSetupLink ?? (() => notImplemented("Admin setup link")),
  );

  // -- accounts (audio-feed-8fc) ----------------------------------------------
  const account = (name: keyof AccountHandlers): Handler<AppContext> =>
    handlers.account?.[name] ?? (() => notImplemented("Accounts"));
  router.post("/api/auth/login/options", account("loginOptions"));
  router.post("/api/auth/login/verify", account("loginVerify"));
  router.post("/api/auth/register/options", account("registerOptions"));
  router.post("/api/auth/register/verify", account("registerVerify"));
  router.post("/api/auth/bootstrap", account("bootstrap"));
  router.post("/api/auth/logout", account("logout"));
  router.post("/api/account/profile", account("profile"));
  router.post("/api/account/rotate-token", account("rotateToken"));
  router.post("/api/account/sources", account("addSource"));
  router.post("/api/account/sources/:sourceId/preferences", account("updateSourcePreferences"));
  router.get("/api/account/sources/opml", account("exportOpml"));
  router.post("/api/account/sources/opml", account("importOpml"));
  router.post("/api/account/discover-feed", account("discoverFeed"));
  router.delete("/api/account/sources/:sourceId", account("deleteSource"));
  router.delete("/api/account/passkeys/:id", account("deletePasskey"));
  router.post("/api/account/episodes/:episodeId/regenerate", account("regenerateEpisode"));
  router.post("/api/account/episodes/:episodeId/retry", account("regenerateEpisode"));
  // Wave M3: Pre-TTS script inspection / edit & re-synthesize (session + Origin + approval).
  router.get("/api/account/episodes/:episodeId/script", account("getEpisodeScript"));
  router.post("/api/account/episodes/:episodeId/script", account("updateEpisodeScript"));
  router.post("/api/account/episodes/bulk-failed", account("bulkFailedEpisodes"));
  router.post("/api/account/regenerate", account("regenerateOutdated"));
  router.get("/api/account/briefing", handlers.briefing?.get ?? handleGetBriefing);
  router.post("/api/account/briefing", handlers.briefing?.update ?? handleUpdateBriefing);
  router.post(
    "/api/account/briefing/generate",
    handlers.briefing?.generate ?? handleGenerateBriefing,
  );

  router.get(
    "/api/admin/users/:id/episodes",
    handlers.adminListEpisodes ?? (() => notImplemented("Admin list episodes")),
  );
  router.post(
    "/api/admin/users/:id/episodes/:episodeId/regenerate",
    handlers.adminRegenerateEpisode ?? (() => notImplemented("Admin regenerate episode")),
  );
  router.post(
    "/api/admin/users/:id/episodes/:episodeId/retry",
    handlers.adminRegenerateEpisode ?? (() => notImplemented("Admin retry episode")),
  );
  router.post(
    "/api/admin/users/:id/regenerate",
    handlers.adminRegenerateFeed ?? (() => notImplemented("Admin regenerate feed")),
  );

  // audio-feed-kxjg: CSP and browser reporting endpoint
  router.post("/api/reports/csp", handlers.cspReports ?? handleCspReports);
  router.add("OPTIONS", "/api/reports/csp", handlers.cspReports ?? handleCspReports);

  return router;
}

/**
 * Which revision is this process running? Deno Deploy sets `DENO_DEPLOYMENT_ID` on every
 * deployment; `GIT_COMMIT_SHA` is for a deploy that injects the commit. `dev` means neither
 * is present (a local run) — deliberately not a matchable value, so a verification that sees
 * it records production as UNVERIFIED rather than passing.
 *
 * An empty or whitespace-only variable counts as ABSENT: `??` alone would return "" and
 * quietly make every deployment look identical.
 *
 * audio-feed-ciia: expose `commit` alongside `id` and `source` so when a pipeline supplies
 * both `DENO_DEPLOYMENT_ID` and `GIT_COMMIT_SHA`, the Git commit is not masked and is
 * visible in /health.
 * audio-feed-34bo: report the exact variable name in `source` when a commit alias supplies
 * the deployment identity (e.g. `GIT_COMMIT` instead of misreporting `GIT_COMMIT_SHA`).
 * audio-feed-likz: export the supported commit variables as a frozen array so tests and documentation
 * derive from the exact runtime source of truth.
 */
export const DEPLOY_COMMIT_ENV_VARS = Object.freeze(
  [
    "GIT_COMMIT_SHA",
    "GIT_COMMIT",
    "DENO_DEPLOY_GIT_COMMIT",
    "COMMIT_SHA",
  ] as const,
);

export type DeployCommitEnvVar = (typeof DEPLOY_COMMIT_ENV_VARS)[number];

export function deployFingerprint(
  env: (name: string) => string | undefined = (name) => defaultEnvReader().get(name),
): {
  id: string;
  source: "CF_VERSION_ID" | "DENO_DEPLOYMENT_ID" | DeployCommitEnvVar | "dev";
  commit: string | null;
} {
  const pick = <T extends readonly string[]>(
    ...names: T
  ): { name: T[number]; value: string } | undefined => {
    for (const name of names) {
      const value = env(name);
      if (value && value.trim()) return { name, value: value.trim() };
    }
    return undefined;
  };
  const cfVersion = pick("CF_VERSION_ID");
  const deployment = pick("DENO_DEPLOYMENT_ID");
  const commit = pick(...DEPLOY_COMMIT_ENV_VARS);

  if (cfVersion) {
    return {
      id: cfVersion.value,
      source: "CF_VERSION_ID",
      commit: commit?.value ?? null,
    };
  }
  if (deployment) {
    return {
      id: deployment.value,
      source: "DENO_DEPLOYMENT_ID",
      commit: commit?.value ?? null,
    };
  }
  if (commit) {
    return {
      id: commit.value,
      source: commit.name,
      commit: commit.value,
    };
  }
  return { id: "dev", source: "dev", commit: null };
}

export function createApp(
  ctx: AppContext,
  handlers: AppHandlers = {},
  /** audio-feed-sw1r: the unhandled-error hook, so the record is written where the throw is caught. */
  onUnhandledError?: (error: unknown, req: Request) => void | Promise<void>,
): {
  router: Router<AppContext>;
  fetch: (req: Request, info?: { remoteAddr?: { hostname?: string } }) => Promise<Response>;
} {
  const router = createRouter(handlers, ctx.env);
  const handle = router.fetchHandler(ctx, onUnhandledError);
  return {
    router,
    fetch: async (req, info) => {
      // audio-feed-fp4r: with an allow-list configured, a request arriving on an
      // unlisted host is answered before any route runs — the advertised origin,
      // feed URLs, redirects and the WebAuthn RP ID never see a spoofed Host.
      //
      // audio-feed-3k2d: the refusal says WHICH refusal it is. An EMPTY allow-list
      // means this deployment cannot name its own host — a server misconfiguration
      // that answers 500 and names PUBLIC_BASE_URL, so the operator (who sees the
      // same body a visitor does) can act on it. Before this, that state answered
      // the same 421 `misdirected_request` as a genuine spoofed Host, so the live
      // deployment blamed every visitor for our missing configuration
      // (audio-feed-du8w). Two situations, two responses — never one 421 for both,
      // and never a request-derived host to make the empty case look configured.
      // audio-feed-2tbv: the error-log reader is exempt from this gate, and ONLY the reader. The
      // gate exists to stop an attacker-chosen Host becoming the advertised origin; these two paths
      // answer log-store JSON behind the observability key and derive nothing from the request, so
      // leaving them behind the gate only means an operator cannot read the incident FROM the
      // incident. See HOST_GATE_EXEMPT_PATHS for the properties that keep this narrow (exact path
      // match, key-gated, no request-derived output, product routes untouched).
      const refusal = isHostGateExempt(new URL(req.url).pathname)
        ? null
        : hostGateRefusal(ctx.config, req);
      if (refusal) {
        // The refusal body names where errors CAN be read (audio-feed-2tbv). A path, never an origin:
        // nothing here is derived from the request, and the endpoint it names is key-gated.
        const logHint =
          " The error log for this deployment is readable at GET /api/observability/errors with the " +
          "observability key; that endpoint is deliberately not behind this check, so a host refusal " +
          "here does not hide the reason for it (see docs/observability-api.md).";
        const response = refusal === "unconfigured"
          ? problem({
            status: 500,
            title: "server_misconfigured",
            detail:
              "This deployment is not configured with the host it serves: PUBLIC_BASE_URL is unset " +
              "and no usable ALLOWED_HOSTS entry is configured, so no host can be accepted. Set " +
              "PUBLIC_BASE_URL to this deployment's public origin (for example " +
              "https://audio-feed.example.com) and redeploy. This is a server configuration error, " +
              "not a misdirected request from the client." + logHint,
          })
          : problem({
            status: 421,
            title: "misdirected_request",
            detail: "This deployment does not serve the requested host." + logHint,
          });
        return applySecurityHeaders(
          response,
          req,
          {
            trustProxyHeaders: Boolean(ctx.config.trustProxyHeaders),
            allowedHosts: ctx.config.allowedHosts,
          },
        );
      }
      return await handle(req, info);
    },
  };
}
