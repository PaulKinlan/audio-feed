/**
 * Storage contracts for audio-feed.
 *
 * Two independent concerns, deliberately kept apart:
 *   - `MetadataStore` — users, sources, articles, episodes. Deno KV in prod.
 *   - `BlobStore`     — audio bytes. R2/S3 in prod, memory/disk in tests.
 *
 * Every implementation of either interface must pass the shared conformance
 * suite in `tests/conformance/`. If your lane needs a new query, add it to the
 * interface *and* the conformance suite — do not reach around the interface
 * into `Deno.openKv()` or `fetch()` from feature code.
 *
 * Owned by: audio-feed-0h8.
 */

import type {
  ApprovalRecord,
  Article,
  AudioMode,
  AuthChallenge,
  Episode,
  EpisodeEditPatch,
  EpisodeStatus,
  OutboxNotification,
  PasskeyCredential,
  PlaybackState,
  Session,
  SetupLink,
  Source,
  SynthesisCounts,
  SynthesisSegmentRecord,
  User,
} from "../types.ts";
import type { PlaybackStatePatch } from "../playback_state.ts";
export { utcDayKey } from "../types.ts";

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------

export interface EpisodeClaim {
  /** Opaque worker identity, recorded for diagnosis. */
  owner: string;
  /** Claim instant, ISO 8601. Passed in so a caller can make time deterministic. */
  now: string;
  /** How long this claim is honoured before another worker may take over. */
  leaseMs: number;
  /**
   * Claims allowed before the episode is abandoned as unprocessable.
   *
   * Reached means the store writes `failed` itself and resolves `null`: an
   * input that kills its host must not be re-claimed and re-billed forever.
   */
  maxClaims: number;
}

/** Why a claim was not granted. `superseded` is the interesting one. */
export type ClaimRefusal = "held" | "not-claimable" | "exhausted";

export interface EpisodeQuery {
  userId: string;
  /** Omit for the master feed (all sources). */
  sourceId?: string;
  /** Omit to include both modes. */
  mode?: AudioMode;
  status?: EpisodeStatus;
  /**
   * When true, only publishable episodes are returned (ready, or regenerating with playable audio).
   * Used by RSS and podcast feeds so reach to playable episodes is independent of unpublishable
   * noise (pending/failed/synthesizing) and the page cap bounds publishable work (audio-feed-oxyp1).
   */
  publishable?: boolean;
  /** Newest first. Default 50. */
  limit?: number;
}

export interface EpisodePage extends EpisodeQuery {
  /** Opaque cursor from the previous page; omit for the first page. */
  cursor?: string;
}

export interface EpisodePageResult {
  episodes: Episode[];
  /** Absent when the scan is exhausted. */
  cursor?: string;
}

export interface ListPendingOptions {
  limit?: number;
  cursor?: string;
  nowMs?: number;
  leaseMs?: number;
}

export interface ListPendingResult {
  episodes: Episode[];
  cursor?: string;
}

export interface ListSynthesizingOptions {
  /** Maximum episodes returned. Deliberately a bound, not a cursor: the caller wants a snapshot. */
  limit?: number;
}

export interface ListSynthesizingResult {
  /** Live claims only, soonest lease expiry first (src/types.ts `oldestClaimFirst`). */
  episodes: Episode[];
  /**
   * True when the store held MORE live claims than `limit` — never silently dropped.
   *
   * The truncation happens after the ordering, so the rows present are the ones with the least lease
   * left and `capped` describes what was cut from the far end.
   */
  capped: boolean;
}

// ---------------------------------------------------------------------------
// Operational stats (audio-feed-ndc)
// ---------------------------------------------------------------------------

/**
 * Every background job that records run history. Each keeps its own bounded
 * history, so the adapters iterate this list; RunKind is derived from it so the
 * two cannot drift apart (audio-feed-ct1).
 */
export const RUN_KINDS = ["feed-poll", "synthesis"] as const;

/** Which background job a run record describes. */
export type RunKind = (typeof RUN_KINDS)[number];

/** How a run was started. `cron` is Deno.cron; `manual` is an admin trigger. */
export type RunTrigger = "cron" | "manual";

/**
 * One completed background run, for the admin dashboard's history.
 *
 * Recorded after the run finishes, including when it threw — a run that failed
 * is the one an operator most needs to see, so `error` is part of the record
 * rather than a reason not to write one.
 */
export interface RunRecord {
  id: string;
  kind: RunKind;
  trigger: RunTrigger;
  /** ISO 8601. History is ordered newest-first on this. */
  startedAt: string;
  durationMs: number;
  /** feed-poll: sources polled, episodes queued, sources that errored. */
  polled?: number;
  queued?: number;
  failed?: number;
  /** synthesis: episodes finished, deferred behind an unapproved user. */
  ready?: number;
  deferred?: number;
  /** Present only when the run threw. */
  error?: string;
  /** Individual item failure reasons (bounded to e.g. first 10, audio-feed-e1d). */
  errors?: string[];
  /**
   * A scheduled tick that did nothing (audio-feed-0ob). A run of idle ticks is
   * kept as one row, the latest, so a job that is nearly always idle does not
   * fill its history with them.
   */
  idle?: boolean;
}

/**
 * Enclosure request counts.
 *
 * NOT the same as "plays". Counted at the audio route, so a store that hands out
 * direct URLs (S3/R2) is counted when the redirect is ISSUED, not when the
 * client finishes downloading — the bytes never reach us. The dashboard labels
 * this honestly rather than implying a completed download.
 */
export interface DownloadCounts {
  total: number;
  /** Descending by count. Only users with at least one request appear. */
  perUser: { userId: string; count: number }[];
}

