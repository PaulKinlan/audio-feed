/**
 * Audio playback route — serves episode enclosures.
 *
 * This is the endpoint podcast clients actually hammer, so it is written for
 * their behaviour rather than for a browser's:
 *   - `HEAD` before `GET` (clients probe size and type first).
 *   - `Range` requests for scrubbing and for resuming a partial download.
 *   - `Accept-Ranges: bytes` advertised on every response, or clients assume
 *     the stream is unseekable and disable the scrub bar.
 *   - Redirect to a signed/public URL when the blob store offers one, so audio
 *     bytes never transit the isolate.
 *
 * Owned by: audio-feed-0h8.
 */

import { notFound, problem } from "../http.ts";
import { parseRangeHeader, RangeNotSatisfiableError } from "../storage/mod.ts";
import { isSafeBlobKey } from "../storage/blob_key.ts";
import { redactAudioKey, type RouteContext } from "../router.ts";
import type { AppContext } from "../app.ts";
import { isAudioMode, parseAudioBlobKey } from "../types.ts";
import { getLegacyKeyUniqueOwner, isCanonicalAudioKey } from "../storage/legacy_audio.ts";
import { extractClientIp, SlidingWindowRateLimiter } from "../auth/rate_limit.ts";

/**
 * Rate limit for the unauthenticated audio route (audio-feed-k21s0).
 *
 * The key is a capability, so the route is public by design — but every
 * request costs store reads (the legacy candidate fan-out, then blob
 * operations), and before this limit an unauthenticated caller could spend
 * them at an unbounded rate. 300 per 5 minutes per client is generous for a
 * podcast client (a HEAD probe, a download, and scrubbing Range requests for
 * a few episodes) and bounds what one client address can spend. The window
 * lives in the shared store, so the bound holds across isolates.
 */
export const AUDIO_RATE_LIMIT = { maxRequests: 300, windowMs: 5 * 60 * 1000 } as const;

/**
 * Upper bound on the legacy-fallback candidate lookups ONE request may cause
 * (audio-feed-k21s0).
 *
 * Legitimate names are `<episodeId>[-<revision>]`: episode ids are UUIDs (5
 * hyphen-separated parts) and a revision adds one or two more, so the deepest
 * real lookup is well under 16. The parts are attacker-controlled, though —
 * the 512-character key cap still admits ~160 hyphenated parts, and each one
 * was a metadata read. Longest-first order means a cap keeps every real
 * candidate and drops only attacker depth.
 */
export const MAX_FANOUT_CANDIDATES = 16;

/**
 * Whether this request is one the browser will apply CORS rules to.
 *
 * PRODUCTION BUG, found by Paul on the live deployment. The audio route 302s to
 * an R2 presigned URL, and R2's S3 endpoint sends no `access-control-allow-origin`
 * and answers a preflight with 403 — measured against production:
 *
 *     GET  <r2 presigned>  with Origin: <app>  -> 200, audio/wav, 16111024 bytes,
 *                                                 and NO access-control-allow-origin
 *     OPTIONS <r2 presigned> with Origin: <app> -> 403
 *
 * So the browser receives a perfectly good 200 it is not permitted to read. The
 * player's `<audio crossorigin="anonymous">` forced the media load into CORS
 * mode, and the service worker's `fetch(request)` is a CORS fetch by nature, so
 * both paths blocked.
 *
 * The redirect exists to keep audio bytes out of the isolate (audio-feed-vnb),
 * which is worth keeping for the clients that can use it: a podcast app fetching
 * an enclosure sends no `Origin` and is not subject to CORS at all. So the
 * redirect stays the default and is skipped only for requests that would be
 * blocked by it.
 *
 * `sec-fetch-mode` is checked as well as `Origin` because a same-origin `fetch()`
 * from the page or the service worker may omit `Origin` while still being a CORS
 * -mode request that follows the cross-origin redirect and then fails.
 */
export function isCorsConstrained(req: Request): boolean {
  if (req.headers.get("origin")) return true;
  const mode = req.headers.get("sec-fetch-mode")?.toLowerCase();
  return mode === "cors" || mode === "same-origin";
}

/**
 * Whether the requester is a page on OUR origin.
 *
 * `sec-fetch-site` is authoritative when the browser sends it: `same-origin`
 * (and `none`, a user-typed navigation) is us, anything else is not. Falling
 * back to `Origin` covers clients that omit `sec-fetch-site`; the comparison is
 * against `req.url`'s origin, which is the request line rather than a header,
 * so it cannot be spoofed by the caller. No `Origin` at all means the request
 * is not subject to CORS — a podcast client, or a same-origin `no-cors` media
 * load — and there is nothing to withhold from it.
 */
