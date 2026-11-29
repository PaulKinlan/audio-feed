import { DEFAULT_NARRATION_VOICE } from "./tts/gemini.ts";
import type { NarrationStyleId } from "./tts/styles.ts";
export type { NarrationStyleId };

/**
 * Canonical domain model for audio-feed.
 *
 * This file is the shared contract between every lane. Changing a field here is
 * a cross-lane change: announce it to coord before editing, do not fork the
 * types into a lane-local file.
 *
 * Owned by: audio-feed-0h8 (server & storage skeleton).
 */

/** Audio presentation modes, per PRODUCT.md §1. */
export type AudioMode = "direct" | "deepdive";

/** How to handle code blocks in synthesized speech (audio-feed-bdo). */
export const CODE_HANDLINGS = ["skip", "explain"] as const;
export type CodeHandling = typeof CODE_HANDLINGS[number];
export const DEFAULT_CODE_HANDLING: CodeHandling = "skip";

export const AUDIO_MODES: readonly AudioMode[] = ["direct", "deepdive"] as const;

export function isAudioMode(value: unknown): value is AudioMode {
  return value === "direct" || value === "deepdive";
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

/**
 * `pending` accounts must never trigger a Gemini synthesis call — that is the
 * whole point of the approval gate (audio-feed-7wn). `rejected` and `suspended`
 * are equally closed; only `approved` opens the gate.
 */
export type UserStatus = "pending" | "approved" | "rejected" | "suspended";

export const USER_STATUSES: readonly UserStatus[] = [
  "pending",
  "approved",
  "rejected",
  "suspended",
] as const;

export function isUserStatus(value: unknown): value is UserStatus {
  return USER_STATUSES.includes(value as UserStatus);
}

/** Morning Briefing digest cadence (Issue #50). */
export type BriefingSchedule = "off" | "daily" | "weekly";

export const BRIEFING_SCHEDULES: readonly BriefingSchedule[] = [
  "off",
  "daily",
  "weekly",
] as const;

export function isBriefingSchedule(value: unknown): value is BriefingSchedule {
  return value === "off" || value === "daily" || value === "weekly";
}

/** Per-subscriber Morning Briefing digest preferences stored inside `User`. */
export interface BriefingPreferences {
  schedule: BriefingSchedule;
  /** UTC hour (0-23) when scheduled briefings run. */
  hourUtc: number;
  /** Audio presentation mode for generated briefings. */
  mode: AudioMode;
  /** Maximum stories compiled into a single briefing (1-12). */
  maxArticles: number;
  /** UTC calendar date ("YYYY-MM-DD") of the most recently generated briefing. */
  lastGeneratedDate?: string;
}

/**
 * A subscriber. Each user is its own listening persona.
 *
 * ONE definition, ONE owner of the `["user", id]` record (audio-feed-ruw).
 * Before this merge two modules wrote that key with different shapes and
 * silently dropped each other's fields — `isAdmin` disappearing is a privilege
 * bug, and `status` disappearing is an unauthorized-spend bug.
 */
export interface User {
  id: string;
  email: string;
  displayName: string;
  status: UserStatus;
  isAdmin: boolean;
  createdAt: string;
  /**
   * Per-user feed capability.
   *
   * SECRET. Podcast clients cannot authenticate, so this token in the feed URL
   * is the only credential those requests carry — anyone holding it can read
   * the user's feed. Never put it in a response body, a log line, or an error
   * message; serialise `PublicUser` (see `redactUser`) instead.
   */
  feedToken: string;
  /**
   * Preferred TTS voice preset (Aoede, Charon, Fenrir, Kore, Puck).
   *
   * This IS the user-level default (audio-feed-4xt). It was not renamed to
   * `defaultVoice`: two names for one preference means two places for it to
   * disagree. Resolution order: source voice, then this, then config `DEFAULT_VOICE`,
   * then DEFAULT_NARRATION_VOICE.
   */
  voice?: string;
  /** Source ids this user subscribes to. */
  feeds?: string[];
  decidedAt?: string;
  decidedBy?: string;
  reason?: string;
  /**
   * Optional daily ceiling on synthesised episodes (audio-feed-9mp).
   *
   * Unset/undefined means the DEPLOYMENT's default ceiling, `DEFAULT_DAILY_EPISODE_BUDGET`
   * (audio-feed-khk3) — never unlimited, which is what this comment promised and what the admin
   * form told operators until audio-feed-umac. Set 0 to allow a subscriber nothing until a budget
   * is given.
   */
  dailyEpisodeBudget?: number;
  /** Optional Morning Briefing digest preferences (Issue #50). */
  briefing?: BriefingPreferences;
}

/**
 * A user without its feed capability — the only user shape safe to serialise.
 *
 * Structural, not a convention: a `PublicUser` cannot carry `feedToken`, so
 * leaking it requires deliberately widening the type rather than forgetting a
 * `delete`.
 */
export type PublicUser = Omit<User, "feedToken">;

export function redactUser(user: User): PublicUser {
  const { feedToken: _feedToken, ...rest } = user;
  return rest;
}

/**
 * Canonical UTC calendar day window for daily budget tracking (audio-feed-9mp).
 * Formatted as "YYYY-MM-DD". Resets cleanly at 00:00:00.000Z.
 */
export function utcDayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export interface SynthesisCounts {
  total: number;
  totalBytes: number;
  perUser: {
    userId: string;
    count: number;
    bytes: number;
    todayCount: number;
  }[];
}

/**
 * Outbox notification for on-demand article ingest completion (audio-feed-np5).
 * Consumable by chaos-relay or webhooks.
 */
export interface OutboxNotification {
  id: string;
  userId: string;
  episodeId: string;
  status: "ready" | "failed";
  title: string;
  playerUrl: string;
  error?: string;
  createdAt: string;
  deliveredAt?: string;
}

/** One admin decision. Written atomically with the user it decided. */
export interface ApprovalRecord {
  userId: string;
  /** A status decision, or `role` for an admin grant or revoke (audio-feed-8fc). */
  action: UserStatus | "role";
  adminId: string;
  at: string;
  reason?: string;
  /** Set on `role` records only. */
  fromRole?: "admin" | "user";
  toRole?: "admin" | "user";
}

/**
 * The only gate that authorizes paid synthesis work.
 *
 * Prefer the throwing `assertAuthorizedForAudio` on a synthesis path: a boolean
 * fails open the moment a caller forgets a `!`.
 */
export function isSynthesisAuthorized(user: User | null | undefined): boolean {
  return user?.status === "approved";
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

/** Voice assignment for a source. Preset names per PRODUCT.md §2. */
/**
 * Voice assignment for a source.
 *
 * Both fields are OPTIONAL, and that is load-bearing (audio-feed-4xt). They were
 * required, and every source was stamped with DEFAULT_VOICES at creation, so a
 * `source.voices.direct ?? ...` chain could never fall through: the first term was
 * always a non-empty string and any system or user default was dead code that read
 * as configured. Absence has to be representable for a default to mean anything.
 * Resolution order lives in `createGeminiSynthesizer`.
 */
export interface VoiceConfig {
  /** Single narrator for `direct` mode. Unset means "resolve a default". */
  direct?: string;
  /** [expert, foil] pair for `deepdive` mode. Unset means "resolve a default". */
  deepdive?: [string, string];
}

/**
 * The VoiceConfig that every optional field falls back TO, so it is precisely the
 * one that must be COMPLETE - typed `Required`, not `VoiceConfig` (audio-feed-9cz).
 *
 * With the plain type, `deepdive` was optional here and the one reader in
 * `createGeminiSynthesizer` had to write `DEFAULT_VOICES.deepdive!` to satisfy it.
 * That `!` did not express a guarantee, it switched a compile-time check off: deleting
 * `deepdive` from this constant type-checked clean and failed at runtime as
 * "undefined is not iterable" from an array destructure, far from the cause.
 *
 * Measured both ways by audiofeed-opus and re-confirmed here: `Required` + no `!`
 * compiles and passes, and removing `deepdive` then fails at COMPILE time, which is
 * where a missing default belongs.
 */
export const DEFAULT_VOICES: Required<VoiceConfig> = {
  // One source of truth for the default narrator (audio-feed-uu3). This used to be a
  // second, independent `"Charon"` literal beside src/tts/gemini.ts's
  // DEFAULT_NARRATION_VOICE - and it had NO reader at all, so the two could drift and
  // nothing would notice: retuning DEFAULT_VOICES.direct left the whole suite green
  // (measured, audio-feed-8pt/9cz review). Deriving it makes agreement structural.
  //
  // Safe from a cycle: src/tts/gemini.ts contains no import statements and references
  // nothing in this file, so `types.ts -> tts/gemini.ts` is a one-way edge. Verified
  // rather than assumed, because this import was raised as a possible cycle and closed
  // by measurement.
  direct: DEFAULT_NARRATION_VOICE,
  deepdive: ["Kore", "Puck"],
};

export interface Source {
  id: string;
  userId: string;
  title: string;
  /** Absent for the synthetic per-user "Send to Audio" inbox source. */
  feedUrl?: string;
  siteUrl?: string;
  /** Which feeds this source publishes. */
  modes: AudioMode[];
  voices: VoiceConfig;
  /**
   * Optional narrator voice override for this source (Issue #53).
   * Validated against `GEMINI_TTS_VOICES`. Takes precedence over `voices.direct`,
   * `User.voice`, and deployment `DEFAULT_VOICE`.
   */
  voice?: string;
  /**
   * Optional default playback speed for episodes from this source (Issue #53).
   * Validated within `[PLAYBACK_MIN_RATE, PLAYBACK_MAX_RATE]` (`0.5`–`3.0`).
   */
  playbackRate?: number;
  /** How to handle code blocks in TTS generation (audio-feed-bdo). Defaults to "skip". */
  codeHandling?: CodeHandling;
  /**
   * Optional narration style override for direct-mode episodes from this source (Issue #54).
   * `"standard"` = verbatim full narration, `"brief"` = 3-Min Brief, `"walkthrough"` = Technical Walkthrough.
   */
  narrationStyle?: NarrationStyleId;
  createdAt: string;
  lastPolledAt?: string;
  /** Next feed index to examine when a bounded unseen scan could not finish. */
  feedScanOffset?: number;
  /** HTTP ETag from the last successful feed fetch for conditional GET (`If-None-Match`). */
  etag?: string;
  /** HTTP Last-Modified header from the last successful feed fetch (`If-Modified-Since`). */
  lastModified?: string;
  /** Feed/channel artwork URL parsed from `<itunes:image>` or `<image><url>`. */
  imageUrl?: string;
  /** Cached R2 blob key for this source's raster show artwork (`art/<userId>/source/<sourceId>.png`). */
  artworkKey?: string;
  lastPollError?: string;
}

/** Stable id of the per-user inbox that `Send-to-Audio` ingests land in. */
export const INBOX_SOURCE_ID = "inbox";

/** Stable id of the per-user synthetic source that Morning Briefing digests land in. */
export const BRIEFING_SOURCE_ID = "briefing";

// ---------------------------------------------------------------------------
// Articles
// ---------------------------------------------------------------------------

export interface Article {
  id: string;
  userId: string;
  sourceId: string;
  url: string;
  title: string;
  author?: string;
  /** ISO 8601 publication date from the source, when known. */
  publishedAt?: string;
  /** Clean, reader-mode text (markdown or plain) ready for TTS. */
  content: string;
  excerpt?: string;
  /** Lead / OpenGraph image URL discovered during article extraction (public http/https only). */
  imageUrl?: string;
  /** Ordered section headings discovered during extraction, used for chapter boundaries. */
  headings?: string[];
  ingestedAt: string;
  /** Number of chunks stored in KV when content exceeds ARTICLE_CHUNK_SIZE (audio-feed-cei). */
  chunkCount?: number;
}

// ---------------------------------------------------------------------------
// Episodes
// ---------------------------------------------------------------------------

export type EpisodeStatus = "pending" | "synthesizing" | "ready" | "failed";

export interface EpisodeChapter {
  /** Start offset in seconds from the beginning of the audio file. */
  startTime: number;
  /** Human-readable chapter title. */
  title: string;
}

/** One turn of a subscriber-edited script. Direct mode uses the speaker `"Narrator"`. */
export interface ScriptTurn {
  speaker: string;
  text: string;
}

/** A subscriber-edited script, persisted on the episode (Wave M3). */
export interface EditedScript {
  turns: ScriptTurn[];
  /** ISO timestamp of the save. */
  editedAt: string;
}

/**
 * The fields a subscriber's script edit may change, applied INSIDE the store's atomic
 * requeue/retry transition so the edit and the re-queue can never be observed apart.
 * `null` clears a field back to its inherited value.
 */
export interface EpisodeEditPatch {
  editedScript?: EditedScript | null;
  narrationStyle?: NarrationStyleId | null;
  voice?: string | null;
}

/** Apply an `EpisodeEditPatch` to an episode record (pure; `null` removes the field). */
export function applyEpisodeEditPatch<E extends Episode>(episode: E, patch?: EpisodeEditPatch): E {
  if (!patch) return episode;
  const next: E = { ...episode };
  for (const key of ["editedScript", "narrationStyle", "voice"] as const) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if (value === null || value === undefined) delete next[key];
    else (next as Record<string, unknown>)[key] = value;
  }
  return next;
}

export interface Episode {
  id: string;
  userId: string;
  sourceId: string;
  /**
   * Title of the source at the time the episode was queued.
   * Preserves feed attribution even if the source is subsequently deleted (audio-feed-ap6).
   */
  sourceTitle?: string;
  articleId: string;
  mode: AudioMode;
  /**
   * Optional narration style for direct-mode synthesis (Issue #54).
   * Overrides `Source.narrationStyle`; defaults to `"standard"` when unset.
   */
  narrationStyle?: NarrationStyleId;
  status: EpisodeStatus;
  title: string;
  description?: string;
  /** Blob store key; set once synthesis succeeds. */
  audioKey?: string;
  /** Enclosure length in bytes — RSS `<enclosure length>` requires it. */
  byteLength?: number;
  /**
   * The size of the terminal whole-episode artefact the last invocation was about to upload
   * (audio-feed-amhn), written when the worker checkpoints its entry into the terminal stage.
   *
   * WHY IT IS A SEPARATE FIELD AND NOT `byteLength`: `byteLength` is the size of the audio the episode
   * actually HAS, and it is written only when the episode reaches ready — which is precisely why no
   * failed upload in production had a recorded size at all, and why the 2026-10-14 investigation could
   * not say whether the put died on a large payload or a small one. This field is set BEFORE the put is
   * attempted, so an attempt that is KILLED inside it leaves its size behind for the abandonment record
   * to carry (see abandonedClaimEvent/expiredClaimEvent in src/storage/episode_events.ts).
   */
  bytesAttempted?: number;
  durationSeconds?: number;
  /** e.g. `audio/mpeg`. */
  contentType?: string;
  transcript?: string;
  /** Failure reason when `status === "failed"`. */
  error?: string;
  createdAt: string;
  readyAt?: string;
  /** Which prompts made the audio (src/tts/prompt_version.ts). Absent means made before 8oz. */
  promptVersion?: string;
  /**
   * Queued for re-synthesis with the current prompts (audio-feed-8oz). While set, the
   * episode is `pending`/`synthesizing` but still publishes its OLD audio; the worker
   * swaps in the new key atomically when it is ready.
   */
  regenerating?: boolean;

  /**
   * Worker lease (audio-feed-vfs / audio-feed-kiq).
   *
   * Set atomically as part of the `pending -> synthesizing` transition, so the
   * claim and the status can never disagree. Two things depend on it:
   *
   * - MUTUAL EXCLUSION: a worker that loses the compare-and-swap does not
   *   synthesise, so two isolates cannot bill the same episode twice.
   * - RECOVERY: `claimedAt` is what makes `synthesizing` a temporary state. A
   *   worker that dies mid-synthesis leaves a claim nobody will ever finish;
   *   once the lease expires the episode is claimable again instead of being
   *   stranded in a status the queue never looks at.
   */
  claimedAt?: string;
  /** Opaque worker identity. Diagnostic only — expiry is what grants a reclaim. */
  claimedBy?: string;
  /**
   * Claims taken so far, incremented as part of the claim itself.
   *
   * Persisted rather than counted in memory because the case that needs
   * bounding is the one an in-process counter cannot see: an input that kills
   * the isolate is re-claimed by the next worker with a fresh counter, and a
   * poison job that crashes its host would otherwise be re-billed forever.
   */
  attempts?: number;
  /**
   * Pure pre-turn refusals so far (audio-feed-refcap).
   *
   * A claim the pre-turn preflight refuses before it initiated ANY paid turn spent
   * nothing, so it must not consume the claims cap — but a loop of identical
   * refusals must still terminate. `attempts` cannot be that bound: a refusal
   * returns its own claim's increment so the counter keeps meaning "claims that
   * may have spent" (and never wipes the spend history of earlier claims). This
   * separate monotone-till-progress counter is what bounds the zero-spend loop:
   * `claimEpisode` fails the episode once it reaches MAX_PRETURN_REFUSALS, with a
   * reason distinct from the zero-progress spend exhaustion.
   *
   * Reset to 0 by the same durable-progress resets that zero `attempts`, and by a
   * deliberate subscriber retry/requeue (a fresh claim budget is a fresh refusal
   * budget), so stale refusals never fail a later healthy episode.
   */
  refusals?: number;
  /**
   * Last execution phase recorded by the worker (audio-feed-siv1).
   * e.g. "claimed", "reading_article", "generating_script", "synthesizing_segment_1_of_4", "uploading_audio", "completing".
   */
  phase?: string;
  /** Last recorded heartbeat ISO timestamp (audio-feed-siv1). */
  lastHeartbeat?: string;
  /**
   * Cached dialogue script turns for deepdive mode (audio-feed-siv1).
   * Persisted when script generation finishes so retried claims resume
   * with the exact same turn text, matching segment hashes for audio reuse.
   */
  scriptTurns?: Array<{ speaker: string; text: string }>;
  /**
   * Subscriber-edited script (Wave M3 Pre-TTS Script Inspection / Edit & Re-Synthesize).
   *
   * Unlike `scriptTurns` — a worker checkpoint that every requeue, retry and completion clears —
   * this is the subscriber's own text and survives them all until the subscriber resets it. When
   * present, synthesis narrates EXACTLY these turns: deepdive uses them as the dialogue (speaker
   * names must be the configured pair), and direct mode reads the joined `text` without the
   * generated intro or the brief/walkthrough LLM rewrite. Validated by
   * `src/compose/episode_script.ts` (`validateScriptEdit`).
   */
  editedScript?: EditedScript;
  /**
   * Per-episode narrator voice override for direct mode (Wave M3), validated against
   * `GEMINI_TTS_VOICES`. Takes precedence over the source, user and deployment voices.
   */
  voice?: string;
  /** Cached R2 blob key for this episode's raster cover art (`art/<userId>/episode/<episodeId>.png`). */
  artworkKey?: string;
  /** Chapter markers aligned to synthesized segment boundaries (Podcasting 2.0 JSON Chapters). */
  chapters?: EpisodeChapter[];
  /**
   * Terminal audio upload retries recorded by the worker (audio-feed-lqd6).
   * Bounded by maxUploadRetries so budget-interrupted uploads do not churn forever.
   */
  uploadRetry?: number;
}

/**
 * How long a worker may hold an episode before another may take it over.
 *
 * Sized against the LONGEST plausible synthesis, not the average. If a lease
 * expires while the first worker is still spending, a second worker takes the
 * claim mid-call and both pay — which is audio-feed-vfs again, arriving by a
 * different route. A short article measured ~10s, but a two-voice deep dive on
 * a long article is minutes, and that is the number that matters.
 *
 * The asymmetry decides it: too long merely delays a retry after a crash; too
 * short bills twice. So err long.
 */
export const DEFAULT_CLAIM_LEASE_MS = 15 * 60_000;

/**
 * Claims allowed before an episode is abandoned as unprocessable.
 *
 * Lease-expiry recovery without a bound is a perpetual motion machine for a
 * poison job: crash, expire, re-claim, crash, bill again.
 */
export const DEFAULT_MAX_CLAIMS = 3;

/**
 * Pure pre-turn refusals allowed before `claimEpisode` fails the episode
 * (audio-feed-refcap).
 *
 * Its own constant, not maxClaims, and deliberately larger:
 *
 * - It MUST exceed the claims cap, or a transient that consumed one full claims
 *   cap of refusals (exactly Paul's production episode: refused pre-turn 1 on
 *   claim 3/3) would fail on the very next tick — the bug this counter exists to
 *   fix. `preturnRefusalCap` therefore floors at maxClaims + 1 for any config.
 * - The default 6 = 2 × DEFAULT_MAX_CLAIMS: refusals are provably zero-spend
 *   (pinned by test), so a higher cap costs only time-to-terminal-failure, and
 *   two consecutive transients still recover while a persistently slow pre-turn
 *   fails deterministically on the tick after the sixth refusal.
 */
export const MAX_PRETURN_REFUSALS = 2 * DEFAULT_MAX_CLAIMS;

/**
 * The refusal cap for a claim budget: the stated constant, but never at or below
 * the claims cap — see MAX_PRETURN_REFUSALS for why the floor exists.
 */
export function preturnRefusalCap(maxClaims: number): number {
  return Math.max(MAX_PRETURN_REFUSALS, maxClaims + 1);
}

/**
 * The terminal reason for a refusal-exhausted episode (audio-feed-refcap).
 *
 * Distinct by construction from the zero-progress spend exhaustion ("zero durable
 * progress across all claims"): this names the pre-turn preflight and the fact
 * that not one paid turn was ever initiated, so an operator can tell a zero-spend
 * preflight loop from real spend that produced nothing.
 */
export function preturnRefusalExhaustedError(refusals: number, cap: number): string {
  return `pre-turn preflight refused ${refusals} times without ever initiating a paid turn; ` +
    `failed at the refusal cap of ${cap} to bound the zero-spend retry loop`;
}

/** The stable prefix of preturnRefusalExhaustedError, used to recognise the reason. */
export const PRETURN_REFUSAL_ERROR_PREFIX = "pre-turn preflight refused";

/** Whether an episode's error is the refusal-cap exhaustion (audio-feed-refcap). */
export function isPreturnRefusalExhaustion(error?: string): boolean {
  return typeof error === "string" && error.startsWith(PRETURN_REFUSAL_ERROR_PREFIX);
}

/**
 * Terminal-upload retries allowed before an episode fails terminally (audio-feed-lqd6).
 *
 * An upload interrupted by the invocation budget yields with phase upload_retry
 * and resets attempts to 0. A distinct counter bounds the retry churn so an
 * upload that cannot finish does not retry forever.
 */
export const DEFAULT_MAX_UPLOAD_RETRIES = 3;

/**
 * Whether an existing claim may be taken over.
 *
 * A `synthesizing` episode with NO `claimedAt` is treated as expired on
 * purpose: records written before leases existed are exactly the stranded ones
 * this is meant to rescue, and refusing to reclaim them would leave every
 * already-stuck episode stuck forever.
 */
export function isClaimExpired(
  episode: Pick<Episode, "claimedAt">,
  nowMs: number,
  leaseMs: number = DEFAULT_CLAIM_LEASE_MS,
): boolean {
  if (!episode.claimedAt) return true;
  const claimedAtMs = Date.parse(episode.claimedAt);
  if (!Number.isFinite(claimedAtMs)) return true;
  return nowMs - claimedAtMs >= leaseMs;
}

/**
 * Order live claims by how soon their lease stops being honoured (audio-feed-exww).
 *
 * The admin lease view answers "what is about to expire", so the soonest-expiring claim is the
 * one the operator must see first. A claim with no readable `claimedAt` sorts first rather than
 * last: the store cannot say when it was taken, which is a reason to look at it, not to bury it.
 *
 * Shared by both storage adapters so their listing order cannot diverge — the conformance suite
 * asserts the order against both, and two comparators would let that pass in memory and fail in KV.
 */
export function oldestClaimFirst(
  a: Pick<Episode, "claimedAt">,
  b: Pick<Episode, "claimedAt">,
): number {
  const at = a.claimedAt ? Date.parse(a.claimedAt) : NaN;
  const bt = b.claimedAt ? Date.parse(b.claimedAt) : NaN;
  const aMissing = !Number.isFinite(at);
  const bMissing = !Number.isFinite(bt);
  if (aMissing || bMissing) return aMissing === bMissing ? 0 : (aMissing ? -1 : 1);
  return at - bt;
}

/**
 * An episode is publishable in a feed only when it has playable audio. A regenerating
 * episode keeps publishing its old audio until the new audio replaces it (audio-feed-8oz).
 */
export function isPublishable(
  episode: Episode,
): episode is Episode & { audioKey: string; contentType: string } {
  const live = episode.status === "ready" ||
    (!!episode.regenerating &&
      (episode.status === "pending" || episode.status === "synthesizing"));
  return live && !!episode.audioKey && !!episode.contentType;
}

/**
 * The record to write when a claimed synthesis ends without new audio: `failed` for a
 * first synthesis, but back to `ready` on the old audio for a regeneration, so a
 * failed or abandoned regeneration never takes a playable episode out of the feed.
 * Claim fields are left to the caller.
 */
export function unsynthesized(episode: Episode, error: string): Episode {
  if (episode.regenerating && episode.audioKey && episode.contentType) {
    return {
      ...episode,
      status: "ready",
      regenerating: undefined,
      scriptTurns: undefined,
      phase: "ready",
      error,
    };
  }
  return { ...episode, status: "failed", error };
}

/**
 * Canonical blob key for an episode's audio. Every lane must use this helper so
 * keys stay predictable across adapters.
 *
 * `revision` gives regenerated audio a NEW key (audio-feed-8oz): /audio is served
 * `immutable`, so reusing a key would leave caches serving the old bytes forever.
 */
export function audioBlobKey(
  episode: Pick<Episode, "userId" | "id" | "mode">,
  ext = "mp3",
  revision?: string,
) {
  const name = revision ? `${episode.id}-${revision}` : episode.id;
  return `audio/${episode.userId}/${episode.mode}/${name}.${ext}`;
}

/**
 * Split `audio/<userId>/<mode>/<id>[-<rev>].<ext>` (see `audioBlobKey`). Ids are
 * UUIDs and contain hyphens, so every hyphen-boundary prefix of the name is a
 * candidate id; a wrong candidate can only make a key look referenced, which
 * keeps a blob rather than deleting one.
 */
export function parseAudioBlobKey(
  key: string,
): { userId: string; candidateIds: string[]; segmentEpisodeId?: string } | null {
  const segment = /^audio-segments\/([^/]+)\/([^/]+)\/[^/]+$/.exec(key);
  if (segment?.[1] && segment[2]) {
    return { userId: segment[1], candidateIds: [], segmentEpisodeId: segment[2] };
  }
  const match = /^audio\/([^/]+)\/[^/]+\/([^/]+)\.[^./]+$/.exec(key);
  if (!match?.[1] || !match[2]) return null;
  const userId = match[1];
  const parts = match[2].split("-");
  const candidateIds = parts.map((_, i) => parts.slice(0, parts.length - i).join("-"));
  return { userId, candidateIds };
}

/**
 * One persisted TTS segment of an episode's synthesis (audio-feed-wr1u).
 *
 * A long episode is several paid TTS calls. gueb made a run that would outlive its
 * claim lease stop cleanly instead of re-billing the whole episode; this record is what
 * lets the NEXT claim pick up where the dead one stopped: each completed segment's audio
 * is stored under its own blob key and described here, keyed by the hash of the exact
 * text it speaks, so a re-split (a breath boundary moving, an article edit landing
 * between attempts) never reuses audio for different words.
 *
 * Lifecycle: `reserve` (claim-conditional CAS, before the paid call) -> `finalize`
 * (claim-conditional, after the blob write) -> reused by any later claim whose split
 * produces the same text at the same prompt version and voice -> deleted with its blobs
 * once the episode's stitched audio is committed. A reservation whose claim lease
 * expired is stealable, exactly like the episode claim itself.
 */
export interface SynthesisSegmentRecord {
  /** Stable id of the segment text: FNV-1a hex of the UTF-8 bytes. */
  textHash: string;
  /** The exact segment text, kept so a reuse can be eyeballed and seam-checked. */
  text: string;
  /** Segments are only reusable for the same prompt generation (see PROMPT_VERSION). */
  promptVersion: string;
  /** The voice that spoke it; a voice change must not reuse another voice's audio. */
  voice: string;
  /** Blob key holding this segment's WAV bytes. Empty until finalized. */
  audioKey: string;
  byteLength: number;
  /** Worker identity that reserved/finalized it; the CAS compares this. */
  owner: string;
  /** ISO instant of the claim under which it was reserved. */
  claimAt: string;
  createdAt: string;
  /** Reserved = paid call in flight or done but not yet blob-written. */
  finalized: boolean;
}

/** Blob key for one persisted synthesis segment. Per-attempt, like episode audio. */
export function segmentBlobKey(
  episode: Pick<Episode, "userId" | "id">,
  textHash: string,
  revision: string,
) {
  return `audio-segments/${episode.userId}/${episode.id}/${textHash}-${revision}.wav`;
}

/**
 * Stable, collision-cheap id for a segment text. Not a security boundary — an identity
 * for reuse — so a fast non-cryptographic hash over the exact UTF-8 bytes is enough, and
 * the record keeps the text itself for seam checks.
 */
export function segmentTextHash(text: string): string {
  const bytes = new TextEncoder().encode(text);
  // FNV-1a 64-bit over the exact UTF-8 bytes, xor-folded to 64 bits of hex.
  let h = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    h ^= BigInt(byte);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  const folded = (h ^ (h >> 32n)) & 0xffffffffffffffffn;
  return folded.toString(16).padStart(16, "0");
}

// ---------------------------------------------------------------------------
// Accounts: sessions, passkeys, setup links (audio-feed-8fc)
// ---------------------------------------------------------------------------

/**
 * A signed-in browser. Keyed by the SHA-256 of the cookie value, never the value
 * itself: a leaked store dump must not be a list of live sessions.
 */
export interface Session {
  /** Hex SHA-256 of the cookie secret. */
  idHash: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
}

/** A registered WebAuthn credential. Public material only. */
export interface PasskeyCredential {
  /** base64url credential id, as the authenticator reports it. */
  id: string;
  userId: string;
  /** base64url COSE public key. */
  publicKey: string;
  counter: number;
  transports?: string[];
  /** A human label, e.g. "Added 2026-09-26". */
  name: string;
  createdAt: string;
  lastUsedAt?: string;
  /** Authenticator Attestation GUID (RFC 4122 UUID, audio-feed-25t). */
  aaguid?: string;
}

/**
 * A one-time enrolment or recovery link issued by an admin. Stored by the hash of
 * its token; the token itself exists only in the URL the admin passes on.
 */
export interface SetupLink {
  tokenHash: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
  issuedBy: string;
}

/**
 * A WebAuthn challenge awaiting its response. Single use and short-lived.
 * `purpose` binds it to the ceremony that minted it, so a sign-in challenge cannot
 * complete a registration.
 */
export interface AuthChallenge {
  challenge: string;
  purpose: "register" | "authenticate";
  /** Registration only: who the new credential belongs to. */
  userId?: string;
  /** Registration by setup link: the link consumed when the ceremony completes. */
  setupTokenHash?: string;
  expiresAt: string;
}

// ---------------------------------------------------------------------------
// Cross-device playback state sync
// ---------------------------------------------------------------------------

export const PLAYBACK_MAX_POSITIONS = 200;
export const PLAYBACK_MAX_PLAYED = 500;
export const PLAYBACK_MAX_QUEUE = 200;
export const PLAYBACK_MIN_RATE = 0.5;
export const PLAYBACK_MAX_RATE = 3.0;
export const PLAYBACK_MAX_ID_LENGTH = 200;

export interface PlaybackPosition {
  /** Playback offset in seconds (>= 0). A 0 value with newer updatedAt clears resume. */
  time: number;
  /** Optional known episode duration in seconds. */
  duration?: number;
  /** Epoch milliseconds when this position was recorded. */
  updatedAt: number;
}

/**
 * Compact, bounded cross-device playback state per subscriber.
 *
 * Persisted in D1 (`playback_state`) and merged conflict-free on write:
 *   - `positions`: per-episode newest-`updatedAt` wins, capped at 200 most recent entries.
 *   - `played`: set union, capped at 500 entries (newest retained).
 *   - `queue`: LWW by `queueUpdatedAt` (falling back to `updatedAt`), capped at 200 entries.
 *   - Preferences (`playbackRate`, `voiceBoost`, `trimSilence`): LWW by `updatedAt`.
 */
export interface PlaybackState {
  positions: Record<string, PlaybackPosition>;
  played: string[];
  queue: string[];
  queueUpdatedAt?: number;
  /** Epoch ms of the last explicit preference edit (rate / voiceBoost / trimSilence). */
  prefsUpdatedAt?: number;
  playbackRate?: number;
  voiceBoost?: boolean;
  trimSilence?: boolean;
  updatedAt: number;
}