// ---------------------------------------------------------------------------
// Metadata: domain repositories (audio-feed-d9sl Phase 1)
// ---------------------------------------------------------------------------
//
// WHY THIS IS GROUPED, AND NOT YET SPLIT
// `MetadataStore` was one ~60-method interface implemented by two 1,000-1,600 line classes and
// exercised by an 81KB conformance suite. Those three files are the repo's top collision hotspots
// (kv.ts: 30 changes in 30 days), so two feature lanes working on different entities — auth and
// episodes, say — conflicted in the same files for no shared reason. Phase 1 is deliberately
// TYPE-LEVEL ONLY: every method keeps its exact signature, its order within its own concern and
// its implementation, so no call can behave differently. What changes is that each entity owns an
// interface, `MetadataStore` composes them, and `MetadataRepositories` hands call sites a domain
// view (`stores.metadata.repositories.episodes.listPendingEpisodes(…)`) to migrate to one domain at
// a time without touching the other 60 methods. `tests/storage_repositories_test.ts` proves the
// grouping is exhaustive and non-overlapping at compile time. Extracting each implementation and
// the conformance suite along these boundaries is Phase 2/3 — see docs/adr/0001-domain-repositories.md,
// audio-feed-d9sl and audio-feed-f96o.

/**
 * Users: accounts, approval state, feed tokens and the admin role.
 */
export interface UserRepository {
  // -- users ------------------------------------------------------------
  /**
   * Atomic first write. Resolves `false` — never throws — when the email or the
   * feed token is already taken.
   *
   * Separate from `putUser` because signup needs an uniqueness guarantee that a
   * read-then-write cannot give: two concurrent signups for one email both see
   * "free" and both succeed. Callers map `false` to their own duplicate error.
   */
  insertUser(user: User): Promise<boolean>;
  /** Update an existing user. Keeps the email and feed-token indexes in step. */
  putUser(user: User): Promise<void>;
  getUser(id: string): Promise<User | null>;
  getUserByEmail(email: string): Promise<User | null>;
  /** Resolves `null` for an unknown, empty, or malformed token. Never throws. */
  getUserByFeedToken(token: string): Promise<User | null>;
  listUsers(): Promise<User[]>;
  /**
   * Write a status change and its ledger entry in ONE commit.
   *
   * Two calls would let the ledger disagree with the user it describes — an
   * approval that happened with no record, or a record for an approval that
   * did not. The audit trail is only worth having if it cannot drift.
   */
  recordApproval(user: User, record: ApprovalRecord): Promise<void>;
  /** Oldest first. The admin audit trail. */
  listApprovalLog(): Promise<ApprovalRecord[]>;
  /**
   * Grant or revoke admin and write a `role` ledger entry in ONE commit
   * (audio-feed-8fc). Refuses (`last-admin`) any change that would leave no
   * approved admin, atomically: of two concurrent demotions of the last two
   * admins exactly one succeeds. `unchanged` writes nothing.
   */
  setAdminRole(
    userId: string,
    isAdmin: boolean,
    by: { adminId: string; at: string },
  ): Promise<"changed" | "unchanged" | "last-admin" | "missing">;
}

/**
 * Sources: the subscriptions a user's feed is built from.
 */
export interface SourceRepository {
  putSource(source: Source): Promise<void>;
  getSource(userId: string, id: string): Promise<Source | null>;
  listSources(userId: string): Promise<Source[]>;
  deleteSource(userId: string, id: string): Promise<void>;
}

/**
 * Articles: ingested content, the URL dedupe index, and the article+episode pairs ingest writes
 * atomically so a subscriber never sees one without the other.
 */
export interface ArticleRepository {
  putArticle(article: Article): Promise<void>;
  /**
   * Atomic first write for an article (audio-feed-33m).
   * Resolves `true` if the article was inserted, or `false` if an article
   * with the same URL already exists for this user.
   *
   * A queueing caller almost always wants `insertArticleWithEpisodeIfAbsent`
   * instead: an article stored without its episode is a tombstone (audio-feed-2th).
   * This one stays for callers that genuinely write the article alone.
   */
  insertArticleIfAbsent(article: Article): Promise<boolean>;
  /**
   * Atomic first write for an article AND the episode that will narrate it
   * (audio-feed-2th).
   *
   * Resolves `true` when both landed, `false` when an article with the same URL
   * already exists for this user — in which case NEITHER record was written.
   *
   * This exists because the two records are one promise to the subscriber. Write
   * them separately and an article that commits with an episode that does not
   * leaves a tombstone: every later poll sees the article, skips the URL, and no
   * retry can create the missing episode. One commit removes the window instead of
   * narrowing it. The same method also carries the audio-feed-33m dedupe guarantee,
   * so callers never need `insertArticleIfAbsent` + `putEpisode` side by side.
   */
  insertArticleWithEpisodeIfAbsent(article: Article, episode: Episode): Promise<boolean>;

  /**
   * Write an article and its episode in ONE commit, with no URL dedupe
   * (audio-feed-d8q).
   *
   * The inbox path needs the pair guarantee of `insertArticleWithEpisodeIfAbsent`
   * without its refusal: re-sending the same URL to "Send to Audio" is a request
   * for another episode, not a duplicate to drop. What must not happen either way
   * is the half-write — an article stored with no episode is a URL that every later
   * feed poll skips, because queueItems dedupes on the article alone. Measured on
   * main before this existed: an article stored with no episode made a feed poll of
   * that same URL report queued=0 skipped=1 episodes=0, forever.
   *
   * Throws if the commit fails, so the caller's error path is the whole story: after
   * a throw, nothing was stored and a retry starts from clean.
   */
  putArticleWithEpisode(article: Article, episode: Episode): Promise<void>;
  getArticle(userId: string, id: string): Promise<Article | null>;
  /**
   * Batched `getArticle` (audio-feed-3jb): the player resolves the author for every row it
   * lists, so a per-row await was up to 200 serial remote reads behind one page. The result
   * order matches `ids`; a missing article is `null` in its slot.
   */
  getArticles(userId: string, ids: string[]): Promise<(Article | null)[]>;
  /** Dedupe hook for repeat ingests of the same URL. */
  findArticleByUrl(userId: string, url: string): Promise<Article | null>;
  /**
   * Batched URL existence check querying only the URL index (no article/chunk hydration).
   * Returns the subset of `urls` already present for `userId`.
   */
  findExistingArticleUrls(userId: string, urls: string[]): Promise<Set<string>>;
  deleteArticle(userId: string, id: string): Promise<void>;
}