export function isSameOriginRequest(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site")?.toLowerCase();
  if (site) return site === "same-origin" || site === "none";
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(req.url).origin;
  } catch {
    return false;
  }
}

/**
 * Headers that let a browser actually READ the bytes it was sent — for our own
 * origin only (audio-feed-cf0hi).
 *
 * `access-control-allow-origin: *` used to be on every isolate-served response.
 * The capability URL is a non-expiring bearer secret, so a holder could always
 * fetch the bytes out of band; what `*` added was in-browser programmatic reads
 * by ANY page that knew the URL. Nothing first-party needs that grant: the
 * player is a `no-cors` media load (src/routes/listen.ts keeps `crossorigin` off
 * the element) and the offline download is a same-origin fetch, which is not
 * subject to CORS whatever its mode. Cross-origin callers still get their bytes
 * — this withholds the READ permission, not the response.
 *
 * `access-control-expose-headers` is not optional where the grant applies:
 * without it a CORS response hands the page only the safelisted headers, so
 * `content-range` and `content-length` are invisible and a seeking player cannot
 * tell what it got.
 *
 * `vary: origin` is required because the response now depends on the requester:
 * these responses are `cache-control: public, immutable`, so without it a shared
 * cache could hand the granted variant to a cross-origin caller and quietly
 * restore the hole.
 */
function corsHeaders(req: Request): Record<string, string> {
  if (!isSameOriginRequest(req)) {
    return { vary: "origin" };
  }
  return {
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "accept-ranges, content-length, content-range, etag",
    vary: "origin",
  };
}

/**
 * The owning user of a canonical audio key, or null (audio-feed-ndc).
 *
 * Keys are `audio/<userId>/<mode>/<id>.<ext>` (audio-feed-3hb). Legacy flat
 * keys without user attribution are rejected by isAllowedAudioKey (audio-feed-whsl).
 */
export function userIdFromBlobKey(key: string): string | null {
  const parts = key.split("/");
  if (parts.length >= 4 && parts[0] === "audio") return parts[1] || null;
  if (parts.length === 3 && isAudioMode(parts[1])) return parts[0] || null;
  return null;
}

/**
 * Blob keys are path-shaped; reject anything that tries to escape the prefix.
 *
 * Defined in `storage/blob_key.ts` so the blob store enforces the SAME predicate at its own
 * boundary instead of trusting every caller. Re-exported here for existing importers.
 */
export { isSafeBlobKey };

/**
 * Restrict keys to canonical audio/ keys (*.wav, *.mp3).
 * Explicitly rejects intermediate synthesis segments (audio-segments/), voice samples
 * (voice-samples/), arbitrary multi-segment prefixes, and non-audio files.
 *
 * Canonical audio keys are either:
 *   - `audio/<userId>/<mode>/<file>` (4 segments, starts with "audio/")
 *   - `<userId>/<mode>/<file>` (3 segments, route-trimmed by /audio/:key+)
 * where <mode> is an AudioMode ("direct" | "deepdive") and <file> is *.wav | *.mp3.
 *
 * Legacy flat keys (parts.length < 3, e.g. "legacy.wav", "audio/ready.wav") are rejected
 * to enforce user attribution and approval gating (audio-feed-whsl).
 *
 * Owned by: audio-feed-5iue, audio-feed-whsl.
 */
export function isAllowedAudioKey(rawKey: string): boolean {
  if (!isSafeBlobKey(rawKey)) return false;

  // Must end in .wav or .mp3
  if (!/\.(wav|mp3)$/i.test(rawKey)) {
    return false;
  }

  const lower = rawKey.toLowerCase();

  // Explicitly reject forbidden prefixes anywhere in the key
  if (
    lower.startsWith("audio-segments/") ||
    lower.includes("/audio-segments/") ||
    lower.startsWith("voice-samples/") ||
    lower.includes("/voice-samples/") ||
    lower.startsWith("internal-cache/") ||
    lower.includes("/internal-cache/") ||
    lower.startsWith("tts-secrets/") ||
    lower.includes("/tts-secrets/")
  ) {
    return false;
  }

  const parts = rawKey.split("/");

  // 1. Route-trimmed canonical key: <userId>/<mode>/<file>
  // Mode must be a valid AudioMode ("direct" | "deepdive")
  if (parts.length === 3) {
    const [userId, mode] = parts;
    return Boolean(userId) && isAudioMode(mode);
  }

  // 2. Canonical key: audio/<userId>/<mode>/<file>
  // Must start with "audio" and mode must be a valid AudioMode
  if (parts.length === 4) {
    const [prefix, userId, mode] = parts;
    return prefix === "audio" && Boolean(userId) && isAudioMode(mode);
  }

  // Legacy flat keys (parts.length < 3) and over-nested keys (parts.length > 4) are rejected.
  return false;
}