/**
 * Episodes: the unit a subscriber downloads, from `pending` through the claim that bounds paid
 * work, completion, failure, and the two recovery transitions (retry a failure, regenerate a
 * published episode).
 */
export interface EpisodeBilling {
  byteLength: number;
  at?: Date;
}

export interface EpisodeRepository {
  putEpisode(episode: Episode): Promise<void>;
  getEpisode(userId: string, id: string): Promise<Episode | null>;
  deleteEpisode(userId: string, id: string): Promise<boolean>;
  /**
   * Backfill sourceTitle on an existing episode with optimistic concurrency control (CAS).
   * Resolves `false` if the episode does not exist (prevents resurrection, audio-feed-hvn).
   */
  backfillEpisodeSourceTitle(userId: string, id: string, sourceTitle: string): Promise<boolean>;

  /**
   * Atomically updates an episode's audioKey only if the stored audioKey matches expectedKey.
   * If the record does not exist or stored audioKey !== expectedKey, returns false without mutating.
   * Concurrent writers updating other fields (or changing audioKey) win (audio-feed-9731).
   */
  updateEpisodeAudioKeyIfCurrent(
    userId: string,
    id: string,
    expectedKey: string,
    newKey: string,
  ): Promise<boolean>;
  /**
   * Newest first. Backs both the per-source and master feeds.
   *
   * `limit` bounds MATCHES, not index entries examined: a filtered query keeps
   * scanning until it has `limit` matching episodes or the index is exhausted.
   * That distinction is the whole difference between this and `listEpisodePage`
   * below, and it is load-bearing — the drain loops in `compose.ts` stop on an
   * empty batch, so a `limit` that bounded entries would let them report success
   * over episodes they never removed (audio-feed-m04).
   */
  listEpisodes(query: EpisodeQuery): Promise<Episode[]>;
  /**
   * Cursor-paged `listEpisodes`, so a full-catalogue scan never has to be held
   * in memory at once (audio-feed-att). Cursors are adapter-defined and opaque;
   * they address a position in the index scan, so this is not a stable snapshot
   * across concurrent writes.
   *
   * A page can hold fewer than `limit` episodes — entries the query filters out
   * still consume the underlying scan — so keep paging until `cursor` is absent
   * rather than treating a short page as the end. Here `limit` bounds the scan
   * worked, not the matches returned; `listEpisodes` above is the variant whose
   * `limit` counts matches. The two adapters differ in how tightly they honour
   * this `limit` (memory bounds matches, KV bounds entries), which is why callers
   * must page to exhaustion rather than infer completion from a short page.
   */
  listEpisodePage(query: EpisodePage): Promise<EpisodePageResult>;
  /**
   * Pending and recoverable episodes, in the order the synthesis worker must take them.
   * Cross-user queue backing the synthesis worker (audio-feed-bbb).
   *
   * Ordering is NOT plain FIFO: new work is served ahead of regenerations, and each of those
   * two groups is FIFO by `createdAt` (audio-feed-15e). A regeneration keeps the createdAt it
   * was published with — that date is the episode's position in the feed and in the player —
   * so a single FIFO queue let a "Regenerate all" after a prompt change place every re-render
   * ahead of anything ingested afterwards, and the subscriber's newest article waited behind
   * work on audio they could already hear.
   *
   * Regenerations are never starved by this: they are the same scan, in a later segment of the
   * queue key, so an idle new-work segment simply falls through to them.
   */
  listPendingEpisodes(opts?: ListPendingOptions): Promise<ListPendingResult>;
  /**
   * Every episode a worker holds RIGHT NOW, soonest lease expiry first (audio-feed-exww).
   *
   * `listPendingEpisodes` deliberately EXCLUDES a live claim: it answers "what may be worked"
   * (pending work, plus synthesizing episodes whose lease already expired), so a claim inside its
   * lease is not in it. That leaves no way to answer "who is holding what, in which phase, and when
   * does the lease stop being honoured" — the question the admin status page exists for, and the
   * one that must still be answerable while the workers are unreachable.
   *
   * The read is the episode index the claim transitions already maintain, not the worker: a page
   * that asked the worker what it held would be blank in exactly the incident it is for. Only
   * `synthesizing` episodes with a claim are returned, so the listing cannot contain an episode the
   * queue is still free to hand to another worker.
   *
   * THE CAP IS APPLIED AFTER THE ORDERING (audio-feed-kxhq): `limit` truncates the ordered listing,
   * never the underlying index scan, so "soonest lease expiry first" is true of the rows returned at
   * any `limit` and `capped` says whether anything was dropped. An implementation that truncated in
   * index order would drop the most recently created episodes' claims, which is where a stranded
   * long-running upload is most likely to be.
   */
  listSynthesizingEpisodes(opts?: ListSynthesizingOptions): Promise<ListSynthesizingResult>;
  /**
   * Take exclusive ownership of an episode for synthesis, atomically.
   *
   * Resolves the claimed episode (status `synthesizing`, claim recorded), or
   * `null` when the caller did not win it. `null` is the normal, expected
   * answer — never an error — and the caller simply moves to the next job.
   *
   * Claimable means: `pending`, or `synthesizing` with an expired lease.
   * Anything else (`ready`, `failed`, a live claim) resolves `null`.
   *
   * This exists because `putEpisode` is a blind write. Read-then-write lets two
   * workers both observe `pending`, both write `synthesizing`, and both call a
   * paid API for the same episode — the second write wins silently and the
   * first synthesis is billed and discarded (audio-feed-vfs). Every
   * implementation must make the losing claim fail, not merely be unlikely.
   */
  claimEpisode(
    userId: string,
    episodeId: string,
    claim: EpisodeClaim,
  ): Promise<Episode | null>;
  /**
   * Write a terminal state (`ready` / `failed`), but only if the caller still
   * owns the claim.
   *
   * Resolves `false` when the episode has moved on — a different owner, or a
   * state that is no longer `synthesizing`. That happens when a slow worker
   * finishes after its lease expired and another worker already completed the
   * job; an unguarded `putEpisode` there would overwrite the winner's result
   * with stale audio, leaving no trace that it happened.
   *
   * The refusal is a signal worth reporting, not an error to swallow: it means
   * "you were superseded", and the caller should discard its result.
   */
  /**
   * Transition an episode from synthesizing to completed (audio-feed-thrs, audio-feed-9gqs).
   * Status "ready" requires a billing payload (byteLength) in the type and runtime.
   * Status "failed" or unsynthesized error transitions may omit billing.
   */
  completeEpisode<E extends Episode>(
    episode: E,
    owner: string,
    ...args: E extends { status: "ready" } ? [billing: EpisodeBilling] : [billing?: EpisodeBilling]
  ): Promise<boolean>;

  /**
   * Update claim heartbeat and execution phase (audio-feed-siv1), atomically.
   *
   * Validates that the episode is currently `synthesizing` and owned by `owner`.
   * Persists the worker's current phase and heartbeat timestamp so mid-flight
   * isolate crashes or evictions leave a recorded progress trail for retries
   * and abandonment diagnostics.
   *
   * In deepdive mode, may also persist `scriptTurns` so retries resume the same
   * dialogue turns rather than re-rolling stochastic script text.
   *
   * Returns `false` if the claim was lost or superseded.
   */
  touchEpisodeClaim(
    userId: string,
    episodeId: string,
    owner: string,
    update: {
      phase?: string;
      now?: string;
      scriptTurns?: Array<{ speaker: string; text: string }>;
      /**
       * Size of the terminal whole-episode artefact this checkpoint is about to upload
       * (audio-feed-amhn; see `Episode.bytesAttempted`). Optional and additive: a caller that supplies
       * nothing behaves exactly as before, and the value survives the claim so the abandonment record
       * can carry the size of an upload that never finished.
       */
      bytesAttempted?: number;
    },
  ): Promise<boolean>;

  /**
   * Voluntarily yield an in-flight synthesis claim back to the queue (audio-feed-vqu4), atomically.
   *
   * Validates that the episode is currently `synthesizing` and owned by `owner`.
   * Transitions `status` back to `pending`, clears `claimedAt` and `claimedBy`, updates `phase`
   * and `lastHeartbeat`, and resets `attempts` to 0 because forward progress was made cleanly
   * within an invocation budget.
   *
   * Returns `false` if the claim was lost or superseded.
   */
  yieldEpisodeClaim(
    userId: string,
    episodeId: string,
    owner: string,
    update?: {
      phase?: string;
      now?: string;
      advanceAttempts?: boolean;
      /** Pure pre-turn refusal: count the refusal and return the claim own increment (attempts stays monotone) (audio-feed-refcap). */
      incrementRefusals?: boolean;
      uploadRetry?: number;
      incrementUploadRetry?: boolean;
    },
  ): Promise<boolean>;

  /**
   * Put a FAILED episode back in the synthesis queue (audio-feed-7s2), atomically.
   *
   * This is the subscriber's "try again", and it is deliberately a different method from
   * `requeueEpisode` rather than a flag on it, because the two transitions mean different
   * things: a requeue starts from `ready` and KEEPS the old audio playable while the new
   * render is made, whereas a retry starts from `failed`, where there is no trustworthy
   * audio to keep playing. One method accepting both would either strand a failed episode
   * or, worse, mark a broken render as publishable.
   *
   * So the episode returns to `pending` with its error cleared and a fresh claim budget,
   * and WITHOUT `regenerating` — which is what keeps it out of the feed until it actually
   * has audio again. The audio fields stay on the record so a partially-written blob is
   * still reachable by the failed-blob path rather than orphaned here.
   *
   * Resolves the queued episode, or `null` when there is nothing to do: not failed (a
   * ready episode is requeueEpisode's job; a pending or synthesizing one is already
   * queued), no such episode, or a concurrent write won the race.
   */
  retryEpisode(userId: string, id: string, patch?: EpisodeEditPatch): Promise<Episode | null>;
  /**
   * Queue a published (`ready`) episode for re-synthesis with the current prompts
   * (audio-feed-8oz), atomically. The episode goes back to `pending` with
   * `regenerating` set and a fresh claim budget, KEEPING its audio fields, so it
   * stays publishable on the old audio until the worker swaps the new key in.
   *
   * Resolves the queued episode, or `null` when there is nothing to do: already
   * queued or synthesizing (so a repeat is idempotent), no audio, or no episode.
   *
   * `patch` (Wave M3 script editor) is applied inside the SAME compare-and-swap as the
   * transition, so a subscriber's edited script/style/voice and the re-queue land together or
   * not at all. `retryEpisode` accepts the same patch.
   */
  requeueEpisode(userId: string, id: string, patch?: EpisodeEditPatch): Promise<Episode | null>;
  /**
   * Abandon a queued or in-flight regeneration, restoring the episode to `ready` on
   * its old audio. A worker still holding the claim is then refused by
   * `completeEpisode`. Resolves `false` for anything that is not regenerating.
   */
  cancelRegeneration(userId: string, id: string): Promise<boolean>;
}

/**
 * Synthesis segments: the per-segment reservation that stops a retried episode paying twice for
 * audio it already has (audio-feed-wr1u).
 */
export interface SynthesisSegmentRepository {
  /**
   * Reserve a synthesis segment slot BEFORE paying for its TTS call (audio-feed-wr1u).
   *
   * The CAS is the spend guard: only the worker holding the live claim may reserve, and a
   * slot already finalized for the same text is reported as such so the caller reuses the
   * stored audio instead of billing again. A reservation left by a claim whose lease has
   * expired is stealable, exactly like the episode claim itself.
   *
   * Slots are keyed by (text hash, prompt version, voice): a prompt bump or a voice change
   * opens a NEW slot beside the old record instead of fighting it, so a run that resumes
   * after such a drift persists its re-spoken segments rather than deleting them as
   * superseded. The old record stays until the episode's sweep reclaims its blob.
   *
   * - "reserved": the slot is this caller's now; go spend, then finalize.
   * - "finalized": a completed segment for this exact text already exists; reuse its audio.
   * - "no-claim": the caller does not hold the live claim (superseded, lease expired, or
   *   never claimed); spend nothing.
   */
  reserveSynthesisSegment(
    userId: string,
    episodeId: string,
    record: SynthesisSegmentRecord,
    nowMs: number,
    leaseMs: number,
  ): Promise<"reserved" | "finalized" | "no-claim">;