/**
 * Check user approval on the key that actually resolved; fails closed if user missing or not approved.
 *
 * The refusal is a 404 with the SAME body as a nonexistent object
 * (audio-feed-7kdhb): a 403 here would tell an unauthenticated caller that
 * the blob EXISTS but its owner is missing or unapproved — an existence
 * oracle independent of authorization. The real reason is logged internally
 * and never disclosed to the caller.
 */
async function checkUserApproval(
  ctx: RouteContext<AppContext>["ctx"],
  resolvedKey: string,
  canonicalUserId?: string | null,
): Promise<Response | null> {
  const userId = canonicalUserId ?? userIdFromBlobKey(resolvedKey);
  if (!userId) {
    console.warn(
      `[audio-feed] audio 404 (unauthorized): no owning user on key "${
        redactAudioKey(resolvedKey)
      }"`,
    );
    return notFound("Unknown audio object");
  }
  const user = await ctx.stores.metadata.getUser(userId);
  if (!user || user.status !== "approved") {
    const status = user?.status ?? "unknown";
    console.warn(
      `[audio-feed] audio 404 (unauthorized): user "${userId}" is ${status} for key "${
        redactAudioKey(resolvedKey)
      }"`,
    );
    return notFound("Unknown audio object");
  }
  return null;
}

/**
 * A valid HTTP entity-tag for a store etag (Wave M3 range hardening).
 *
 * R2's binding exposes `etag` UNQUOTED (its quoted form is `httpEtag`), and an unquoted value is
 * not a valid `ETag` header (RFC 9110 §8.8.3): clients that echo it back in `If-Range` or
 * `If-None-Match` then never match, so every resumed download restarts from byte 0. Values that
 * are already quoted (S3, memory store, `W/"..."`) pass through unchanged.
 */
export function httpEtag(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (value.startsWith('"') || value.startsWith('W/"')) return value;
  return `"${value.replace(/"/g, "")}"`;
}

/** Strong entity-tag comparison (RFC 9110 §8.8.3.2): weak tags never match. */
export function strongEtagMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (a.startsWith("W/") || b.startsWith("W/")) return false;
  return a === b;
}

/**
 * Whether an `If-None-Match` header matches `etag` (weak comparison, RFC 9110 §13.1.2): `*`
 * matches any existing representation, otherwise any listed tag that is equal once `W/` is
 * dropped from both sides.
 */
export function ifNoneMatchHits(header: string | null, etag: string | undefined): boolean {
  if (!header || !etag) return false;
  const value = header.trim();
  if (value === "*") return true;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  const mine = opaque(etag);
  return value.split(",").some((tag) => opaque(tag) === mine);
}

/**
 * Whether a `Range` request should be honoured given its `If-Range` precondition
 * (RFC 9110 §13.1.5). No `If-Range` honours the range. An entity-tag honours it only on a STRONG
 * match with the current tag. An HTTP-date never honours it here: the blob store exposes no
 * `Last-Modified`, so a date cannot be proven current — and the safe answer to an unprovable
 * validator is the whole object (200), never a slice of a possibly different file.
 */
export function ifRangeAllowsPartial(header: string | null, etag: string | undefined): boolean {
  if (header === null) return true;
  const value = header.trim();
  if (!value.startsWith('"') && !value.startsWith("W/")) return false;
  return strongEtagMatch(value, etag);
}

/** The 416 a podcast client gets for a syntactically valid range outside the object. */
function rangeNotSatisfiable(req: Request, size: number): Response {
  return new Response(null, {
    status: 416,
    headers: {
      "content-range": `bytes */${size}`,
      "accept-ranges": "bytes",
      // A 416 describes THIS request against the current size; caching it as immutable would
      // poison a later valid range from the same client.
      "cache-control": "no-store",
      ...corsHeaders(req),
    },
  });
}