  /**
   * Attach the stored blob to a reservation. Claim-conditional and reservation-conditional:
   * a superseded worker, or anyone finalizing a slot they did not reserve, gets false and
   * must delete its own orphan blob.
   */
  finalizeSynthesisSegment(
    userId: string,
    episodeId: string,
    slot: { textHash: string; promptVersion: string; voice: string },
    audio: { audioKey: string; byteLength: number },
    owner: string,
    nowMs: number,
    leaseMs: number,
  ): Promise<boolean>;

  /** Every persisted segment record for an episode, in reservation order. */
  listSynthesisSegments(userId: string, episodeId: string): Promise<SynthesisSegmentRecord[]>;

  /** Drop all segment records for an episode (their blobs are the caller's problem). */
  clearSynthesisSegments(userId: string, episodeId: string): Promise<void>;
}

/**
 * Orphaned audio blobs: keys a delete failed on after they became unreferenced, kept so a later
 * sweep can retry them (audio-feed-8oz).
 */
export interface OrphanBlobRepository {
  /**
   * Blobs a delete failed on after they became unreferenced, kept so a later
   * synthesis batch can retry them (audio-feed-8oz). Recording a key twice keeps
   * one record; forgetting an unknown key is a no-op.
   */
  recordOrphanBlob(key: string): Promise<void>;
  listOrphanBlobs(limit: number): Promise<string[]>;
  forgetOrphanBlob(key: string): Promise<void>;
}

/**
 * Operational counters: enclosure requests and synthesis spend (audio-feed-ndc). Both are
 * read-modify-writes that must be atomic across isolates.
 */
export interface UsageRepository {
  /**
   * Count one enclosure request, against the total and against `userId` when
   * the blob key identifies one.
   *
   * MUST be atomic per counter. A read-modify-write loses increments under
   * concurrency, and this is the one route podcast clients hammer: measured on
   * Deno KV, 200 concurrent read-modify-writes landed 1 of 200, while 200
   * atomic increments landed all 200.
   *
   * Resolves rather than throwing on a storage failure. A counter is not worth
   * failing a download for.
   */
  recordDownload(userId: string | null): Promise<void>;
  getDownloadCounts(): Promise<DownloadCounts>;

  /**
   * Record synthesis statistics for a user (audio-feed-9mp, audio-feed-akm).
   * Increments total count, byte length, and daily window count atomically.
   *
   * Unlike recordDownload (which is telemetry that must never abort audio delivery),
   * recordSynthesis backs the financial spend ceiling. Failures are retried,
   * logged loudly via console.error, and propagated to the caller.
   */
  recordSynthesis(userId: string, bytes: number, at?: Date): Promise<void>;
  getSynthesisCounts(today?: string): Promise<SynthesisCounts>;
  getUserDailySynthesisCount(userId: string, day: string): Promise<number>;
  /**
   * Paid episodes recorded on a UTC day across every subscriber (audio-feed-m182).
   *
   * Written in the same transaction as the per-user counter, so the two cannot drift apart; the
   * conformance suite asserts the sum invariant.
   */
  getDailySynthesisCount(day: string): Promise<number>;
}

/**
 * The outbox for on-demand ingest notifications (audio-feed-np5): delivery failures must not
 * affect synthesis or audio publishing.
 */
export interface NotificationRepository {
  /**
   * Outbox notification queue for on-demand ingest completion.
   * Delivery failures must not affect synthesis or audio publishing.
   */
  queueNotification(notification: OutboxNotification): Promise<void>;
  listOutbox(limit?: number): Promise<OutboxNotification[]>;
  ackNotification(id: string): Promise<boolean>;
}

/**
 * Background-job history for the admin dashboard: one row per completed run, appended and pruned
 * per job (audio-feed-att, audio-feed-ct1, audio-feed-0ob).
 */
export interface RunRepository {
  /**
   * `RUN_HISTORY_LIMIT`.
   *
   * Bounded on write, deliberately: an unbounded history is the audio-feed-att
   * failure — a scan that is cheap today and a multi-megabyte read later.
   *
   * Bounded PER JOB, also deliberately (audio-feed-ct1). One shared cap let the
   * synthesis cron, which records a run every 2 minutes even when idle, push the
   * 15-minute feed poll out of the history entirely, and the dashboard then said
   * a poller that had only stopped had never run.
   *
   * An idle tick replaces its job's newest row when that row is an idle tick
   * that started no later (audio-feed-0ob). The synthesis cron is idle on nearly
   * all of its 720 ticks a day, and appending each one then pruning past the
   * limit read the job's whole history on every one of them.
   */
  recordRun(record: RunRecord): Promise<void>;
  /**
   * Newest first across every job, ties broken by `compareRunsNewestFirst`. The
   * default limit returns everything retained.
   *
   * `kind` scopes the read to ONE job (audio-feed-506m). Without it, a caller
   * asking for the newest `n` runs gets a page merged across jobs and then cut, so
   * a job that records often — the synthesis cron ticks every two minutes even when
   * idle — can push another job's only recent run out of the page entirely. The
   * admin observability page asked whether the synthesis queue was draining that
   * way and concluded "no run recorded" from a page full of feed polls.
   */
  listRuns(limit?: number, kind?: RunKind): Promise<RunRecord[]>;
}

/**
 * Accounts storage (audio-feed-8fc): sessions, passkey credentials, setup links and challenges.
 *
 * Storage only. Expiry, hashing and ownership rules live in src/auth/, which checks `expiresAt` on
 * every read; an adapter may also drop expired rows.
 */
export interface AuthRepository {
  // -- accounts (audio-feed-8fc) -------------------------------------------
  //
  // Storage only. Expiry, hashing and ownership rules live in src/auth/, which
  // checks `expiresAt` on every read; an adapter may also drop expired rows.

  putSession(session: Session): Promise<void>;
  getSession(idHash: string): Promise<Session | null>;
  deleteSession(idHash: string): Promise<void>;

  /** Insert or update (the signature counter changes on every sign-in). */
  putCredential(credential: PasskeyCredential): Promise<void>;
  getCredential(id: string): Promise<PasskeyCredential | null>;
  /** Oldest first. */
  listCredentials(userId: string): Promise<PasskeyCredential[]>;
  /**
   * Delete a passkey unless it is the owner's last one, as ONE step: of two
   * concurrent deletes of a user's last two passkeys exactly one succeeds.
   * `missing` when the credential does not exist or belongs to someone else.
   */
  deleteCredential(userId: string, id: string): Promise<"deleted" | "last" | "missing">;

  putSetupLink(link: SetupLink): Promise<void>;
  /** Read without consuming, so a page can say whose link it is. */
  getSetupLink(tokenHash: string): Promise<SetupLink | null>;
  /**
   * Take the link and delete it in ONE step. Of two concurrent consumers exactly
   * one gets the link and the other `null`: a setup link is single use.
   */
  consumeSetupLink(tokenHash: string): Promise<SetupLink | null>;

  putChallenge(challenge: AuthChallenge): Promise<void>;
  /** Single use, with the same exactly-one guarantee as `consumeSetupLink`. */
  consumeChallenge(challenge: string): Promise<AuthChallenge | null>;
}

// -- observability: the log store (audio-feed-wzv9) -------------------------

export type LogSeverity = "debug" | "info" | "warn" | "error";

/** Which process wrote a record. One shape covers all of them, deliberately. */
export type LogProcess = "app" | "worker" | "cron" | "queue" | "cli" | "storage";

/**
 * One structured log record, the same shape from every process.
 *
 * `seq` is the cursor: assigned by the store, monotonically increasing, and durable across
 * restarts. It is the ONLY ordering key - the errors API (obs-1) is explicit that a timestamp
 * cursor collides and loses events, so `time` is for humans and `seq` is for reading.
 *
 * The rest is the field list obs-1 publishes, plus what the two consumer beads need:
 * `durationMs` for obs-4's traces (a slow synthesis and a bad LCP are the same class of
 * finding), and `phase`/`attempt`/`reason` for the siv1 defect this store exists to make
 * answerable - a claim that died before its terminal write used to leave nothing to read.
 */
export interface LogRecord {
  /** Assigned by the store under a compare-and-swap. Never supplied by a caller. */
  seq: number;
  time: string;
  severity: LogSeverity;
  /**
   * Stable dotted classifier ("synthesis.claim", "csp.violation"), not free text: obs-1 counts
   * by it and obs-3 ranks by it.
   */
  type: string;
  message: string;
  process: LogProcess;
  /** Carries one id across every record of a request or a job. */
  correlationId?: string;
  route?: string;
  job?: string;
  episodeId?: string;
  userId?: string;
  /** The siv1 triple: how far the work got, which attempt, and why it ended. */
  phase?: string;
  attempt?: number;
  reason?: string;
  /** Errors only, verbatim (capped, control characters stripped). */
  stack?: string;
  durationMs?: number;
  /** Bounded, redacted structured extras. */
  context?: Record<string, unknown>;
}

/** A read window. `sinceSeq` is EXCLUSIVE: pass the last seq you have already seen. */
export interface LogQuery {
  sinceSeq?: number;
  untilSeq?: number;
  limit?: number;
}

/**
 * What the store still holds. `oldestSeq` is what makes obs-1's "cursor too old" answerable
 * rather than a silent skip: a cursor below it has to be refused, and the API can only know
 * that if the store will say what it retained. An empty store has oldestSeq > newestSeq.
 */
export interface LogBounds {
  oldestSeq: number;
  newestSeq: number;
}

export interface LogSummary {
  total: number;
  bySeverity: Record<LogSeverity, number>;
  byType: { type: string; count: number }[];
  /**
   * The highest sequence the scan actually COUNTED, or `sinceSeq` when it counted nothing.
   *
   * A count is bounded, so a count on its own is not a cursor: a caller that advances past what was
   * not counted skips events silently, which is the failure this store exists to make impossible.
   * Reporting the boundary is what lets a reader move forward safely (audio-feed-8d6r).
   */
  countedThroughSeq: number;
  /**
   * Whether records exist AFTER what was counted, so the count is partial.
   *
   * True means "ask again from `countedThroughSeq`"; the summary is still correct about the window it
   * covered, and this is how the caller knows the window it covered was not the whole story.
   */
  truncated: boolean;
}

export type LogAppendOnceResult = "written" | "duplicate" | "changed" | "unavailable";

export interface LogRepository {
  /**
   * Append one record, numbering it. Bounded and redacted on the way in.
   *
   * Resolves to `null` instead of throwing when the write cannot be made: callers are lifecycle
   * paths, and a claim or a finished synthesis must never fail because its log line could not be
   * stored.
   */
  appendLog(record: Omit<LogRecord, "seq">): Promise<LogRecord | null>;
  /**
   * Conditionally append an alert against the exact log snapshot the detector read.
   * The sequence check races safely with terminal writes; the durable key prevents two
   * concurrent scans from reporting the same invocation twice. A changed snapshot
   * must be rescanned, never reported as a clean bill of health.
   */
  appendLogOnce(
    record: Omit<LogRecord, "seq">,
    key: string,
    expectedNewestSeq: number,
  ): Promise<LogAppendOnceResult>;
  listLogs(query?: LogQuery): Promise<LogRecord[]>;
  logBounds(): Promise<LogBounds>;
  summarizeLogs(query?: LogQuery): Promise<LogSummary>;
  /** Retention: drop records older than `before`, advancing what `bounds()` reports. */
  pruneLogs(before: Date): Promise<number>;
}