/** 304 for a conditional GET/HEAD whose `If-None-Match` matches. Not counted as a download. */
function notModified(req: Request, etag: string): Response {
  return new Response(null, {
    status: 304,
    headers: {
      etag,
      "accept-ranges": "bytes",
      "cache-control": "public, max-age=31536000, immutable",
      ...corsHeaders(req),
    },
  });
}

export async function handleAudio(
  { req, params, ctx, remoteAddr }: RouteContext<AppContext>,
): Promise<Response> {
  // Rate-limit before ANY store work (audio-feed-k21s0): the route is
  // unauthenticated by design, so the rate of requests is the only bound on
  // what a caller can spend. Checked first so that garbage keys count too —
  // a limit that only applied to well-formed keys would leave probing free.
  const limiter = new SlidingWindowRateLimiter(
    AUDIO_RATE_LIMIT,
    ctx.stores.metadata,
    "audio",
  );
  const clientKey = extractClientIp(req, Boolean(ctx.config.trustProxyHeaders), remoteAddr);
  const limit = await limiter.check(clientKey);
  if (!limit.allowed) {
    const refused = problem({
      status: 429,
      title: "too_many_requests",
      detail: "Too many audio requests from this client; retry later.",
    });
    refused.headers.set("retry-after", String(Math.max(1, Math.ceil(limit.resetMs / 1000))));
    return refused;
  }

  const rawKey = params.key;
  if (!rawKey || !isAllowedAudioKey(rawKey)) {
    // audio-feed-0eae, audio-feed-f9wf: the key is a capability — and attacker-controlled
    // text. It is never logged in cleartext.
    console.warn(
      `[audio-feed] audio 404: disallowed or unsafe key "${redactAudioKey(rawKey)}"`,
    );
    return notFound("Unknown audio object");
  }

  const isHead = req.method === "HEAD";

  // For keys not starting with "audio/", the canonical shape in storage is
  // audio/${rawKey}.
  const canonicalKey = rawKey.startsWith("audio/") ? rawKey : `audio/${rawKey}`;
  const candidateKeys = [canonicalKey];
  const canonicalUserId = userIdFromBlobKey(canonicalKey);

  // Legacy blob fallback (audio-feed-rscz, audio-feed-7y8f, audio-feed-ni04):
  // When a canonical request arrives, if the canonical blob might be absent,
  // check whether the owning user has an episode stored with a legacy flat audioKey,
  // and append those legacy storage candidates to the candidate list.
  // The canonical candidate is always checked first (preferring canonical if both exist).
  if (canonicalUserId) {
    const parsed = parseAudioBlobKey(canonicalKey);
    if (parsed) {
      // Capped (audio-feed-k21s0): the parts of the requested name are
      // attacker-controlled, and each candidate is a metadata read.
      for (const candidateId of parsed.candidateIds.slice(0, MAX_FANOUT_CANDIDATES)) {
        try {
          const ep = await ctx.stores.metadata.getEpisode(parsed.userId, candidateId);
          if (ep) {
            if (ep.audioKey && !isCanonicalAudioKey(ep.audioKey, ep)) {
              // Verify global uniqueness before adding to candidates to prevent cross-tenant disclosure (audio-feed-65lf, audio-feed-ni04)
              const uniqueOwner = await getLegacyKeyUniqueOwner(
                ctx.stores.metadata,
                ep.audioKey,
              );
              if (uniqueOwner === canonicalUserId) {
                const legacy = ep.audioKey;
                const legacyCandidates = legacy.startsWith("audio/")
                  ? [legacy, legacy.slice(6)]
                  : [`audio/${legacy}`, legacy];
                for (const cand of legacyCandidates) {
                  if (isSafeBlobKey(cand) && !candidateKeys.includes(cand)) {
                    candidateKeys.push(cand);
                  }
                }
              } else {
                console.warn(
                  `[audio-feed] audio fallback refused: legacy key "${
                    redactAudioKey(ep.audioKey)
                  }" is ambiguous or unowned`,
                );
              }
            }
            break;
          }
        } catch {
          // Metadata read failure falls through to canonical-only
        }
      }
    }
  }

  // Approval BEFORE any blob work (audio-feed-hqjcy): a request whose owner is missing
  // or not approved can never succeed, so it must not spend blob reads — nor mint a
  // presigned URL on a redirecting store that is then discarded. This is the same
  // decision the per-branch checks below used to make: the user resolves from
  // canonicalUserId, and every candidate belongs to that owner (legacy candidates are
  // appended only when their unique owner matches, audio-feed-65lf), so refusing here
  // refuses exactly what they refused — one metadata read instead of store round trips.
  // Capability lifetime vs rotation (audio-feed-3wenc): /audio routes gate on user
  // approval status, not on feedToken. Enclosure URLs are bearer capabilities that
  // intentionally survive feed-token rotation (feed rotation revokes feed XML and
  // player access, while enclosure URLs remain active). The kill switch for audio
  // access is account suspension (status !== "approved") or episode deletion.
  const refusal = await checkUserApproval(ctx, canonicalKey, canonicalUserId);
  if (refusal) return refusal;

  if (isHead) {
    let resolvedKey: string | null = null;
    let info = null;
    for (const key of candidateKeys) {
      info = await ctx.stores.blobs.head(key);
      if (info) {
        resolvedKey = key;
        break;
      }
    }
    if (!info || !resolvedKey) {
      console.warn(
        `[audio-feed] audio HEAD 404: key "${redactAudioKey(rawKey)}" not found`,
      );
      return notFound("Unknown audio object");
    }

    // HEAD carries no range semantics (RFC 9110 §14.2: GET is the only method range handling
    // is defined for), so a `Range` on HEAD is ignored and the FULL size is reported — which is
    // exactly what a podcast client's pre-download probe needs.
    const headEtag = httpEtag(info.etag);
    if (headEtag && ifNoneMatchHits(req.headers.get("if-none-match"), headEtag)) {
      return notModified(req, headEtag);
    }
    return headResponse(info.size, {
      "content-type": info.contentType,
      "accept-ranges": "bytes",
      "cache-control": "public, max-age=31536000, immutable",
      ...corsHeaders(req),
      ...(headEtag ? { etag: headEtag } : {}),
    });
  }

  // A store-provided URL means the client can fetch bytes directly without transiting the isolate (audio-feed-vnb).
  //
  // Nothing here may assume url() answers the same way for EVERY key. That was the
  // audio-feed-gxn bug: a store that offers direct URLs for one prefix only (a CDN
  // mapped over "audio/", say) made the first candidate look like a redirecting
  // store, and when its head() missed the handler returned 404 for an object that
  // existed and that HEAD could see. The interface never promised per-key
  // consistency, so the handler must not depend on it.
  // …but a redirect the browser cannot follow is worse than no redirect. A
  // CORS-constrained request is served from the isolate instead, because the
  // object store the redirect points at does not answer CORS.
  if (!isHead && !isCorsConstrained(req)) {
    // Whether the store offered a direct URL for EVERY candidate, which is what
    // distinguishes a uniformly-redirecting store from a per-key one.
    let everyKeyHasDirectUrl = true;
    for (const key of candidateKeys) {
      const direct = await ctx.stores.blobs.url(key);
      if (!direct) {
        // `continue`, not `break`: a key with no direct URL says nothing about the
        // next candidate on a store that answers per key (audio-feed-gxn).
        everyKeyHasDirectUrl = false;
        continue;
      }
      const info = await ctx.stores.blobs.head(key);
      if (info) {
        // Counted when the redirect is ISSUED, not when the client finishes —
        // on a redirecting store the bytes never reach us, so this is the last
        // point at which anything is observable. The dashboard says
        // "downloads / redirects" rather than implying a completed download
        // (audio-feed-ndc).
        if (!req.headers.get("range")) {
          await ctx.stores.metadata.recordDownload(canonicalUserId ?? userIdFromBlobKey(key));
        }
        return new Response(null, { status: 302, headers: { location: direct } });
      }
    }
    // Short-circuit a miss ONLY when the store offered a direct URL for every
    // candidate: that is the uniform case (S3 answers for any key), where get()
    // would be a wasted round trip for a definitive 404, and audio-feed-vlw pins
    // that behaviour with `getCalls === 0`.
    //
    // If any candidate had NO direct URL the store answers per key, so nothing here
    // can conclude that a missing object is missing — a CDN mapped over one prefix
    // would 404 objects that exist (audio-feed-gxn). Existence is then decided by
    // the get() loop below, which costs one get() on a genuine miss.
    if (everyKeyHasDirectUrl) {
      console.warn(
        `[audio-feed] audio direct-url 404: key "${redactAudioKey(rawKey)}" not found`,
      );
      return notFound("Unknown audio object");
    }
  }

  // GET: skip head() calls entirely to avoid extra store round trips (audio-feed-1rx) — UNLESS
  // the request is conditional (`If-None-Match`, or `If-Range` alongside a `Range`), where the
  // current entity-tag decides the response BEFORE any bytes are read (Wave M3 hardening).
  let range = parseRangeHeader(req.headers.get("range"));
  const ifNoneMatch = req.headers.get("if-none-match");
  const ifRange = req.headers.get("if-range");
  let candidates = candidateKeys;
  if (ifNoneMatch || (range && ifRange !== null)) {
    let probed: { key: string; etag?: string } | null = null;
    for (const key of candidateKeys) {
      const info = await ctx.stores.blobs.head(key);
      if (info) {
        probed = { key, etag: httpEtag(info.etag) };
        break;
      }
    }
    if (!probed) {
      console.warn(
        `[audio-feed] audio GET 404: key "${redactAudioKey(rawKey)}" not found in storage`,
      );
      return notFound("Unknown audio object");
    }
    if (probed.etag && ifNoneMatchHits(ifNoneMatch, probed.etag)) {
      return notModified(req, probed.etag);
    }
    if (range && !ifRangeAllowsPartial(ifRange, probed.etag)) {
      // The client's copy is stale (or unprovable): send the whole current object, not a slice.
      range = undefined;
    }
    candidates = [probed.key];
  }

  let resolvedKey: string | null = null;
  let object = null;

  for (const key of candidates) {
    try {
      object = await ctx.stores.blobs.get(key, range ? { range } : undefined);
    } catch (error) {
      if (error instanceof RangeNotSatisfiableError) {
        return rangeNotSatisfiable(req, error.size);
      }
      throw error;
    }
    if (object) {
      resolvedKey = key;
      break;
    }
  }

  if (!object || !resolvedKey) {
    console.warn(
      `[audio-feed] audio GET 404: key "${redactAudioKey(rawKey)}" not found in storage`,
    );
    return notFound("Unknown audio object");
  }

  const headers = new Headers({
    "content-type": object.contentType,
    "accept-ranges": "bytes",
    // Episode ids are unguessable and audio is immutable once written.
    "cache-control": "public, max-age=31536000, immutable",
    // Granting READ permission only to our own origin, with `vary: origin` so a
    // shared cache cannot re-serve the granted variant (audio-feed-cf0hi).
    ...corsHeaders(req),
  });
  const etag = httpEtag(object.etag);
  if (etag) headers.set("etag", etag);

  if (object.range) {
    const { start, end, total } = object.range;
    headers.set("content-range", `bytes ${start}-${end}/${total}`);
    headers.set("content-length", String(end - start + 1));
    // Deliberately NOT counted. A podcast client resuming a download issues
    // several Range requests for one episode, and HEAD-then-GET is its normal
    // probe, so counting either inflates the figure two- to threefold
    // (audio-feed-ndc). One whole-object GET is the closest thing to "a
    // listener fetched this episode" that this layer can observe.
    return new Response(object.body, { status: 206, headers });
  }

  await ctx.stores.metadata.recordDownload(canonicalUserId ?? userIdFromBlobKey(resolvedKey));

  headers.set("content-length", String(object.size));
  return new Response(object.body, { status: 200, headers });
}

/**
 * A `HEAD` response that reports the real object size.
 *
 * `new Response(null, { headers: { "content-length": "1000" } })` does NOT work:
 * `Deno.serve` overwrites the header with `0` when the body is `null`, so the
 * client is told the episode is zero bytes. Podcast clients probe with `HEAD`
 * before downloading, and a zero length there means "nothing to play".
 *
 * An empty stream keeps the explicit header intact while sending no bytes —
 * which is what `HEAD` requires. Verified over a real socket; an in-process
 * `fetch(new Request(...))` test cannot see this, because the override happens
 * during HTTP serialization.
 *
 * ONLY valid for `HEAD`. On a `GET` this shape declares a length it never
 * sends, and the connection errors mid-read.
 */
export function headResponse(size: number, headers: Record<string, string>): Response {
  return new Response(
    new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    { status: 200, headers: { ...headers, "content-length": String(size) } },
  );
}

/** Shared by lanes that need a "not wired yet" route without inventing a shape. */
export function notImplemented(feature: string): Response {
  return problem({
    status: 501,
    title: "not_implemented",
    detail: `${feature} is not wired in this deployment`,
  });
}