/**
 * Cross-device playback state sync: per-subscriber positions, played history,
 * Up Next queue, and playback/audio preferences.
 */
export interface PlaybackStateRepository {
  getPlaybackState(userId: string): Promise<PlaybackState | null>;
  putPlaybackState(userId: string, state: PlaybackState): Promise<void>;
  /**
   * Conflict-free merge of `incoming` into the user's persisted playback state:
   * per-episode newest `updatedAt` wins on positions, set union on `played`,
   * LWW on `queue` and audio preferences. Returns the persisted merged state.
   */
  mergePlaybackState(userId: string, incoming: PlaybackStatePatch): Promise<PlaybackState>;
}

/**
 * Every domain of the metadata store, as one object.
 *
 * This composition is what keeps Phase 1 behaviour-preserving: a `MetadataStore` IS each of its
 * repositories, so every existing caller (`stores.metadata.getEpisode(…)`, `MetadataStore["putEpisode"]`)
 * is untouched, while new code can depend on the one domain it actually needs.
 */
export interface MetadataStore
  extends
    UserRepository,
    SourceRepository,
    ArticleRepository,
    EpisodeRepository,
    SynthesisSegmentRepository,
    OrphanBlobRepository,
    UsageRepository,
    NotificationRepository,
    RunRepository,
    AuthRepository,
    LogRepository,
    PlaybackStateRepository {
  /**
   * The domain views of this store; see `MetadataRepositories`.
   *
   * Provided by both implementations so feature code can migrate one domain at a time instead of
   * being rewritten in the same commit as the split that motivates it (audio-feed-d9sl).
   */
  readonly repositories: MetadataRepositories;

  // -- shared counters (audio-feed-2zvc) ------------------------------------

  /**
   * Atomic read-modify-write of a small JSON value, shared across isolates.
   *
   * `mutate` sees the current value (`null` when absent) and returns the next
   * value, or `null` to leave the row untouched. The read and the write are one
   * step: two isolates that both read the same value must not both commit, so
   * the loser retries against what the winner wrote. Resolves the value in the
   * store after the call and whether the mutation was actually applied.
   *
   * **`committed: false` is load-bearing.** A writer that cannot win a commit
   * (every attempt lost its race) gets back the value it read, with nothing
   * written. A caller whose correctness depends on the write — a rate limiter
   * that must not admit an uncounted request — has to fail closed on it rather
   * than treat the returned value as its own. That is why this returns a
   * result object instead of a bare `T | null` (audio-feed-2zvc review).
   *
   * `ttlMs` bounds a row that may never be read again — the rate limiter's
   * per-client list of attempt timestamps. Without it a per-client key would
   * outlive the limiter that owns it.
   *
   * This is what lets the abuse limiters be global instead of per-isolate.
   * Before it they lived in module-level Maps, so the documented bound held
   * inside one Deno Deploy isolate only; guesses spread across isolates were
   * effectively unbounded in aggregate (audio-feed-bns noted the ceiling,
   * audio-feed-2zvc closes it).
   */
  atomicUpdate<T>(
    key: string,
    mutate: (current: T | null) => T | null,
    ttlMs?: number,
  ): Promise<AtomicWrite<T>>;

  close(): Promise<void>;
}

/**
 * The per-domain repositories of one metadata store.
 *
 * Each member is the object that actually implements that domain — since audio-feed-8r1e it is a
 * real per-domain implementation (`src/storage/kv/<domain>.ts`, `src/storage/memory/<domain>.ts`),
 * not the store narrowed by type. A lane can depend on `EpisodeRepository` instead of the 60-method
 * God interface, and change one entity without editing the file every other lane also edits.
 *
 * A store still implements `MetadataStore` in full, and every method there forwards to the same
 * object this exposes, so the two are interchangeable calls. That is deliberate: it keeps ~70 call
 * sites working and gives the conformance suite one entry point to keep pinning.
 */
export interface MetadataRepositories {
  readonly users: UserRepository;
  readonly sources: SourceRepository;
  readonly articles: ArticleRepository;
  readonly episodes: EpisodeRepository;
  readonly segments: SynthesisSegmentRepository;
  readonly orphanBlobs: OrphanBlobRepository;
  readonly usage: UsageRepository;
  readonly notifications: NotificationRepository;
  readonly runs: RunRepository;
  readonly auth: AuthRepository;
  readonly logs: LogRepository;
  readonly playbackState: PlaybackStateRepository;
}

/** The outcome of `MetadataStore.atomicUpdate`: what is stored, and whether we wrote it. */
export interface AtomicWrite<T> {
  /** The value in the store after the call (the unchanged value when not committed). */
  value: T | null;
  /** `true` when `mutate` was applied, `false` when it aborted or lost every race. */
  committed: boolean;
}

/** How many runs each job's history keeps. Older records are dropped on write. */
export const RUN_HISTORY_LIMIT = 50;

/**
 * Newest first; a same-millisecond tie goes to the lower id.
 *
 * Shared by both adapters because merging two jobs' histories makes a tie
 * reachable, and they used to break it in opposite directions (audio-feed-ct1).
 * It is the order the KV adapter's descending keys already list in: inverted
 * time, then the id ascending. An unparseable time sorts as the epoch, as it
 * does there.
 */
export function compareRunsNewestFirst(a: RunRecord, b: RunRecord): number {
  const time = (r: RunRecord) => {
    const ms = Date.parse(r.startedAt);
    return Number.isFinite(ms) ? ms : 0;
  };
  const byTime = time(b) - time(a);
  if (byTime !== 0) return byTime;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Blobs
// ---------------------------------------------------------------------------

export interface BlobInfo {
  key: string;
  size: number;
  contentType: string;
  etag?: string;
}

export interface ByteRange {
  /** Inclusive first byte. */
  start: number;
  /** Inclusive last byte. Omit for "to the end". */
  end?: number;
}

export interface BlobObject extends BlobInfo {
  body: ReadableStream<Uint8Array>;
  /** Present when the read was satisfied as a partial response. */
  range?: { start: number; end: number; total: number };
}

export interface BlobMultipartPart {
  partNumber: number;
  etag: string;
}

export interface BlobMultipartUpload {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(partNumber: number, data: Uint8Array): Promise<BlobMultipartPart>;
  complete(parts: BlobMultipartPart[]): Promise<BlobInfo>;
  abort(): Promise<void>;
}

export interface BlobStore {
  put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    opts?: { contentType?: string; signal?: AbortSignal },
  ): Promise<BlobInfo>;
  /**
   * Optional streaming multipart upload (e.g. Cloudflare R2 native createMultipartUpload).
   * Every non-final part must be at least 5 MiB (5,242,880 bytes) per R2/S3 rules.
   */
  createMultipartUpload?(
    key: string,
    opts?: { contentType?: string; signal?: AbortSignal },
  ): Promise<BlobMultipartUpload>;
  /**
   * Atomic conditional create.
   * If the key already exists, returns `null` without modifying the existing object.
   * Backed by S3 `If-None-Match: *` (HTTP 412 -> null).
   */
  putIfAbsent(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    opts?: { contentType?: string; signal?: AbortSignal },
  ): Promise<BlobInfo | null>;
  /**
   * Range requests are not optional: podcast clients (Apple Podcasts, Pocket
   * Casts, Overcast) seek with `Range`, and a store that ignores it breaks
   * scrubbing.
   */
  get(key: string, opts?: { range?: ByteRange }): Promise<BlobObject | null>;
  head(key: string): Promise<BlobInfo | null>;
  delete(key: string): Promise<void>;
  /**
   * Direct playback URL, signed where the backend requires it.
   * `null` means "this store cannot be reached by a client" — callers fall back
   * to proxying through `GET /audio/:key`.
   */
  url(key: string, opts?: { expiresInSeconds?: number }): Promise<string | null>;
  /**
   * The origin every direct playback URL from `url()` points at (audio-feed-327mm
   * delta). The CSP builder needs it because a no-cors `<audio>` load follows
   * audio.ts's 302 to this cross-origin target, and CSP re-evaluates media-src
   * against the redirect target — so the player pages must permit this origin by
   * name instead of re-widening to a wildcard scheme source.
   *
   * REQUIRED, not optional: a store that answers `url()` with an off-origin URL
   * but omits this method would silently emit `media-src 'self' blob:` while
   * audio.ts still 302s off-origin — the playback-blocking bug, with no compile
   * error. Every implementation must state its answer explicitly.
   *
   * Returning `null` means "this store never redirects off-origin" — either
   * `url()` is always `null`, or every direct URL is same-origin — so media-src
   * stays `'self' blob:` and player requests are proxied instead.
   */
  directUrlOrigin(): string | null;
}

/**
 * `store.directUrlOrigin() ?? null` — the one read a CSP-building route needs
 * (audio-feed-327mm delta). `null` means "nothing to permit": the store never
 * redirects, so media-src stays `'self' blob:` and every no-cors player request
 * is proxied 200 by the audio route instead. The capability is required on every
 * BlobStore, so a store cannot dodge this read by omitting the method.
 */
export function blobStoreDirectUrlOrigin(store: BlobStore): string | null {
  return store.directUrlOrigin() ?? null;
}

/** Thrown for a syntactically valid but unsatisfiable range. */
export class RangeNotSatisfiableError extends Error {
  constructor(readonly size: number) {
    super(`Range not satisfiable for object of ${size} bytes`);
    this.name = "RangeNotSatisfiableError";
  }
}

/**
 * Clamp a requested range against a known object size.
 * Returns `null` when the whole object should be returned.
 */
export function resolveRange(range: ByteRange | undefined, size: number) {
  if (!range) return null;
  if (size === 0) throw new RangeNotSatisfiableError(0);
  const requested = Math.trunc(range.start);

  // Negative start encodes the suffix form (`bytes=-500` → last 500 bytes).
  if (requested < 0 || Object.is(requested, -0)) {
    const suffix = -requested;
    if (suffix === 0 || Object.is(requested, -0)) throw new RangeNotSatisfiableError(size);
    return { start: Math.max(0, size - suffix), end: size - 1, total: size };
  }

  if (requested >= size) throw new RangeNotSatisfiableError(size);
  const end = range.end === undefined ? size - 1 : Math.min(Math.trunc(range.end), size - 1);
  if (end < requested) throw new RangeNotSatisfiableError(size);
  return { start: requested, end, total: size };
}

/**
 * Parse a single-range HTTP `Range` header. Multi-range is not supported.
 *
 * `undefined` means "ignore the header and send the whole object" (RFC 9110 §14.2): an unknown
 * unit, a multi-range set, or a malformed value. The range unit is case-insensitive and optional
 * whitespace around `=` and `-` is tolerated, because podcast clients are not uniform about it.
 * Digits beyond `Number.MAX_SAFE_INTEGER` cannot be an offset into any real object, so they are
 * clamped to it — which then resolves as unsatisfiable (416) for a start, or "to the end" for an
 * end, instead of silently becoming an imprecise float.
 */
export function parseRangeHeader(header: string | null): ByteRange | undefined {
  if (!header) return undefined;
  const match = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)$/i.exec(header.trim());
  if (!match) return undefined;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return undefined;
  const toOffset = (digits: string) => Math.min(Number(digits), Number.MAX_SAFE_INTEGER);
  if (rawStart === "") {
    // Suffix form: `bytes=-500` means the last 500 bytes. Resolved by the store,
    // which is the only thing that knows the size, so signal it with a negative
    // start the store normalizes.
    return { start: -toOffset(rawEnd!) };
  }
  return rawEnd === ""
    ? { start: toOffset(rawStart!) }
    : { start: toOffset(rawStart!), end: toOffset(rawEnd!) };
}

export { detachUint8Array } from "./detach.ts";

export async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    size += chunk.byteLength;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}
