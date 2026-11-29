/**
 * audio-feed-3xq — the player's client as a real module instead of a string inside a template
 * literal.
 *
 * `// @ts-check` plus `/// <reference lib="dom" />` is what makes this file visible to the gate:
 * `deno check` reads a .js file carrying @ts-check, and it reaches this one because listen.ts
 * imports it as text. Before this move ~670 lines of browser code were checked by nothing — which is
 * how audio-feed-7s2 shipped a CSS block into an @media query that only misbehaved for users WITHOUT
 * reduced motion, caught by a human driving Chrome.
 *
 * Served verbatim at /assets/<hash>.listen.js, so: plain ESM, no TypeScript syntax, no build step.
 * Types come from JSDoc and inference.
 */
// deno-lint-ignore-file no-window no-window-prefix
// Deno's window rules exist because Deno removed the `window` global. This file is never executed by
// Deno: it is served verbatim to a browser at /assets/<hash>.listen.js, where `window` is the correct
// global and `beforeinstallprompt` is a window event. Rewriting browser code to satisfy a Deno-only
// rule would trade a clear global for a bare one and tell the next reader nothing.
// @ts-check
/// <reference lib="dom" />

/**
 * @typedef {object} PlayerChapter
 * @property {number} startTime
 * @property {string} title
 */

/**
 * The row shape the server builds in handleListen / renderListenPage. Declared here rather than
 * imported because the browser cannot import the server's types; the server's own ListenEpisode
 * interface is the authority this must match.
 * @typedef {object} PlayerEpisode
 * @property {string} id
 * @property {string} title
 * @property {string} [author]
 * @property {string} [date]
 * @property {string} [source]
 * @property {string} [sourceId]
 * @property {string} [mode]
 * @property {number} [durationSeconds]
 * @property {number} [byteLength]
 * @property {string} [articleUrl]
 * @property {string} [artworkUrl]
 * @property {PlayerChapter[]} [chapters]
 * @property {string} audioUrl
 */

/**
 * @typedef {object} ActivityEntry
 * @property {string} id
 * @property {string} title
 * @property {string} [source]
 * @property {string} [mode]
 * @property {"queued"|"generating"|"failed"} state
 * @property {string} [since]
 * @property {string} [error]
 */

/**
 * @typedef {object} PlayerActivity
 * @property {ActivityEntry[]} [inProgress]
 * @property {ActivityEntry[]} [failed]
 * @property {number} [playable]
 */

/**
 * @typedef {object} PlayerData
 * @property {string} [token]
 * @property {string} [userId]
 * @property {string} [origin]
 * @property {string} [offlineCache]
 * @property {number} [maxOfflineBytes]
 * @property {number} [maxOfflineEpisodes]
 * @property {PlayerEpisode[]} [episodes]
 * @property {Record<string, number>} [sourcePlaybackRates]
 * @property {PlayerActivity} [activity]
 * @property {boolean} [offlineEnabled]
 * @property {boolean} [audioProcessingAvailable]
 */

/**
 * Background Fetch is not in the DOM lib — the code probes for it at runtime, which is the entire
 * lesson of audio-feed-98i. Loosely typed on purpose: these are feature detections, not assumptions.
 * @typedef {{ fetch?: (id: string, requests: unknown, options?: unknown) => Promise<unknown>,
 *   get?: (id: string) => Promise<unknown>, getIds?: () => Promise<string[]> }} BackgroundFetchManager
 * @typedef {object} BeforeInstallPromptEventLike
 * @property {() => void} prompt
 * @property {Promise<{outcome: string}>} userChoice
 */
/**
 * @typedef {ServiceWorkerRegistration & { backgroundFetch?: BackgroundFetchManager }} RegistrationWithBackgroundFetch
 */

/**
 * The slice of a Background Fetch record this file reads. Not in the DOM lib, so it is declared
 * against usage rather than guessed at: `unknown` on the members the code only compares or passes
 * on, and the numeric fields are optional because a record that has not started reports none.
 * @typedef {object} BackgroundFetchRecordLike
 * @property {(id: string) => void} [registerDownloadId]
 * @property {(reason?: string) => void} [acceptServers]
 * @property {(reason?: string) => void} [complete]
 * @property {() => void} [cancel]
 * @property {(type: string, listener: () => void) => void} addEventListener
 * @property {number} [downloadTotal]
 * @property {number} [downloaded]
 * @property {unknown} [result]
 * @property {string} [failureReason]
 */

/**
 * The player's data, injected as JSON rather than as code. `player-data` is data the server
 * writes and the client reads, so neither side has to be a string inside the other — which is the
 * whole point of audio-feed-3xq.
 */
const dataElement = document.getElementById("player-data");
/** @type {PlayerData} */
const DATA = dataElement
  ? JSON.parse(dataElement.textContent || "{}")
  : /** @type {PlayerData} */ ({});

const TOKEN = DATA.token ?? "";
const ORIGIN = DATA.origin ?? "";
const OFFLINE_CACHE = DATA.offlineCache ?? "audio-feed-offline-v1";
const MAX_OFFLINE_BYTES = DATA.maxOfflineBytes ?? 640 * 1024 * 1024;
const MAX_OFFLINE_EPISODES = DATA.maxOfflineEpisodes ?? 20;
const EPISODES = DATA.episodes ?? [];
/** @type {Record<string, number>} */
const SOURCE_PLAYBACK_RATES = DATA.sourcePlaybackRates &&
    typeof DATA.sourcePlaybackRates === "object"
  ? DATA.sourcePlaybackRates
  : {};
const ACTIVITY = DATA.activity ?? { inProgress: [], failed: [], playable: EPISODES.length };
const OFFLINE_ENABLED = DATA.offlineEnabled ?? true;
const AUDIO_PROCESSING_AVAILABLE = DATA.audioProcessingAvailable === true;
const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * @typedef {object} SavedPosition
 * @property {number} position
 * @property {number} updatedAt
 */

// audio-feed-kzi: local-first playback position persistence.
// Scoped per-token so a shared device with multiple subscribers keeps positions isolated.
// audio-feed-b6nr: local storage is namespaced by the SUBSCRIBER, not by the capability. It used to
// be the token, so the credential was readable at rest in every key name — storing it in one entry
// and embedding it in four keys is the same exposure with more places to look. The subscriber's id
// scopes exactly as well and is not a credential. Entries written under the old scheme are moved
// here on first load, which also deletes the leaked key from devices that already have it.
const SCOPE = DATA.userId ?? "";
const LEGACY_SCOPE = TOKEN;

/** @param {string} kind */
function scopedKey(kind) {
  return SCOPE ? `audio-feed-${kind}:${SCOPE}` : `audio-feed-${kind}`;
}

/** @param {string} kind */
function adoptScopedKey(kind) {
  if (!SCOPE || !LEGACY_SCOPE || SCOPE === LEGACY_SCOPE) return;
  try {
    const legacy = `audio-feed-${kind}:${LEGACY_SCOPE}`;
    const raw = localStorage.getItem(legacy);
    if (raw === null) return;
    const current = scopedKey(kind);
    if (localStorage.getItem(current) === null) localStorage.setItem(current, raw);
    localStorage.removeItem(legacy);
  } catch { /* private mode */ }
}

for (const kind of ["positions", "played", "dismissed", "filter"]) adoptScopedKey(kind);

// The capability entry itself is residue on any device that used a version which stored it. Nothing
// reads it any more, so it is deleted rather than left for whoever inspects the browser next. The
// browser proof found this: adopting the four derived keys and removing their old names still left
// `audio-feed-token` behind on an existing device, because a writer that no longer runs cannot
// clean up after itself.
try {
  localStorage.removeItem("audio-feed-token");
} catch { /* private mode */ }

const POSITIONS_KEY = scopedKey("positions");
const RATE_KEY = scopedKey("rate");
const QUEUE_KEY = scopedKey("queue");
const VOICE_BOOST_KEY = scopedKey("voice-boost");
const TRIM_SILENCE_KEY = scopedKey("trim-silence");
const PREFS_UPDATED_KEY = scopedKey("prefs-updated");
const QUEUE_UPDATED_KEY = scopedKey("queue-updated");

/** @param {string} key @returns {boolean} */
function loadBoolPref(key) {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

/** @param {string} key @param {boolean} value */
function saveBoolPref(key, value) {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch { /* private mode */ }
}

/** @param {string} key @returns {number} */
function loadNumberPref(key) {
  try {
    const raw = localStorage.getItem(key);
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** @param {string} key @param {number} value */
function saveNumberPref(key, value) {
  try {
    localStorage.setItem(key, String(Math.trunc(value)));
  } catch { /* private mode */ }
}

/** @returns {number} */
function loadSavedRate() {
  try {
    const raw = localStorage.getItem(RATE_KEY);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n >= 0.5 && n <= 3 ? n : 1;
  } catch {
    return 1;
  }
}

/** @param {number} value */
function saveRate(value) {
  try {
    localStorage.setItem(RATE_KEY, String(value));
  } catch { /* private mode */ }
}

/** @returns {string[]} */
function loadQueue() {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** @param {string[]} ids */
function saveQueue(ids) {
  try {
    if (ids.length === 0) localStorage.removeItem(QUEUE_KEY);
    else localStorage.setItem(QUEUE_KEY, JSON.stringify(ids.slice(0, 200)));
  } catch { /* private mode */ }
}

/** @type {string[]} */
let upNextIds = loadQueue().filter((id) => EPISODES.some((e) => e.id === id));
/** Subscriber's global playback speed (persisted locally and synced via D1). @type {number} */
let globalPlaybackRate = loadSavedRate();
/** Effective baseline playback speed for the currently loaded episode (show default or global). @type {number} */
let basePlaybackRate = globalPlaybackRate;
/** Per-show manual speed overrides chosen during this playback session (never clobbers show config). @type {Map<string, number>} */
const sessionShowRateOverrides = new Map();
/** @type {boolean} */
let voiceBoostEnabled = loadBoolPref(VOICE_BOOST_KEY);
/** @type {boolean} */
let trimSilenceEnabled = loadBoolPref(TRIM_SILENCE_KEY);
/** @type {Record<string, number>} */
const clearedPositions = {};
/** @type {"all"|"unplayed"|"inprogress"|"downloaded"} */
let listenFilterState = "all";
/** @type {number | "episode" | null} */
let sleepTimerTarget = null;
/** @type {ReturnType<typeof setInterval> | null} */
let sleepInterval = null;
/** @type {Map<string, { title?: string; author?: string; source?: string; url?: string; mode?: string; paragraphs?: string[] }>} */
const articleCache = new Map();
/**
 * @typedef {object} TranscriptCue
 * @property {number} start
 * @property {number} end
 * @property {string} text
 * @property {string} [speaker]
 */
/** @type {Map<string, TranscriptCue[] | null>} */
const transcriptCache = new Map();
/** @type {TranscriptCue[]} */
let activeCues = [];
/** @type {number} */
let activeCueIndex = -1;
/** @type {boolean} */
let readAlongAutoFollow = true;
/** @type {boolean} */
let readAlongProgrammaticScroll = false;
/** @type {ReturnType<typeof setTimeout> | null} */
let readAlongScrollGuardTimer = null;
const supportsScrollEnd = typeof window !== "undefined" && "onscrollend" in window;

function clearReadAlongScrollGuard() {
  readAlongProgrammaticScroll = false;
  if (readAlongScrollGuardTimer !== null) {
    clearTimeout(readAlongScrollGuardTimer);
    readAlongScrollGuardTimer = null;
  }
}
/** @type {string} */
let activeNpTab = "chapters";

// audio-feed-n07: PWA App Badging API for unread / ready episodes.
// Per Modern Web Guidance:
// - Feature-detects navigator.setAppBadge and navigator.clearAppBadge
// - Displays the count of unread / ready episodes on the app icon
// - Clears the badge (navigator.clearAppBadge) when count is 0
// - Suppresses errors on unsupported or denied permission contexts
// TODO(baseline/badging): keep setAppBadge/clearAppBadge; silently ignored on unsupported browsers.
const PLAYED_KEY = scopedKey("played");

/** @returns {Set<string>} */
function loadPlayed() {
  try {
    const raw = localStorage.getItem(PLAYED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed) : new Set();
  } catch {
    return new Set();
  }
}

/** @param {Set<string>} playedSet */
function savePlayed(playedSet) {
  try {
    localStorage.setItem(PLAYED_KEY, JSON.stringify([...playedSet].slice(-500)));
  } catch {
    // Private mode / storage quota exception handled safely.
  }
}

function getUnreadCount() {
  const played = loadPlayed();
  return EPISODES.filter((ep) => !played.has(ep.id)).length;
}

/**
 * Updates the PWA app icon badge with unread episode count (audio-feed-n07).
 * @param {number} [count]
 */
async function updateAppBadge(count) {
  if (typeof navigator === "undefined") return;
  const num = typeof count === "number" ? count : getUnreadCount();
  try {
    if (num > 0) {
      if (typeof navigator.setAppBadge === "function") {
        await navigator.setAppBadge(num);
      }
    } else {
      if (typeof navigator.clearAppBadge === "function") {
        await navigator.clearAppBadge();
      } else if (typeof navigator.setAppBadge === "function") {
        await navigator.setAppBadge(0);
      }
    }
  } catch {
    // Unsupported context, notification permission denied, or iframe restriction: ignore safely.
  }
}

/** @returns {Record<string, SavedPosition>} */
function loadPositions() {
  try {
    const raw = localStorage.getItem(POSITIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * @param {string} episodeId
 * @param {number} seconds
 */
function savePosition(episodeId, seconds) {
  if (!episodeId) return;
  const now = Date.now();
  try {
    const positions = loadPositions();
    // Seeking to near-zero clears the resume position so it doesn't haunt the item.
    if (seconds <= 2) {
      delete positions[episodeId];
      clearedPositions[episodeId] = now;
    } else {
      positions[episodeId] = { position: Math.round(seconds), updatedAt: now };
      delete clearedPositions[episodeId];
      // Bounded storage: keep newest 200 positions per subscriber.
      const keys = Object.keys(positions);
      if (keys.length > 200) {
        keys
          .sort((a, b) => (positions[a]?.updatedAt ?? 0) - (positions[b]?.updatedAt ?? 0))
          .slice(0, keys.length - 200)
          .forEach((k) => delete positions[k]);
      }
    }
    localStorage.setItem(POSITIONS_KEY, JSON.stringify(positions));
  } catch {
    // Private mode / storage quota exception handled safely without breaking player.
  }
}

/** @param {string} episodeId */
function clearPosition(episodeId) {
  if (!episodeId) return;
  clearedPositions[episodeId] = Date.now();
  try {
    const positions = loadPositions();
    if (positions[episodeId]) {
      delete positions[episodeId];
      localStorage.setItem(POSITIONS_KEY, JSON.stringify(positions));
    }
  } catch {
    // Private mode
  }
}

/**
 * @param {string} episodeId
 * @returns {number}
 */
function getPosition(episodeId) {
  if (!episodeId) return 0;
  try {
    const positions = loadPositions();
    const entry = positions[episodeId];
    return entry && typeof entry.position === "number" ? entry.position : 0;
  } catch {
    return 0;
  }
}

/**
 * Every id the player looks up is rendered by renderListenPage in the same deploy that serves this
 * file, so a missing element means page and asset are out of step — a broken build, not a runtime
 * state to recover from. Checked once here rather than optional-chained at all 60 uses, because 60
 * `?.` would turn a loud deploy bug into a player that silently does nothing.
 * @param {string} id
 */
const $ = (id) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`player shell is missing #${id}`);
  return el;
};
// The three elements whose properties the player drives. Without the casts the type is HTMLElement
// and every audio/seek/rate property access is "does not exist"; the casts say what the markup
// already guarantees.
const audio = /** @type {HTMLAudioElement} */ (/** @type {unknown} */ ($("audio")));
const list = $("episodes");
const empty = $("empty");
const playPause = $("playPause");
const playIcon = $("playIcon");
const seek = /** @type {HTMLInputElement} */ (/** @type {unknown} */ ($("seek")));
const rate = /** @type {HTMLSelectElement} */ (/** @type {unknown} */ ($("rate")));
const rateShowBadge = document.getElementById("rateShowBadge");
const backBtn = $("back");
const fwdBtn = $("fwd");
const nowTitle = $("nowTitle");
const nowSub = $("nowSub");
const nowRead = /** @type {HTMLAnchorElement} */ (/** @type {unknown} */ ($("nowRead")));
const nowTime = $("nowTime");
const nowDuration = $("nowDuration");
const nowOffline = $("nowOffline");
const offlineStatus = $("offlineStatus");
const savedCount = $("savedCount");
const playerNotice = $("playerNotice");
const installBtn = /** @type {HTMLButtonElement} */ (/** @type {unknown} */ ($("installBtn")));

// audio-feed-3h1: filtering controls
const filterSection = $("filterSection");
const filterText = /** @type {HTMLInputElement} */ (/** @type {unknown} */ ($("filterText")));
const filterSource = /** @type {HTMLSelectElement} */ (/** @type {unknown} */ ($("filterSource")));
const filterEmpty = $("filterEmpty");
const filterEmptyMessage = $("filterEmptyMessage");
const clearFilterBtn = $("clearFilterBtn");
const episodeCount = $("episodeCount");

const downloaded = new Set();
/** @type {PlayerEpisode|null} */
let current = null;
/** @type {Cache|null} */
let cache = null;

/**
 * Reserve exactly the space the dock occupies, measured rather than assumed.
 *
 * The dock is position:fixed, so the page must reserve its height or the
 * last episode sits underneath it. A CSS constant cannot do that honestly: the
 * dock's height depends on the type scale, the notice line wrapping, and the
 * safe-area inset, and a guessed 8.5rem measured 50px short against a real
 * 186px dock. Deriving it means the reserve cannot drift from the thing it is
 * reserving for.
 *
 * Measured ONCE in every browser, and kept in sync where the observer exists: a
 * browser without ResizeObserver previously never measured at all and lived with
 * the constant, which is the wrong half of the trade for the path that has no
 * other way to get it right (audio-feed-c5n).
 */
const dock = document.querySelector(".dock");
if (dock) {
  const sync = () => {
    const height = dock.getBoundingClientRect().height;
    if (height > 0) document.documentElement.style.setProperty("--dock-h", height + "px");
  };
  if ("ResizeObserver" in window) new ResizeObserver(sync).observe(dock);
  sync();
}

/** Author-controlled sprite reference; no subscriber text ever goes near innerHTML. */
/** @param {string} name @param {string} [cls] */
function icon(name, cls) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", cls || "icon");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", "#i-" + name);
  svg.appendChild(use);
  return svg;
}
/** @param {Element} svg @param {string} name */
function setIcon(svg, name) {
  const use = svg.querySelector("use");
  if (use) use.setAttribute("href", "#i-" + name);
}

/** @param {number} seconds */
const fmt = (seconds) => {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0")
    : m + ":" + String(s).padStart(2, "0");
};

/** Relative for recent items, absolute once "3 weeks ago" stops being useful. */
/** @param {string} [iso] */
const when = (iso) => {
  if (!iso) return "";
  // audio-feed-ap45: use Temporal for date arithmetic when available
  // TODO(baseline/temporal): drop Date fallback when Temporal reaches Baseline
  if (typeof Temporal !== "undefined") {
    try {
      const today = Temporal.Now.plainDateISO();
      const itemDate = Temporal.Instant.from(iso).toZonedDateTimeISO(Temporal.Now.timeZoneId())
        .toPlainDate();
      const diff = today.since(itemDate);
      const days = diff.total({ unit: "days" });
      if (days <= 0) return "Today";
      if (days === 1) return "Yesterday";
      if (days < 7) return days + " days ago";
      return itemDate.toLocaleString(undefined, { day: "numeric", month: "short" });
    } catch {
      // fallback to Date
    }
  }
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const dThen = new Date(then);
  const dNow = new Date(Date.now());
  const startOfToday = new Date(dNow.getFullYear(), dNow.getMonth(), dNow.getDate()).getTime();
  const startOfItem = new Date(dThen.getFullYear(), dThen.getMonth(), dThen.getDate()).getTime();
  const days = Math.round((startOfToday - startOfItem) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return days + " days ago";
  return dThen.toLocaleDateString(undefined, { day: "numeric", month: "short" });
};

/** @param {string} message @param {string} [tone] */
const say = (message, tone) => {
  playerNotice.textContent = message || "";
  if (tone) playerNotice.dataset.tone = tone;
  else delete playerNotice.dataset.tone;
};

// audio-feed-pzwe: CSS Anchor Positioning for tooltips with getBoundingClientRect fallback
// Keep in sync with the shell copy in src/routes/shell.ts (TOOLTIP_CLIENT).
// WCAG 2.1 1.4.13: dismissible (Escape), hoverable, persistent
let tooltipEl = document.getElementById("appTooltip");
if (!tooltipEl && document.body) {
  tooltipEl = document.createElement("div");
  tooltipEl.id = "appTooltip";
  tooltipEl.className = "tooltip";
  tooltipEl.setAttribute("role", "tooltip");
  tooltipEl.setAttribute("aria-hidden", "true");
  document.body.appendChild(tooltipEl);
}
// audio-feed-tyu77: popover="manual" promotes the tooltip to the TOP LAYER, so it stays
// visible over a modal <dialog> (the share dialog's own Copy button tooltip was invisible
// as a body-level fixed div — no z-index crosses the top-layer boundary). listen.ts ships
// the attribute in markup; ensure it here so the created path and any stale container get
// it too.
// TODO(baseline/popover): drop the showPopover/hidePopover feature checks (and this
// attribute shim) when popover reaches Baseline; the pre-popover fixed+z-index paint
// order below the top layer is the fallback until then.
if (tooltipEl && !tooltipEl.hasAttribute("popover")) {
  tooltipEl.setAttribute("popover", "manual");
}

const supportsAnchorPositioning = typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("anchor-name", "--a");
/** @type {HTMLElement | null} */
let currentTooltipTarget = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let tooltipHideTimer = null;

/**
 * Position and display tooltip for an anchor element.
 * Uses CSS Anchor Positioning when supported; falls back to getBoundingClientRect().
 * @param {HTMLElement} target
 * @param {string} text
 */
function showTooltip(target, text) {
  if (tooltipHideTimer) {
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = null;
  }
  if (currentTooltipTarget && currentTooltipTarget !== target) {
    currentTooltipTarget.removeAttribute("data-tooltip-active");
    currentTooltipTarget.removeAttribute("aria-describedby");
  }
  currentTooltipTarget = target;
  target.setAttribute("data-tooltip-active", "");
  target.setAttribute("aria-describedby", "appTooltip");
  if (tooltipEl) {
    tooltipEl.textContent = text;
    tooltipEl.setAttribute("aria-hidden", "false");
    if (
      typeof tooltipEl.showPopover === "function" &&
      !tooltipEl.matches(":popover-open")
    ) {
      tooltipEl.showPopover();
    }
    tooltipEl.classList.add("visible");

    if (!supportsAnchorPositioning) {
      // TODO(baseline/anchor-positioning): remove getBoundingClientRect fallback when anchor-positioning reaches Baseline
      // audio-feed-kuu0: both layout READs happen before either style WRITE, so showing a
      // tooltip on a non-anchor engine does not force a synchronous reflow. Kept in sync
      // with the shell copy in src/assets/tooltip-client.js.
      const rect = target.getBoundingClientRect();
      const tooltipHeight = tooltipEl.offsetHeight || 28;
      const tooltipWidth = tooltipEl.offsetWidth || 120;
      const margin = 8;
      const overflowBottom = (rect.bottom + margin + tooltipHeight) > window.innerHeight;
      const fitsAbove = (rect.top - margin - tooltipHeight) >= 0;
      const overflowRight = (rect.left + tooltipWidth) > window.innerWidth;
      const fitsLeft = (rect.right - tooltipWidth) >= 0;
      if (overflowRight && fitsLeft) {
        tooltipEl.style.left = (rect.right - tooltipWidth) + "px";
      } else {
        tooltipEl.style.left = rect.left + "px";
      }
      if (overflowBottom && fitsAbove) {
        // Flip above anchor to match position-try-fallbacks: flip-block
        tooltipEl.style.top = (rect.top - margin - tooltipHeight) + "px";
      } else {
        tooltipEl.style.top = (rect.bottom + margin) + "px";
      }
    }
  }
}

/**
 * @param {boolean} [immediate=false]
 */
function hideTooltip(immediate = false) {
  const doHide = () => {
    if (currentTooltipTarget) {
      currentTooltipTarget.removeAttribute("data-tooltip-active");
      currentTooltipTarget.removeAttribute("aria-describedby");
      currentTooltipTarget = null;
    }
    if (tooltipEl) {
      tooltipEl.classList.remove("visible");
      tooltipEl.setAttribute("aria-hidden", "true");
      if (
        typeof tooltipEl.hidePopover === "function" &&
        tooltipEl.matches(":popover-open")
      ) {
        tooltipEl.hidePopover();
      }
      if (!supportsAnchorPositioning) {
        tooltipEl.style.left = "";
        tooltipEl.style.top = "";
      }
    }
  };

  if (immediate) {
    if (tooltipHideTimer) {
      clearTimeout(tooltipHideTimer);
      tooltipHideTimer = null;
    }
    doHide();
  } else {
    if (tooltipHideTimer) clearTimeout(tooltipHideTimer);
    tooltipHideTimer = setTimeout(doHide, 80);
  }
}

if (tooltipEl) {
  tooltipEl.addEventListener("pointerenter", () => {
    if (tooltipHideTimer) {
      clearTimeout(tooltipHideTimer);
      tooltipHideTimer = null;
    }
  });
  tooltipEl.addEventListener("pointerleave", () => {
    hideTooltip(false);
  });
}

document.addEventListener("pointerover", (event) => {
  const target = /** @type {HTMLElement | null} */ (event.target)?.closest?.("[data-tooltip]");
  if (target && target instanceof HTMLElement) {
    const text = target.getAttribute("data-tooltip");
    if (text) showTooltip(target, text);
  }
});

document.addEventListener("pointerout", (event) => {
  const target = /** @type {HTMLElement | null} */ (event.target)?.closest?.("[data-tooltip]");
  if (target) hideTooltip(false);
});

document.addEventListener("focusin", (event) => {
  const target = /** @type {HTMLElement | null} */ (event.target)?.closest?.("[data-tooltip]");
  if (target && target instanceof HTMLElement) {
    const text = target.getAttribute("data-tooltip");
    if (text) showTooltip(target, text);
  }
});

document.addEventListener("focusout", (event) => {
  const target = /** @type {HTMLElement | null} */ (event.target)?.closest?.("[data-tooltip]");
  if (target) hideTooltip(true);
});

// Dismissible: Escape key dismisses active tooltip (WCAG 1.4.13)
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && currentTooltipTarget) {
    hideTooltip(true);
  }
});

async function openOfflineCache() {
  if (!OFFLINE_ENABLED || !("caches" in window)) return null;
  if (!cache) cache = await caches.open(OFFLINE_CACHE);
  return cache;
}

/** "Downloaded" is the presence of the enclosure URL in our cache. No side list. */
async function refreshDownloaded() {
  const store = await openOfflineCache();
  if (!store) return;
  const keys = new Set((await store.keys()).map((request) => request.url));
  downloaded.clear();
  for (const episode of EPISODES) if (keys.has(episode.audioUrl)) downloaded.add(episode.id);
}

/** @param {PlayerEpisode} episode */
async function isCached(episode) {
  const store = await openOfflineCache();
  if (!store) return false;
  return Boolean(await store.match(episode.audioUrl));
}

/** @param {Response} res */
function stampResponse(res) {
  const headers = new Headers(res.headers);
  headers.set("x-stored-at", String(Date.now()));
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Bound the offline audio cache so it cannot grow without limit (audio-feed-cby).
 * Enforces MAX_OFFLINE_BYTES as primary budget and MAX_OFFLINE_EPISODES as secondary guard.
 *
 * SIZE DERIVATION:
 * 640 MiB ~ 3.9 h of audio at 48,000 B/s, ~61% of a 1 GB quota, so shell cache +
 * responses + IndexedDB fit with headroom, and even one worst-case 64-segment
 * episode cannot blow the quota.
 * NOTE: a maximum-size episode (64 segments, ~580 MB) is ~91% of the 640 MiB budget,
 * so the bound only has real headroom once an episode size cap exists.
 *
 * SIZE DETERMINATION:
 * Size is obtained from the Content-Length header on the response when present and valid.
 * When Content-Length is absent, we clone the response and buffer it to get the body's
 * byteLength. If size still cannot be determined or is non-positive, that ONE entry is
 * dropped: an entry whose size cannot be known cannot be counted against a byte budget,
 * so it cannot be kept (charging maxBytes here would let a single bad response evict
 * the entire library, over and over).
 *
 * EVICTION & PROTECTION SEMANTICS:
 * Evicts oldest entries first based on x-stored-at header (or Date / insertion order)
 * until totalBytes <= maxBytes and totalEntries <= maxEntries. Stops when only protected
 * entries remain.
 * Never evicts the entry currently being played (audio.src / current.audioUrl)
 * nor any protectedUrl passed (such as the freshly written entry).
 *
 * KNOWN LIMITATION OF TIMESTAMP ORDERING:
 * A future x-stored-at (clock skew or legacy entry) makes an entry sort newest and effectively
 * immortal until 20 fresher writes accumulate.
 *
 * Only touches OFFLINE_CACHE; never touches SHELL_CACHE.
 * @param {Cache} store
 * @param {string | Iterable<string>} [protectedUrls]
 * @param {number} [maxBytes]
 * @param {number} [maxEntries]
 */
async function boundOfflineAudio(
  store,
  protectedUrls,
  maxBytes = MAX_OFFLINE_BYTES,
  maxEntries = MAX_OFFLINE_EPISODES,
) {
  const requests = await store.keys();
  if (requests.length === 0) return;

  const protectedSet = new Set();
  if (protectedUrls) {
    if (typeof protectedUrls === "string") {
      protectedSet.add(protectedUrls);
    } else if (Symbol.iterator in Object(protectedUrls)) {
      for (const u of protectedUrls) if (u) protectedSet.add(u);
    }
  }
  const activePlayingUrl = (audio && audio.src) ? audio.src : (current ? current.audioUrl : null);
  if (activePlayingUrl) {
    protectedSet.add(activePlayingUrl);
  }

  const measured = await Promise.all(
    requests.map(async (req, index) => {
      const res = await store.match(req);
      const url = typeof req === "string" ? req : req.url;

      const rawStored = res?.headers?.get("x-stored-at");
      const storedAt = rawStored ? Number(rawStored) : NaN;
      let timestamp = Number.isFinite(storedAt) ? storedAt : NaN;
      if (!Number.isFinite(timestamp)) {
        const rawDate = res?.headers?.get("date");
        timestamp = rawDate ? Date.parse(rawDate) : NaN;
      }

      let size = NaN;
      // LIMITATION (report-only): Content-Length is used verbatim and never cross-checked
      // against the buffered body, so an understated header understates the total and
      // silently violates the bound.
      const cl = res?.headers?.get("content-length");
      if (cl) {
        const parsed = Number(cl);
        if (Number.isFinite(parsed) && parsed >= 0) {
          size = parsed;
        }
      }
      if (!Number.isFinite(size) && res) {
        try {
          if (typeof res.clone === "function") {
            const buf = await res.clone().arrayBuffer();
            size = buf.byteLength;
          } else if (typeof res.arrayBuffer === "function") {
            const buf = await res.arrayBuffer();
            size = buf.byteLength;
          }
        } catch {
          // unable to buffer clone
        }
      }
      if (!Number.isFinite(size) || size <= 0) {
        // If its size cannot be known, it cannot be counted — drop ONLY this entry and
        // say so. Never charge maxBytes here: one unmeasurable entry would then alone
        // exceed the budget and each following bound would evict the whole library.
        console.warn("boundOfflineAudio: dropped unmeasurable entry (size unknown):", url);
        await store.delete(req);
        return null;
      }

      return {
        req,
        url,
        size,
        time: Number.isFinite(timestamp) ? timestamp : index,
        index,
      };
    }),
  );
  const entries = measured.filter((entry) => entry !== null);

  let totalBytes = entries.reduce((acc, e) => acc + e.size, 0);
  let totalEntries = entries.length;

  if (totalBytes <= maxBytes && totalEntries <= maxEntries) return;

  const evictable = entries.filter((e) => !protectedSet.has(e.url));
  evictable.sort((a, b) => a.time - b.time || a.index - b.index);

  for (const target of evictable) {
    if (totalBytes <= maxBytes && totalEntries <= maxEntries) {
      break;
    }
    await store.delete(target.req);
    totalBytes -= target.size;
    totalEntries -= 1;
  }
}

/** Sync episode download buttons and saved count after cache mutations/evictions. */
async function syncSavedUI() {
  await refreshDownloaded();
  for (const ep of EPISODES) {
    const isSaved = downloaded.has(ep.id);
    const row = list.querySelector(`li[data-episode-id="${ep.id}"]`);
    if (row) {
      const btn = /** @type {HTMLButtonElement | null} */ (row.querySelector(".btn-download"));
      if (btn && btn.dataset.state !== "working") {
        setDownloadState(btn, isSaved ? "saved" : "idle");
        btn.setAttribute(
          "aria-label",
          isSaved ? "Saved offline: " + ep.title : "Save offline: " + ep.title,
        );
      }
    }
  }
  updateCounts();
}

// ---- episode rows -------------------------------------------------------

/** @param {string} text @param {string} [cls] */
const span = (text, cls) => {
  const el = document.createElement("span");
  if (cls) el.className = cls;
  el.textContent = text;
  return el;
};
const dot = () => {
  const el = document.createElement("span");
  el.className = "dot";
  el.setAttribute("aria-hidden", "true");
  return el;
};

/** @param {HTMLButtonElement} button @param {string} state @param {string} [label] */
function setDownloadState(button, state, label) {
  button.dataset.state = state;
  button.replaceChildren();
  if (state === "working") {
    const pct = document.createElement("span");
    pct.className = "pct";
    pct.textContent = label || "";
    button.appendChild(pct);
  } else {
    button.appendChild(icon(state === "saved" ? "saved" : "download"));
  }
  button.disabled = state === "working";
}

/** @param {PlayerEpisode} episode */
function row(episode) {
  const li = document.createElement("li");
  li.className = "episode";
  li.dataset.episodeId = episode.id;

  const play = document.createElement("button");
  play.type = "button";
  play.className = "ep-play";
  play.dataset.action = "play";
  play.setAttribute("aria-label", "Play " + episode.title);
  if (episode.artworkUrl) {
    const img = document.createElement("img");
    img.className = "ep-art";
    img.src = episode.artworkUrl;
    img.alt = "";
    img.width = 48;
    img.height = 48;
    img.loading = "lazy";
    img.decoding = "async";
    play.appendChild(img);
    const overlay = document.createElement("span");
    overlay.className = "ep-play-overlay";
    overlay.appendChild(icon("play"));
    play.appendChild(overlay);
  } else {
    play.appendChild(icon("play"));
  }
  play.addEventListener("click", () => {
    const pos = getPosition(episode.id);
    const dur = episode.durationSeconds || 0;
    const isResume = pos > 5 && (dur === 0 || pos < dur - 5);
    void select(episode, true, isResume ? pos : 0);
  });
  li.appendChild(play);

  const body = document.createElement("div");
  body.className = "ep-body";

  const h3 = document.createElement("h3");
  h3.className = "ep-title";
  h3.textContent = episode.title;
  body.appendChild(h3);

  const meta = document.createElement("div");
  meta.className = "ep-meta";
  const parts = [];
  if (episode.source) parts.push(span(episode.source, "ep-source"));
  if (episode.author) parts.push(span(episode.author));
  const dateText = when(episode.date);
  if (dateText) parts.push(span(dateText));
  if (episode.durationSeconds) parts.push(span(fmt(episode.durationSeconds), "ep-duration"));
  if (episode.chapters && episode.chapters.length > 0) {
    parts.push(span(episode.chapters.length + " chapters", "ep-chapters-pill"));
  }
  if (episode.mode) {
    const mode = document.createElement("span");
    mode.className = "ep-mode";
    mode.dataset.mode = episode.mode;
    mode.appendChild(icon(episode.mode === "deepdive" ? "voice-two" : "voice-one"));
    mode.appendChild(span(episode.mode === "deepdive" ? "Deep dive" : "Direct read"));
    parts.push(mode);
  }
  parts.forEach((part, index) => {
    if (index > 0) meta.appendChild(dot());
    meta.appendChild(part);
  });
  body.appendChild(meta);
  li.appendChild(body);

  const actions = document.createElement("div");
  actions.className = "ep-actions";

  const queueBtn = document.createElement("button");
  queueBtn.type = "button";
  queueBtn.className = "ep-queue";
  queueBtn.dataset.action = "queue";
  const inQueue = upNextIds.includes(episode.id);
  queueBtn.dataset.queued = String(inQueue);
  queueBtn.setAttribute(
    "aria-label",
    (inQueue ? "Remove from Up Next: " : "Add to Up Next: ") + episode.title,
  );
  queueBtn.setAttribute("data-tooltip", inQueue ? "In Up Next" : "Add to Up Next");
  queueBtn.appendChild(icon(inQueue ? "saved" : "queue"));
  queueBtn.addEventListener("click", () => {
    toggleQueueEpisode(episode.id);
    const nowQueued = upNextIds.includes(episode.id);
    queueBtn.dataset.queued = String(nowQueued);
    queueBtn.setAttribute(
      "aria-label",
      (nowQueued ? "Remove from Up Next: " : "Add to Up Next: ") + episode.title,
    );
    queueBtn.setAttribute("data-tooltip", nowQueued ? "In Up Next" : "Add to Up Next");
    setIcon(queueBtn, nowQueued ? "saved" : "queue");
    say(nowQueued ? "Added to Up Next." : "Removed from Up Next.", "ok");
  });
  actions.appendChild(queueBtn);
  const download = document.createElement("button");
  download.type = "button";
  download.className = "ep-download";
  download.dataset.action = "download";
  const saved = downloaded.has(episode.id);
  setDownloadState(download, saved ? "saved" : "idle");
  download.setAttribute(
    "aria-label",
    (saved ? "Saved offline: " : "Download for offline listening: ") + episode.title,
  );
  download.setAttribute("data-tooltip", saved ? "Saved offline" : "Download episode");
  if (!OFFLINE_ENABLED) {
    download.disabled = true;
    download.title = "This browser cannot store audio offline.";
  }
  download.addEventListener("click", () => downloadEpisode(episode, download));
  actions.appendChild(download);

  // Native Web Share API with clipboard fallback (audio-feed-zcw)
  // Per Modern Web Guidance: checks navigator.canShare, provides clipboard fallback with
  // visual feedback, and updates accessible labels for screen readers.
  // TODO(baseline/share): keep navigator.share; clipboard writeText is the fallback for browsers without Web Share support.
  const share = document.createElement("button");
  share.type = "button";
  share.className = "ep-share";
  share.dataset.action = "share";
  share.setAttribute("aria-label", "Share episode: " + episode.title);
  share.setAttribute("data-tooltip", "Share episode");
  share.appendChild(icon("share"));
  share.addEventListener("click", async () => {
    const shareUrl = episode.articleUrl || episode.audioUrl || window.location.href;
    const shareData = {
      title: episode.title,
      text: episode.source
        ? `Listen to "${episode.title}" (${episode.source}) on Audio Feed`
        : `Listen to "${episode.title}" on Audio Feed`,
      url: shareUrl,
    };

    let shared = false;
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      try {
        if (!navigator.canShare || navigator.canShare(shareData)) {
          await navigator.share(shareData);
          shared = true;
        }
      } catch (err) {
        // User dismissed / cancelled native share sheet
        if (err && /** @type {Error} */ (err).name === "AbortError") {
          return;
        }
      }
    }

    if (!shared) {
      const shareDialog =
        /** @type {HTMLDialogElement | null} */ (document.getElementById("shareDialog"));
      const shareMessage = document.getElementById("shareMessage");
      const shareUrlInput =
        /** @type {HTMLInputElement | null} */ (document.getElementById("shareUrlInput"));
      const shareCopyBtn = document.getElementById("shareCopyBtn");

      if (shareDialog && typeof shareDialog.showModal === "function") {
        if (shareMessage) shareMessage.textContent = episode.title;
        if (shareUrlInput) shareUrlInput.value = shareUrl;
        if (shareCopyBtn) {
          shareCopyBtn.textContent = "Copy";
          shareCopyBtn.onclick = async () => {
            try {
              await navigator.clipboard.writeText(shareUrl);
              shareCopyBtn.textContent = "Copied!";
              say("Link copied to clipboard.", "ok");
              setTimeout(() => {
                if (shareCopyBtn) shareCopyBtn.textContent = "Copy";
              }, 2000);
            } catch {
              say("Could not copy link to clipboard.", "error");
            }
          };
        }
        shareDialog.showModal();
        return;
      }

      try {
        await navigator.clipboard.writeText(shareUrl);
        share.dataset.state = "copied";
        share.setAttribute("aria-label", "Link copied for: " + episode.title);
        setIcon(share, "saved");
        say("Link copied to clipboard.", "ok");
        setTimeout(() => {
          delete share.dataset.state;
          share.setAttribute("aria-label", "Share episode: " + episode.title);
          setIcon(share, "share");
        }, 2000);
      } catch {
        say("Could not copy link to clipboard.", "error");
      }
    }
  });
  actions.appendChild(share);

  // Read-along linkback (audio-feed-585): a real anchor, so it can be opened in a new tab,
  // middle-clicked, and read out as a link. The client never trusts the URL further than the
  // server already did — the server only sends http(s) — and rel=noopener is explicit so the
  // article cannot reach back through window.opener.
  if (episode.articleUrl) {
    const read = document.createElement("a");
    read.className = "ep-read";
    read.href = episode.articleUrl;
    read.target = "_blank";
    read.rel = "noopener noreferrer";
    read.setAttribute("aria-label", "Read the article: " + episode.title);
    read.textContent = "Read along";
    actions.appendChild(read);
  }
  li.appendChild(actions);

  updateRowResumeUI(li, episode);

  return li;
}

/**
 * @param {HTMLLIElement} li
 * @param {PlayerEpisode} episode
 */
function updateRowResumeUI(li, episode) {
  const play = /** @type {HTMLButtonElement|null} */ (li.querySelector("button.ep-play"));
  const meta = li.querySelector(".ep-meta");
  const actions = li.querySelector(".ep-actions");
  if (!play || !meta || !actions) return;

  const pos = getPosition(episode.id);
  const dur = episode.durationSeconds || 0;
  const isResume = pos > 5 && (dur === 0 || pos < dur - 5);

  play.dataset.action = isResume ? "resume" : "play";
  play.setAttribute(
    "aria-label",
    isResume ? "Resume " + episode.title + " from " + fmt(pos) : "Play " + episode.title,
  );

  const existingBadge = meta.querySelector(".ep-resume-badge");
  if (isResume) {
    if (existingBadge) {
      existingBadge.textContent = "Resume from " + fmt(pos);
      existingBadge.setAttribute("data-position", String(pos));
    } else {
      const badge = span("Resume from " + fmt(pos), "ep-resume-badge");
      badge.setAttribute("data-position", String(pos));
      meta.appendChild(dot());
      meta.appendChild(badge);
    }
  } else if (existingBadge) {
    const prev = existingBadge.previousElementSibling;
    if (prev && prev.classList.contains("dot")) prev.remove();
    existingBadge.remove();
  }

  const existingRestart = actions.querySelector(".ep-restart");
  if (isResume) {
    if (!existingRestart) {
      const restart = document.createElement("button");
      restart.type = "button";
      restart.className = "ep-restart";
      restart.dataset.action = "restart";
      restart.setAttribute("aria-label", "Play from start: " + episode.title);
      restart.textContent = "Play from start";
      restart.addEventListener("click", () => {
        const played = loadPlayed();
        if (played.has(episode.id)) {
          played.delete(episode.id);
          savePlayed(played);
          void updateAppBadge();
        }
        savePosition(episode.id, 0);
        clearPosition(episode.id);
        updateRowResumeUI(li, episode);
        scheduleStateSync(true);
        void select(episode, true, 0);
      });
      const downloadBtn = actions.querySelector(".ep-download");
      if (downloadBtn) actions.insertBefore(restart, downloadBtn);
      else actions.appendChild(restart);
    }
  } else if (existingRestart) {
    existingRestart.remove();
  }
}

// ── activity panel (audio-feed-7s2) ────────────────────────────────────────
const activitySection = $("activity");
const activityList = $("activityList");
const activityHint = $("activityHint");

// audio-feed-cls: user dismissal for activity failure notifications
const DISMISSED_ACTIVITY_KEY = scopedKey("dismissed");

/** @returns {Set<string>} */
function loadDismissedActivity() {
  try {
    const raw = localStorage.getItem(DISMISSED_ACTIVITY_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed) : new Set();
  } catch {
    return new Set();
  }
}

/** @param {Set<string>} dismissed */
function saveDismissedActivity(dismissed) {
  try {
    localStorage.setItem(DISMISSED_ACTIVITY_KEY, JSON.stringify([...dismissed].slice(-100)));
  } catch {
    // Private mode
  }
}

/** @param {string} id */
function dismissActivity(id) {
  if (!id) return;
  const dismissed = loadDismissedActivity();
  dismissed.add(id);
  saveDismissedActivity(dismissed);
}

/** @param {ActivityEntry} entry @param {boolean} failed */
function activityRow(entry, failed) {
  const li = document.createElement("li");
  li.className = "act";
  li.dataset.state = failed ? "failed" : entry.state;
  li.dataset.episodeId = entry.id;

  const dot = document.createElement("span");
  dot.className = "act-dot";
  dot.setAttribute("aria-hidden", "true");

  const body = document.createElement("div");
  const title = document.createElement("div");
  title.className = "act-title";
  title.textContent = entry.title;
  body.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "act-meta";
  meta.textContent = [entry.source, entry.mode === "deepdive" ? "Deep dive" : "Direct read"]
    .filter(Boolean).join(" · ");
  body.appendChild(meta);

  const state = document.createElement("div");
  state.className = "act-state";
  state.appendChild(dot);
  const stateText = document.createElement("span");
  stateText.textContent = failed
    ? "Failed"
    : entry.state === "generating"
    ? "Generating…"
    : "Queued";
  state.appendChild(stateText);
  body.appendChild(state);

  if (failed) {
    // The reason is our own synthesis error string, and it is still textContent: a failure
    // message that quotes subscriber-controlled input (a feed title, an upstream body
    // fragment) must not be able to become markup.
    if (entry.error) {
      const err = document.createElement("div");
      err.className = "act-error";
      err.textContent = entry.error;
      body.appendChild(err);
    }
    const actActions = document.createElement("div");
    actActions.className = "act-actions";

    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "act-retry";
    retry.textContent = "Try again";
    retry.setAttribute("aria-label", "Try again: " + entry.title);
    retry.addEventListener("click", () => retryEpisode(entry.id, retry));
    actActions.appendChild(retry);

    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "act-dismiss";
    dismiss.textContent = "Dismiss";
    dismiss.setAttribute("aria-label", "Dismiss failure for " + entry.title);
    dismiss.addEventListener("click", () => {
      dismissActivity(entry.id);
      li.remove();
      const remainingFailed = activityList.querySelectorAll(".act[data-state='failed']");
      if (remainingFailed.length <= 1) {
        activityHint.replaceChildren();
      } else {
        const dismissAllBtn = activityHint.querySelector(".act-dismiss-all");
        if (dismissAllBtn) {
          dismissAllBtn.textContent = "Dismiss all (" + remainingFailed.length + ")";
          dismissAllBtn.setAttribute(
            "aria-label",
            "Dismiss all " + remainingFailed.length + " failure notices",
          );
        }
      }
      if (activityList.children.length === 0) {
        activitySection.classList.add("hidden");
      }
    });
    actActions.appendChild(dismiss);

    body.appendChild(actActions);
  }

  li.appendChild(body);
  return li;
}

/** @param {PlayerActivity} payload */
function renderActivity(payload) {
  const inProgress = payload.inProgress ?? [];
  const dismissed = loadDismissedActivity();
  const failed = (payload.failed ?? []).filter((entry) => !dismissed.has(entry.id));

  // audio-feed-j8o: when multiple failures exist, offer a one-click "Dismiss all" button
  activityHint.replaceChildren();
  if (failed.length > 1) {
    const dismissAllBtn = document.createElement("button");
    dismissAllBtn.type = "button";
    dismissAllBtn.className = "act-dismiss-all";
    dismissAllBtn.textContent = "Dismiss all (" + failed.length + ")";
    dismissAllBtn.setAttribute("aria-label", "Dismiss all " + failed.length + " failure notices");
    dismissAllBtn.addEventListener("click", () => {
      for (const entry of failed) {
        dismissActivity(entry.id);
      }
      activityList.querySelectorAll(".act[data-state='failed']").forEach((el) => el.remove());
      activityHint.replaceChildren();
      if (activityList.children.length === 0) {
        activitySection.classList.add("hidden");
      }
    });
    activityHint.appendChild(dismissAllBtn);
  }

  activityList.replaceChildren(
    ...inProgress.map((entry) => activityRow(entry, false)),
    ...failed.map((entry) => activityRow(entry, true)),
  );
  activitySection.classList.toggle("hidden", inProgress.length + failed.length === 0);
  // Announce only when the set changes, so a 15s poll is not a 15s metronome.
  const summary = failed.length
    ? inProgress.length + " in progress, " + failed.length + " needs attention"
    : inProgress.length
    ? inProgress.length + " in progress"
    : "";
  activitySection.setAttribute("aria-label", summary || "Activity");
}

/** @param {string} id @param {HTMLButtonElement} button */
async function retryEpisode(id, button) {
  button.disabled = true;
  try {
    const res = await fetch(
      ORIGIN + "/listen/" + encodeURIComponent(TOKEN) + "/episodes/" + encodeURIComponent(id) +
        "/retry",
      { method: "POST" },
    );
    if (!res.ok) {
      button.disabled = false;
      if (res.status === 404) {
        button.textContent = "Gone";
        return;
      }
      if (res.status === 429) {
        // `reason: "retry_ceiling"` is permanent (the episode's lifetime retries are spent);
        // any other 429 is the rate window, so the button stays usable for a later try.
        const body = await res.json().catch(() => ({}));
        button.textContent = body?.reason === "retry_ceiling"
          ? "Retry limit reached"
          : "Slow down — try again soon";
        return;
      }
      button.textContent = "Could not retry";
      return;
    }
    button.textContent = "Queued";
    const dismissed = loadDismissedActivity();
    if (dismissed.has(id)) {
      dismissed.delete(id);
      saveDismissedActivity(dismissed);
    }
    await refreshActivity();
  } catch {
    button.disabled = false;
    button.textContent = "Could not retry";
  }
}

async function refreshActivity() {
  try {
    const res = await fetch(ORIGIN + "/listen/" + encodeURIComponent(TOKEN) + "/status", {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return;
    const data = await res.json();
    ACTIVITY.inProgress = data.inProgress ?? [];
    ACTIVITY.failed = data.failed ?? [];
    if (typeof data.playable === "number") {
      ACTIVITY.playable = data.playable;
    }
    render();
    void updateAppBadge();
  } catch { /* offline: the next online poll, or a reload, corrects it */ }
}

// ── filtering (audio-feed-3h1) ──────────────────────────────────────────
const FILTER_KEY = scopedKey("filter");

function loadFilterState() {
  try {
    const raw = localStorage.getItem(FILTER_KEY);
    if (!raw) return { source: "", text: "" };
    const parsed = JSON.parse(raw);
    return {
      source: typeof parsed?.source === "string" ? parsed.source : "",
      text: typeof parsed?.text === "string" ? parsed.text : "",
    };
  } catch {
    return { source: "", text: "" };
  }
}

/**
 * @param {string} source
 * @param {string} text
 */
function saveFilterState(source, text) {
  try {
    if (!source && !text) {
      localStorage.removeItem(FILTER_KEY);
    } else {
      localStorage.setItem(FILTER_KEY, JSON.stringify({ source, text }));
    }
  } catch {
    // Private mode / storage quota exception handled safely
  }
}

function populateSourceFilter() {
  const sources = new Set();
  for (const ep of EPISODES) {
    if (ep.source) sources.add(ep.source);
  }
  for (const act of (ACTIVITY.inProgress ?? [])) {
    if (act.source) sources.add(act.source);
  }
  for (const act of (ACTIVITY.failed ?? [])) {
    if (act.source) sources.add(act.source);
  }
  const sorted = Array.from(sources).sort((a, b) => String(a).localeCompare(String(b)));

  const currentVal = filterSource.value;
  filterSource.replaceChildren();
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = "All sources";
  filterSource.appendChild(allOpt);

  for (const s of sorted) {
    const opt = document.createElement("option");
    opt.value = String(s);
    opt.textContent = String(s);
    filterSource.appendChild(opt);
  }
  if (currentVal && sources.has(currentVal)) {
    filterSource.value = currentVal;
  }
}

function renderContinueListening() {
  const section = document.getElementById("continueSection");
  const rail = document.getElementById("continueRail");
  if (!section || !rail) return;
  const played = loadPlayed();
  const positions = loadPositions();
  /** @type {Array<{ episode: PlayerEpisode; pos: number; updatedAt: number }>} */
  const inProgress = [];
  for (const ep of EPISODES) {
    if (played.has(ep.id)) continue;
    const saved = positions[ep.id];
    if (!saved || saved.position <= 5) continue;
    const dur = ep.durationSeconds || 0;
    if (dur > 0 && saved.position >= dur - 5) continue;
    inProgress.push({ episode: ep, pos: saved.position, updatedAt: saved.updatedAt || 0 });
  }
  inProgress.sort((a, b) => b.updatedAt - a.updatedAt);
  const top = inProgress.slice(0, 6);
  if (top.length === 0) {
    section.classList.add("hidden");
    rail.replaceChildren();
    return;
  }
  section.classList.remove("hidden");
  const cards = top.map(({ episode, pos }) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "continue-card";
    btn.addEventListener("click", () => void select(episode, true, pos));

    const img = document.createElement("img");
    img.className = "continue-art";
    img.src = episode.artworkUrl || "/icon.png";
    img.alt = "";
    img.width = 56;
    img.height = 56;
    img.loading = "lazy";
    btn.appendChild(img);

    const info = document.createElement("span");
    info.className = "continue-info";

    const title = document.createElement("span");
    title.className = "continue-title";
    title.textContent = episode.title;
    info.appendChild(title);

    const dur = episode.durationSeconds || 0;
    const remaining = dur > 0 ? fmt(Math.max(0, dur - pos)) + " left" : fmt(pos) + " played";
    const sub = document.createElement("span");
    sub.className = "continue-sub";
    sub.textContent = (episode.source ? episode.source + " · " : "") + remaining;
    info.appendChild(sub);

    const bar = document.createElement("span");
    bar.className = "continue-bar";
    const fill = document.createElement("span");
    fill.className = "continue-bar-fill";
    const pct = dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 20;
    fill.style.setProperty("--pct", pct + "%");
    bar.appendChild(fill);
    info.appendChild(bar);

    btn.appendChild(info);
    return btn;
  });
  rail.replaceChildren(...cards);
}

function render() {
  populateSourceFilter();
  renderContinueListening();
  const selectedSource = filterSource.value.trim().toLowerCase();
  const searchText = filterText.value.trim().toLowerCase();
  const isFiltered = Boolean(selectedSource || searchText || listenFilterState !== "all");
  const playedSet = loadPlayed();

  /** @param {PlayerEpisode} ep */
  const matchesEpisode = (ep) => {
    if (listenFilterState === "unplayed" && playedSet.has(ep.id)) return false;
    if (listenFilterState === "inprogress") {
      const pos = getPosition(ep.id);
      const dur = ep.durationSeconds || 0;
      if (playedSet.has(ep.id) || pos <= 5 || (dur > 0 && pos >= dur - 5)) return false;
    }
    if (listenFilterState === "downloaded" && !downloaded.has(ep.id)) return false;
    if (selectedSource && (ep.source || "").toLowerCase() !== selectedSource) return false;
    if (searchText) {
      const titleMatch = (ep.title || "").toLowerCase().includes(searchText);
      const sourceMatch = (ep.source || "").toLowerCase().includes(searchText);
      const authorMatch = (ep.author || "").toLowerCase().includes(searchText);
      if (!titleMatch && !sourceMatch && !authorMatch) return false;
    }
    return true;
  };

  /** @param {ActivityEntry} act */
  const matchesActivity = (act) => {
    if (selectedSource && (act.source || "").toLowerCase() !== selectedSource) return false;
    if (searchText) {
      const titleMatch = (act.title || "").toLowerCase().includes(searchText);
      const sourceMatch = (act.source || "").toLowerCase().includes(searchText);
      if (!titleMatch && !sourceMatch) return false;
    }
    return true;
  };

  const filteredEpisodes = EPISODES.filter(matchesEpisode);
  // Consistent filtering across panels (audio-feed-3h1): activity rows are filtered by the
  // same active source and text criteria as episodes. This ensures the entire view represents
  // the user's selected scope rather than showing unrelated publications in the activity banner.
  const filteredActivity = {
    inProgress: (ACTIVITY.inProgress ?? []).filter(matchesActivity),
    failed: (ACTIVITY.failed ?? []).filter(matchesActivity),
    playable: filteredEpisodes.length,
  };

  list.replaceChildren();
  for (const episode of filteredEpisodes) list.appendChild(row(episode));

  renderActivity(filteredActivity);

  // Honest empty states (audio-feed-3h1)
  if (EPISODES.length === 0) {
    empty.classList.remove("hidden");
    filterEmpty.classList.add("hidden");
    filterSection.classList.add("hidden");
  } else {
    empty.classList.add("hidden");
    filterSection.classList.remove("hidden");
    if (
      filteredEpisodes.length === 0 &&
      filteredActivity.inProgress.length === 0 &&
      filteredActivity.failed.length === 0
    ) {
      filterEmpty.classList.remove("hidden");
      const terms = [];
      if (listenFilterState !== "all") terms.push(listenFilterState);
      if (filterSource.value) terms.push(`source "${filterSource.value}"`);
      if (filterText.value.trim()) terms.push(`search "${filterText.value.trim()}"`);
      filterEmptyMessage.textContent = "No episodes match " + terms.join(" and ") + ".";
    } else {
      filterEmpty.classList.add("hidden");
    }
  }

  // Update header count honestly (audio-feed-3h1)
  const total = EPISODES.length;
  if (!isFiltered) {
    episodeCount.textContent = total + " episode" + (total === 1 ? "" : "s");
  } else {
    episodeCount.textContent = filteredEpisodes.length + " of " + total + " episode" +
      (total === 1 ? "" : "s");
  }

  updateCounts();
}

function updateCounts() {
  savedCount.textContent = downloaded.size ? downloaded.size + " saved offline" : "";
  const bits = [];
  if (!navigator.onLine) bits.push("Offline");
  else bits.push("Ready");
  offlineStatus.textContent = bits.join(" ");
}

// ---- selection and transport --------------------------------------------

const nowArt = /** @type {HTMLImageElement | null} */ (document.getElementById("nowArt"));
const nowChapter = document.getElementById("nowChapter");
const chapterTicks = document.getElementById("chapterTicks");
const sleepBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById("sleepBtn"));
const sleepLabel = document.getElementById("sleepLabel");
const expandPlayerBtn = document.getElementById("expandPlayerBtn");
const openQueueBtn = document.getElementById("openQueueBtn");
const queueCountBadge = document.getElementById("queueCountBadge");

// Now Playing expanded sheet elements
const npDialog = /** @type {HTMLDialogElement | null} */ (
  document.getElementById("nowPlayingDialog")
);
const npCloseBtn = document.getElementById("npCloseBtn");
const npSource = document.getElementById("npSource");
const npArt = /** @type {HTMLImageElement | null} */ (document.getElementById("npArt"));
const npTitle = document.getElementById("npTitle");
const npSub = document.getElementById("npSub");
const npChapter = document.getElementById("npChapter");
const npSeek = /** @type {HTMLInputElement | null} */ (document.getElementById("npSeek"));
const npChapterTicks = document.getElementById("npChapterTicks");
const npTime = document.getElementById("npTime");
const npDuration = document.getElementById("npDuration");
const npPrevBtn = document.getElementById("npPrevBtn");
const npBackBtn = document.getElementById("npBackBtn");
const npPlayPauseBtn = document.getElementById("npPlayPauseBtn");
const npPlayIcon = document.getElementById("npPlayIcon");
const npFwdBtn = document.getElementById("npFwdBtn");
const npNextBtn = document.getElementById("npNextBtn");
const npSleepSelect = /** @type {HTMLSelectElement | null} */ (
  document.getElementById("npSleepSelect")
);
const npChaptersList = document.getElementById("npChaptersList");
const npChaptersEmpty = document.getElementById("npChaptersEmpty");
const npQueueList = document.getElementById("npQueueList");
const npQueueEmpty = document.getElementById("npQueueEmpty");
const npQueueCount = document.getElementById("npQueueCount");
const npClearQueueBtn = document.getElementById("npClearQueueBtn");
const npReadBody = document.getElementById("npReadBody");
const npFollowBtn = /** @type {HTMLButtonElement | null} */ (
  document.getElementById("npFollowBtn")
);
const npExternalLink = /** @type {HTMLAnchorElement | null} */ (
  document.getElementById("npExternalLink")
);
const voiceBoostBtn = /** @type {HTMLButtonElement | null} */ (
  document.getElementById("voiceBoostBtn")
);
const trimSilenceBtn = /** @type {HTMLButtonElement | null} */ (
  document.getElementById("trimSilenceBtn")
);
const npAudioFxNote = document.getElementById("npAudioFxNote");

// ---- Cross-device playback state sync (D1) ------------------------------

const SYNC_DEBOUNCE_MS = 10_000;
/** @type {ReturnType<typeof setTimeout> | null} */
let syncTimer = null;
let syncDirty = false;
let syncInFlight = false;
let lastSyncSentAt = 0;

/**
 * Build a compact, bounded playback state snapshot for `POST /listen/:token/state`.
 */
function buildPlaybackStatePayload() {
  const localPositions = loadPositions();
  const durById = new Map(EPISODES.map((e) => [e.id, e.durationSeconds]));
  /** @type {Record<string, { time: number; duration?: number; updatedAt: number }>} */
  const positions = {};
  for (const [epId, entry] of Object.entries(localPositions)) {
    if (!entry || typeof entry.position !== "number") continue;
    const dur = durById.get(epId);
    positions[epId] = typeof dur === "number" && dur > 0
      ? { time: entry.position, duration: dur, updatedAt: entry.updatedAt || Date.now() }
      : { time: entry.position, updatedAt: entry.updatedAt || Date.now() };
  }
  for (const [epId, resetTs] of Object.entries(clearedPositions)) {
    if (!positions[epId] && typeof resetTs === "number" && resetTs > 0) {
      positions[epId] = { time: 0, updatedAt: resetTs };
    }
  }
  const prefsTs = loadNumberPref(PREFS_UPDATED_KEY);
  const queueTs = loadNumberPref(QUEUE_UPDATED_KEY);
  let maxTs = Math.max(prefsTs, queueTs);
  for (const entry of Object.values(positions)) {
    if (entry.updatedAt > maxTs) maxTs = entry.updatedAt;
  }
  /** @type {{
    positions: Record<string, { time: number; duration?: number; updatedAt: number }>;
    played: string[];
    queue?: string[];
    queueUpdatedAt?: number;
    prefsUpdatedAt?: number;
    playbackRate?: number;
    voiceBoost?: boolean;
    trimSilence?: boolean;
    updatedAt: number;
  }} */
  const payload = {
    positions,
    played: [...loadPlayed()].slice(-500),
    updatedAt: maxTs || Date.now(),
  };
  // Only include queue / preferences when locally edited (or non-empty legacy queue),
  // carrying their own LWW timestamps so an unhydrated device or a position-only sync
  // never overwrites another device's newer queue or audio preferences.
  if (queueTs > 0 || upNextIds.length > 0) {
    payload.queue = upNextIds.slice(0, 200);
    payload.queueUpdatedAt = queueTs > 0 ? queueTs : 1;
  }
  if (prefsTs > 0) {
    payload.prefsUpdatedAt = prefsTs;
    payload.playbackRate = globalPlaybackRate;
    payload.voiceBoost = voiceBoostEnabled;
    payload.trimSilence = trimSilenceEnabled;
  }
  return payload;
}

/**
 * Merge remote server playback state into local storage without discarding newer local updates.
 * @param {unknown} remoteRaw
 * @returns {{ changed: boolean; localHasNewer: boolean }}
 */
function applyRemotePlaybackState(remoteRaw) {
  if (!remoteRaw || typeof remoteRaw !== "object") {
    return { changed: false, localHasNewer: false };
  }
  const remote = /** @type {{
    positions?: Record<string, { time?: number; duration?: number; updatedAt?: number }>;
    played?: string[];
    queue?: string[];
    queueUpdatedAt?: number;
    prefsUpdatedAt?: number;
    playbackRate?: number;
    voiceBoost?: boolean;
    trimSilence?: boolean;
    updatedAt?: number;
  }} */ (remoteRaw);

  let changed = false;
  let localHasNewer = false;

  // 1. Positions: newest updatedAt wins per episode.
  const localPositions = loadPositions();
  const remotePositions = remote.positions && typeof remote.positions === "object"
    ? remote.positions
    : {};
  let positionsChanged = false;
  for (const [epId, rPos] of Object.entries(remotePositions)) {
    if (!rPos || typeof rPos.time !== "number" || typeof rPos.updatedAt !== "number") continue;
    const localTs = Math.max(localPositions[epId]?.updatedAt ?? 0, clearedPositions[epId] ?? 0);
    if (rPos.updatedAt > localTs) {
      if (rPos.time <= 2) {
        if (localPositions[epId]) {
          delete localPositions[epId];
          positionsChanged = true;
        }
        clearedPositions[epId] = rPos.updatedAt;
      } else {
        localPositions[epId] = {
          position: Math.round(rPos.time),
          updatedAt: rPos.updatedAt,
        };
        delete clearedPositions[epId];
        positionsChanged = true;
      }
    } else if (localTs > rPos.updatedAt) {
      localHasNewer = true;
    }
  }
  for (const epId of Object.keys(localPositions)) {
    if (!Object.prototype.hasOwnProperty.call(remotePositions, epId)) {
      localHasNewer = true;
    }
  }
  if (positionsChanged) {
    const keys = Object.keys(localPositions);
    if (keys.length > 200) {
      keys
        .sort((a, b) => (localPositions[a]?.updatedAt ?? 0) - (localPositions[b]?.updatedAt ?? 0))
        .slice(0, keys.length - 200)
        .forEach((k) => delete localPositions[k]);
    }
    try {
      localStorage.setItem(POSITIONS_KEY, JSON.stringify(localPositions));
    } catch { /* private mode */ }
    changed = true;
  }

  // 2. Played: set union.
  const localPlayed = loadPlayed();
  const remotePlayed = Array.isArray(remote.played) ? remote.played : [];
  let playedChanged = false;
  for (const id of remotePlayed) {
    if (typeof id === "string" && !localPlayed.has(id)) {
      localPlayed.add(id);
      playedChanged = true;
    }
  }
  if (playedChanged) {
    savePlayed(localPlayed);
    changed = true;
  }
  const remotePlayedSet = new Set(remotePlayed);
  for (const id of localPlayed) {
    if (!remotePlayedSet.has(id)) {
      localHasNewer = true;
      break;
    }
  }

  // 3. Queue: LWW by queueUpdatedAt (fallback to updatedAt when remote has a queue).
  const localQueueTs = loadNumberPref(QUEUE_UPDATED_KEY);
  const hasRemoteQueue = Array.isArray(remote.queue) &&
    (typeof remote.queueUpdatedAt === "number" || remote.queue.length > 0);
  const remoteQueueTs = typeof remote.queueUpdatedAt === "number"
    ? remote.queueUpdatedAt
    : (hasRemoteQueue && typeof remote.updatedAt === "number" ? remote.updatedAt : 0);
  if (hasRemoteQueue && remoteQueueTs > localQueueTs) {
    upNextIds = (remote.queue ?? []).filter(
      (id) => typeof id === "string" && EPISODES.some((e) => e.id === id),
    );
    saveQueue(upNextIds);
    saveNumberPref(QUEUE_UPDATED_KEY, remoteQueueTs);
    changed = true;
  } else if (localQueueTs > remoteQueueTs || (!hasRemoteQueue && upNextIds.length > 0)) {
    localHasNewer = true;
  }

  // 4. Scalar preferences: LWW by prefsUpdatedAt (falling back to updatedAt).
  const localPrefsTs = loadNumberPref(PREFS_UPDATED_KEY);
  const hasRemotePrefs = typeof remote.playbackRate === "number" ||
    typeof remote.voiceBoost === "boolean" ||
    typeof remote.trimSilence === "boolean";
  const remotePrefsTs = typeof remote.prefsUpdatedAt === "number"
    ? remote.prefsUpdatedAt
    : (hasRemotePrefs && typeof remote.updatedAt === "number" ? remote.updatedAt : 0);
  if (hasRemotePrefs && remotePrefsTs > localPrefsTs) {
    if (
      typeof remote.playbackRate === "number" &&
      Number.isFinite(remote.playbackRate) &&
      remote.playbackRate >= 0.5 &&
      remote.playbackRate <= 3
    ) {
      globalPlaybackRate = Math.round(remote.playbackRate * 100) / 100;
      saveRate(globalPlaybackRate);
      applyPlaybackRateForCurrentEpisode();
      changed = true;
    }
    if (typeof remote.voiceBoost === "boolean") {
      voiceBoostEnabled = remote.voiceBoost;
      saveBoolPref(VOICE_BOOST_KEY, voiceBoostEnabled);
      changed = true;
    }
    if (typeof remote.trimSilence === "boolean") {
      trimSilenceEnabled = remote.trimSilence;
      saveBoolPref(TRIM_SILENCE_KEY, trimSilenceEnabled);
      changed = true;
    }
    saveNumberPref(PREFS_UPDATED_KEY, remotePrefsTs);
  } else if (localPrefsTs > remotePrefsTs) {
    localHasNewer = true;
  }

  if (changed) {
    updateAudioFxUI();
    if (webAudioAttached) applyAudioFxSettings();
    renderQueueUI();
    render();
    void updateAppBadge();
    if (current && audio.paused) {
      const syncedPos = getPosition(current.id);
      const dur = current.durationSeconds || 0;
      const isResume = syncedPos > 5 && (dur === 0 || syncedPos < dur - 5);
      if (isResume && Math.abs((audio.currentTime || 0) - syncedPos) > 3) {
        if (audio.readyState >= 1) {
          audio.currentTime = syncedPos;
          setProgress();
          updateActiveChapter(syncedPos);
          updateActiveCue(syncedPos);
        }
      }
    }
  }

  return { changed, localHasNewer };
}

async function hydratePlaybackState() {
  if (!TOKEN) return;
  try {
    const res = await fetch(
      ORIGIN + "/listen/" + encodeURIComponent(TOKEN) + "/state",
      { headers: { accept: "application/json" } },
    );
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.state) {
      const { localHasNewer } = applyRemotePlaybackState(data.state);
      if (localHasNewer) scheduleStateSync(false);
    }
  } catch { /* offline: local storage remains authoritative until online */ }
}

async function pushPlaybackState() {
  if (!TOKEN || syncInFlight) return;
  syncInFlight = true;
  syncDirty = false;
  lastSyncSentAt = Date.now();
  const payload = JSON.stringify(buildPlaybackStatePayload());
  try {
    const res = await fetch(
      ORIGIN + "/listen/" + encodeURIComponent(TOKEN) + "/state",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: payload,
      },
    );
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && data.state) applyRemotePlaybackState(data.state);
    } else if (res.status >= 500 || res.status === 429) {
      syncDirty = true;
    }
  } catch {
    syncDirty = true;
  } finally {
    syncInFlight = false;
    if (syncDirty && syncTimer === null) {
      scheduleStateSync(false);
    }
  }
}

/** @param {boolean} [immediate=false] */
function scheduleStateSync(immediate = false) {
  syncDirty = true;
  if (!TOKEN) return;
  if (immediate) {
    if (syncTimer !== null) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    void pushPlaybackState();
    return;
  }
  if (syncTimer !== null) return;
  const elapsed = Date.now() - lastSyncSentAt;
  const delay = Math.max(1000, SYNC_DEBOUNCE_MS - elapsed);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    if (syncDirty) void pushPlaybackState();
  }, delay);
}

/** Flush latest playback state on pagehide / visibilitychange hidden via sendBeacon. */
function flushStateBeacon() {
  saveCurrentPlaybackPosition();
  if (!TOKEN) return;
  if (!syncDirty && (!current || audio.paused)) return;
  if (syncTimer !== null) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  const payload = JSON.stringify(buildPlaybackStatePayload());
  let queued = false;
  if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    try {
      // Plain string sends text/plain;charset=UTF-8 — avoids CORS preflight on pagehide.
      queued = navigator.sendBeacon(
        ORIGIN + "/listen/" + encodeURIComponent(TOKEN) + "/state",
        payload,
      );
    } catch {
      queued = false;
    }
  }
  if (!queued) {
    void fetch(
      ORIGIN + "/listen/" + encodeURIComponent(TOKEN) + "/state",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
        keepalive: true,
      },
    ).catch(() => {});
  }
  syncDirty = false;
  lastSyncSentAt = Date.now();
}

// ---- Web Audio Voice Boost + Trim Silence (CORS-safe, lazy) -------------

const SILENCE_RMS_THRESHOLD = 0.015;
const SILENCE_MIN_GAP_MS = 250;
const SILENCE_SPEED_BOOST = 0.35;

/** @type {AudioContext | null} */
let audioCtx = null;
/** @type {MediaElementAudioSourceNode | null} */
let mediaSourceNode = null;
/** @type {BiquadFilterNode | null} */
let highpassNode = null;
/** @type {BiquadFilterNode | null} */
let presenceNode = null;
/** @type {DynamicsCompressorNode | null} */
let compressorNode = null;
/** @type {GainNode | null} */
let makeupGainNode = null;
/** @type {AnalyserNode | null} */
let analyserNode = null;
/** @type {Float32Array<ArrayBuffer> | null} */
let analyserFloatBuf = null;
/** @type {Uint8Array<ArrayBuffer> | null} */
let analyserByteBuf = null;
let webAudioAttached = false;
let webAudioFailed = false;
let trimSilenceBoosting = false;
/** @type {number | null} */
let silenceStartedAt = null;
/** @type {ReturnType<typeof setInterval> | null} */
let trimSilenceInterval = null;

/** @param {string | undefined} url */
function isSameOriginAudioUrl(url) {
  if (!url) return false;
  if (url.startsWith("blob:")) return true;
  try {
    return new URL(url, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

/** @returns {boolean} */
function supportsWebAudioApi() {
  if (typeof window === "undefined") return false;
  const win = /** @type {{ AudioContext?: unknown; webkitAudioContext?: unknown }} */ (
    /** @type {unknown} */ (window)
  );
  return typeof win.AudioContext === "function" || typeof win.webkitAudioContext === "function";
}

/**
 * Web Audio MUST ONLY attach when audio is guaranteed same-origin / CORS-safe:
 * attaching `createMediaElementSource` to a cross-origin `<audio>` without CORS
 * headers silences output per the Web Audio specification.
 * @param {PlayerEpisode | null} [ep]
 */
function canAttachWebAudio(ep = current) {
  if (!AUDIO_PROCESSING_AVAILABLE) return false;
  if (!supportsWebAudioApi()) return false;
  if (webAudioFailed) return false;
  if (ep && !isSameOriginAudioUrl(ep.audioUrl)) return false;
  return true;
}

/** @param {string} [overrideNote] */
function updateAudioFxUI(overrideNote) {
  const available = canAttachWebAudio(current);
  if (voiceBoostBtn) {
    voiceBoostBtn.disabled = !available;
    voiceBoostBtn.setAttribute("aria-pressed", available && voiceBoostEnabled ? "true" : "false");
  }
  if (trimSilenceBtn) {
    trimSilenceBtn.disabled = !available;
    trimSilenceBtn.setAttribute("aria-pressed", available && trimSilenceEnabled ? "true" : "false");
  }
  if (npAudioFxNote) {
    let note = overrideNote || "";
    if (!note && !available) {
      note = !AUDIO_PROCESSING_AVAILABLE
        ? "Audio enhancements require same-origin audio streaming."
        : !supportsWebAudioApi()
        ? "Audio enhancements are not supported in this browser."
        : "Audio enhancements are unavailable for this stream.";
    }
    npAudioFxNote.textContent = note;
    npAudioFxNote.classList.toggle("hidden", !note);
  }
}

function restoreBasePlaybackRate() {
  silenceStartedAt = null;
  if (trimSilenceBoosting) {
    trimSilenceBoosting = false;
  }
  if (Math.abs(audio.playbackRate - basePlaybackRate) > 0.001) {
    audio.playbackRate = basePlaybackRate;
  }
}

// ── Per-show default playback speed helpers (Issue #53) ───────────────────

/**
 * Format a playback speed cleanly for UI display (e.g. 1.4 -> "1.4", 1 -> "1").
 * @param {number} value
 * @returns {string}
 */
function formatPlaybackRate(value) {
  return String(Math.round(value * 100) / 100);
}

/**
 * Resolve the effective playback speed for an episode without mutating global synced speed.
 * Precedence:
 *   1. Manual session override for this show (`sessionOverrides.get(sourceId)`).
 *   2. Per-show default (`sourceRates[sourceId]`) within [0.5, 3.0].
 *   3. Subscriber's global speed (`globalRate`).
 *
 * @param {string | undefined} sourceId
 * @param {Record<string, number>} sourceRates
 * @param {Map<string, number>} sessionOverrides
 * @param {number} globalRate
 * @returns {{ rate: number; isShowDefault: boolean }}
 */
function resolveEpisodePlaybackRate(sourceId, sourceRates, sessionOverrides, globalRate) {
  if (sourceId && sessionOverrides.has(sourceId)) {
    const overridden = sessionOverrides.get(sourceId);
    if (
      typeof overridden === "number" &&
      Number.isFinite(overridden) &&
      overridden >= 0.5 &&
      overridden <= 3
    ) {
      return { rate: Math.round(overridden * 100) / 100, isShowDefault: false };
    }
  }
  if (sourceId && Object.prototype.hasOwnProperty.call(sourceRates, sourceId)) {
    const showRate = sourceRates[sourceId];
    if (
      typeof showRate === "number" &&
      Number.isFinite(showRate) &&
      showRate >= 0.5 &&
      showRate <= 3
    ) {
      return { rate: Math.round(showRate * 100) / 100, isShowDefault: true };
    }
  }
  return { rate: globalRate, isShowDefault: false };
}

/** @param {number} value */
function ensureRateOption(value) {
  const formatted = formatPlaybackRate(value);
  const existing = [...rate.options].find((o) => Math.abs(Number(o.value) - value) < 0.001);
  if (existing) {
    rate.value = existing.value;
    return;
  }
  const opt = document.createElement("option");
  opt.value = formatted;
  opt.textContent = formatted + "×";
  opt.dataset.customRate = "1";
  const nextOpt = [...rate.options].find((o) => Number(o.value) > value);
  if (nextOpt) rate.insertBefore(opt, nextOpt);
  else rate.appendChild(opt);
  rate.value = opt.value;
}

/** @param {number} targetRate @param {boolean} isShowDefault */
function applyEffectivePlaybackRate(targetRate, isShowDefault) {
  basePlaybackRate = targetRate;
  ensureRateOption(targetRate);
  if (isShowDefault) {
    const label = formatPlaybackRate(targetRate) + "× (show)";
    rate.dataset.sourceDefault = "true";
    rate.setAttribute("aria-label", "Playback speed: " + label);
    if (rateShowBadge) {
      rateShowBadge.textContent = label;
      rateShowBadge.classList.remove("hidden");
    }
  } else {
    delete rate.dataset.sourceDefault;
    rate.setAttribute("aria-label", "Playback speed");
    if (rateShowBadge) {
      rateShowBadge.textContent = "";
      rateShowBadge.classList.add("hidden");
    }
  }
  if (!trimSilenceBoosting) {
    audio.playbackRate = basePlaybackRate;
  }
}

function applyPlaybackRateForCurrentEpisode() {
  const resolved = resolveEpisodePlaybackRate(
    current?.sourceId,
    SOURCE_PLAYBACK_RATES,
    sessionShowRateOverrides,
    globalPlaybackRate,
  );
  applyEffectivePlaybackRate(resolved.rate, resolved.isShowDefault);
}

function stopTrimSilenceLoop() {
  if (trimSilenceInterval !== null) {
    clearInterval(trimSilenceInterval);
    trimSilenceInterval = null;
  }
  restoreBasePlaybackRate();
}

function measureAudioRms() {
  if (!analyserNode) return 1;
  if (typeof analyserNode.getFloatTimeDomainData === "function" && analyserFloatBuf) {
    analyserNode.getFloatTimeDomainData(analyserFloatBuf);
    let sum = 0;
    for (let i = 0; i < analyserFloatBuf.length; i++) {
      const s = analyserFloatBuf[i] ?? 0;
      sum += s * s;
    }
    return Math.sqrt(sum / analyserFloatBuf.length);
  }
  if (typeof analyserNode.getByteTimeDomainData === "function" && analyserByteBuf) {
    analyserNode.getByteTimeDomainData(analyserByteBuf);
    let sum = 0;
    for (let i = 0; i < analyserByteBuf.length; i++) {
      const s = ((analyserByteBuf[i] ?? 128) - 128) / 128;
      sum += s * s;
    }
    return Math.sqrt(sum / analyserByteBuf.length);
  }
  return 1;
}

function startTrimSilenceLoop() {
  if (!trimSilenceEnabled || !analyserNode || audio.paused || audio.ended) {
    stopTrimSilenceLoop();
    return;
  }
  if (trimSilenceInterval !== null) return;
  trimSilenceInterval = setInterval(() => {
    if (!trimSilenceEnabled || !analyserNode || audio.paused || audio.ended) {
      stopTrimSilenceLoop();
      return;
    }
    const rms = measureAudioRms();
    const now = performance.now();
    if (rms < SILENCE_RMS_THRESHOLD) {
      if (silenceStartedAt === null) {
        silenceStartedAt = now;
      } else if (now - silenceStartedAt >= SILENCE_MIN_GAP_MS) {
        const target = Math.min(3.0, Math.round((basePlaybackRate + SILENCE_SPEED_BOOST) * 100) / 100);
        const stepped = Math.min(target, Math.round((audio.playbackRate + 0.12) * 100) / 100);
        if (stepped > audio.playbackRate) {
          audio.playbackRate = stepped;
          trimSilenceBoosting = true;
        }
      }
    } else {
      restoreBasePlaybackRate();
    }
  }, 50);
}

function applyAudioFxSettings() {
  if (!webAudioAttached || !audioCtx || !highpassNode || !presenceNode || !compressorNode || !makeupGainNode) {
    if (!trimSilenceEnabled) stopTrimSilenceLoop();
    return;
  }
  const t = audioCtx.currentTime;
  const tau = 0.025;
  if (voiceBoostEnabled) {
    highpassNode.frequency.setTargetAtTime(85, t, tau);
    presenceNode.gain.setTargetAtTime(4.5, t, tau);
    compressorNode.threshold.setTargetAtTime(-24, t, tau);
    compressorNode.knee.setTargetAtTime(18, t, tau);
    compressorNode.ratio.setTargetAtTime(4, t, tau);
    makeupGainNode.gain.setTargetAtTime(1.35, t, tau);
  } else {
    highpassNode.frequency.setTargetAtTime(10, t, tau);
    presenceNode.gain.setTargetAtTime(0, t, tau);
    compressorNode.threshold.setTargetAtTime(0, t, tau);
    compressorNode.knee.setTargetAtTime(0, t, tau);
    compressorNode.ratio.setTargetAtTime(1, t, tau);
    makeupGainNode.gain.setTargetAtTime(1.0, t, tau);
  }
  if (trimSilenceEnabled && !audio.paused && !audio.ended) {
    startTrimSilenceLoop();
  } else {
    stopTrimSilenceLoop();
  }
}

function ensureWebAudioGraph() {
  if (webAudioAttached) return true;
  if (!canAttachWebAudio(current)) return false;
  try {
    const win = /** @type {{ AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }} */ (
      /** @type {unknown} */ (window)
    );
    const AudioCtx = win.AudioContext || win.webkitAudioContext;
    if (!AudioCtx) return false;
    audioCtx = new AudioCtx();
    mediaSourceNode = audioCtx.createMediaElementSource(audio);

    highpassNode = audioCtx.createBiquadFilter();
    highpassNode.type = "highpass";
    highpassNode.frequency.value = 10;

    presenceNode = audioCtx.createBiquadFilter();
    presenceNode.type = "peaking";
    presenceNode.frequency.value = 2800;
    presenceNode.Q.value = 1.0;
    presenceNode.gain.value = 0;

    compressorNode = audioCtx.createDynamicsCompressor();
    compressorNode.threshold.value = 0;
    compressorNode.knee.value = 0;
    compressorNode.ratio.value = 1;
    compressorNode.attack.value = 0.005;
    compressorNode.release.value = 0.15;

    makeupGainNode = audioCtx.createGain();
    makeupGainNode.gain.value = 1.0;

    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 1024;
    analyserFloatBuf = new Float32Array(analyserNode.fftSize);
    analyserByteBuf = new Uint8Array(analyserNode.fftSize);

    mediaSourceNode.connect(highpassNode);
    highpassNode.connect(presenceNode);
    presenceNode.connect(compressorNode);
    compressorNode.connect(makeupGainNode);
    makeupGainNode.connect(audioCtx.destination);
    mediaSourceNode.connect(analyserNode);

    webAudioAttached = true;
    applyAudioFxSettings();
    return true;
  } catch {
    webAudioFailed = true;
    voiceBoostEnabled = false;
    trimSilenceEnabled = false;
    updateAudioFxUI("Audio enhancements could not be initialized in this browser.");
    return false;
  }
}

function syncWebAudioForPlayback() {
  if (!voiceBoostEnabled && !trimSilenceEnabled) {
    if (webAudioAttached && audioCtx && audioCtx.state === "suspended") {
      void audioCtx.resume().catch(() => {});
    }
    stopTrimSilenceLoop();
    return;
  }
  if (!canAttachWebAudio(current)) {
    updateAudioFxUI();
    return;
  }
  if (ensureWebAudioGraph() && audioCtx) {
    if (audioCtx.state === "suspended") {
      void audioCtx.resume().catch(() => {});
    }
    applyAudioFxSettings();
  }
}

/** @param {string} id */
function toggleQueueEpisode(id) {
  const idx = upNextIds.indexOf(id);
  if (idx >= 0) upNextIds.splice(idx, 1);
  else upNextIds.push(id);
  saveQueue(upNextIds);
  saveNumberPref(QUEUE_UPDATED_KEY, Date.now());
  renderQueueUI();
  scheduleStateSync(true);
}

function renderQueueUI() {
  const count = upNextIds.length;
  if (queueCountBadge) {
    queueCountBadge.textContent = count > 0 ? String(count) : "";
    queueCountBadge.classList.toggle("hidden", count === 0);
  }
  if (npQueueCount) {
    npQueueCount.textContent = count > 0 ? `(${count})` : "";
  }
  if (npClearQueueBtn) {
    npClearQueueBtn.classList.toggle("hidden", count === 0);
  }
  if (!npQueueList || !npQueueEmpty) return;
  if (count === 0) {
    npQueueList.replaceChildren();
    npQueueEmpty.classList.remove("hidden");
    return;
  }
  npQueueEmpty.classList.add("hidden");
  const byId = new Map(EPISODES.map((e) => [e.id, e]));
  const items = [];
  for (let i = 0; i < upNextIds.length; i++) {
    const id = upNextIds[i];
    const ep = byId.get(id);
    if (!ep) continue;
    const li = document.createElement("li");
    li.className = "np-queue-item";

    const img = document.createElement("img");
    img.className = "np-queue-art";
    img.src = ep.artworkUrl || "/icon.png";
    img.alt = "";
    img.width = 40;
    img.height = 40;
    li.appendChild(img);

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "np-queue-play";
    const t = document.createElement("span");
    t.className = "np-queue-title";
    t.textContent = ep.title;
    const s = document.createElement("span");
    s.className = "np-queue-sub";
    s.textContent = [ep.source, ep.durationSeconds ? fmt(ep.durationSeconds) : ""].filter(Boolean)
      .join(" · ");
    playBtn.appendChild(t);
    playBtn.appendChild(s);
    playBtn.addEventListener("click", () => {
      upNextIds = upNextIds.filter((q) => q !== ep.id);
      saveQueue(upNextIds);
      saveNumberPref(QUEUE_UPDATED_KEY, Date.now());
      renderQueueUI();
      scheduleStateSync(true);
      void select(ep, true, getPosition(ep.id));
    });
    li.appendChild(playBtn);

    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "np-queue-rm";
    rm.setAttribute("aria-label", "Remove " + ep.title + " from Up Next");
    rm.textContent = "×";
    rm.addEventListener("click", () => {
      upNextIds = upNextIds.filter((q) => q !== ep.id);
      saveQueue(upNextIds);
      saveNumberPref(QUEUE_UPDATED_KEY, Date.now());
      renderQueueUI();
      render();
      scheduleStateSync(true);
    });
    li.appendChild(rm);
    items.push(li);
  }
  npQueueList.replaceChildren(...items);
}

/** @param {PlayerEpisode | null} episode @param {number} duration */
function renderChaptersUI(episode, duration) {
  const chapters = episode?.chapters ?? [];
  const total = duration > 0 ? duration : (episode?.durationSeconds || 0);

  for (const container of [chapterTicks, npChapterTicks]) {
    if (!container) continue;
    container.replaceChildren();
    if (total > 0 && chapters.length > 1) {
      for (const ch of chapters) {
        if (ch.startTime <= 0 || ch.startTime >= total) continue;
        const tick = document.createElement("span");
        tick.className = "chapter-tick";
        tick.style.setProperty("--pos", ((ch.startTime / total) * 100).toFixed(3) + "%");
        container.appendChild(tick);
      }
    }
  }

  if (!npChaptersList || !npChaptersEmpty) return;
  if (chapters.length === 0) {
    npChaptersList.replaceChildren();
    npChaptersEmpty.classList.remove("hidden");
    return;
  }
  npChaptersEmpty.classList.add("hidden");
  const rows = chapters.map((ch, idx) => {
    const li = document.createElement("li");
    li.className = "np-chapter-item";
    li.dataset.chapterIndex = String(idx);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "np-chapter-btn";
    const timeEl = document.createElement("span");
    timeEl.className = "np-chapter-time";
    timeEl.textContent = fmt(ch.startTime);
    const titleEl = document.createElement("span");
    titleEl.className = "np-chapter-title";
    titleEl.textContent = ch.title;
    btn.appendChild(timeEl);
    btn.appendChild(titleEl);
    btn.addEventListener("click", () => {
      if (Number.isFinite(audio.duration) || audio.readyState >= 1) {
        audio.currentTime = Math.min(ch.startTime, audio.duration || ch.startTime);
        if (current) savePosition(current.id, audio.currentTime);
        updateActiveChapter(audio.currentTime);
        updateActiveCue(audio.currentTime, true);
        scheduleStateSync(true);
        if (audio.paused) void audio.play().catch(() => {});
      } else if (current) {
        void select(current, true, ch.startTime);
      }
    });
    li.appendChild(btn);
    return li;
  });
  npChaptersList.replaceChildren(...rows);
}

/** @param {number} currentTime */
function updateActiveChapter(currentTime) {
  const chapters = current?.chapters ?? [];
  let activeIdx = -1;
  for (let i = 0; i < chapters.length; i++) {
    if (currentTime >= chapters[i].startTime - 0.5) activeIdx = i;
    else break;
  }
  const active = activeIdx >= 0 ? chapters[activeIdx] : null;
  if (nowChapter) {
    nowChapter.textContent = active ? active.title : "";
    nowChapter.classList.toggle("hidden", !active);
  }
  if (npChapter) {
    npChapter.textContent = active ? `Chapter: ${active.title}` : "";
    npChapter.classList.toggle("hidden", !active);
  }
  if (npChaptersList) {
    for (const li of npChaptersList.querySelectorAll("li.np-chapter-item")) {
      const rowEl = /** @type {HTMLLIElement} */ (li);
      rowEl.dataset.active = String(Number(rowEl.dataset.chapterIndex) === activeIdx);
    }
  }
}

// ---- Synced Read-Along (WebVTT + article fallback) ----------------------

const VTT_TIMESTAMP_RE = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/;

/** @param {string} raw @returns {number | null} */
function parseVttTimestamp(raw) {
  const match = VTT_TIMESTAMP_RE.exec(raw.trim());
  if (!match) return null;
  const hours = match[1] !== undefined ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millis = Number((match[4] ?? "0").padEnd(3, "0"));
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(millis) ||
    minutes >= 60 ||
    seconds >= 60
  ) {
    return null;
  }
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

/** @param {string} text @returns {string} */
function decodeVttEntities(text) {
  return text
    .replaceAll("&nbsp;", " ")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/**
 * Parse a WebVTT transcript into ordered timed cues (plain text, safe for textContent).
 * @param {string} raw
 * @returns {TranscriptCue[]}
 */
function parseWebVtt(raw) {
  if (!raw || typeof raw !== "string") return [];
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  /** @type {TranscriptCue[]} */
  const cues = [];
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trimEnd());
    const first = lines.find((l) => l.trim().length > 0)?.trim() ?? "";
    if (
      !first ||
      first.startsWith("WEBVTT") ||
      first.startsWith("NOTE") ||
      first.startsWith("STYLE") ||
      first.startsWith("REGION")
    ) {
      continue;
    }
    const timingIndex = lines.findIndex((l) => l.includes("-->"));
    if (timingIndex === -1) continue;
    const timingLine = lines[timingIndex] ?? "";
    const arrowIndex = timingLine.indexOf("-->");
    const start = parseVttTimestamp(timingLine.slice(0, arrowIndex).trim());
    const endRaw = timingLine.slice(arrowIndex + 3).trim().split(/\s+/)[0] ?? "";
    const end = parseVttTimestamp(endRaw);
    if (start === null || end === null || end < start) continue;

    const rawBody = lines.slice(timingIndex + 1).join("\n").trim();
    if (!rawBody) continue;
    let speaker = "";
    let body = rawBody;
    const voiceMatch = /^<v(?:\.[^>\s]+)*\s+([^>]+)>([\s\S]*?)(?:<\/v>)?$/i.exec(body);
    if (voiceMatch) {
      speaker = decodeVttEntities((voiceMatch[1] ?? "").trim());
      body = voiceMatch[2] ?? "";
    }
    const cleanText = decodeVttEntities(body.replace(/<[^>]+>/g, ""))
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!cleanText) continue;
    cues.push(speaker ? { start, end, text: cleanText, speaker } : { start, end, text: cleanText });
  }
  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  return cues;
}

/**
 * Find the active cue index for `currentTime`.
 * @param {TranscriptCue[]} cues
 * @param {number} currentTime
 * @returns {number}
 */
function findActiveCueIndex(cues, currentTime) {
  if (cues.length === 0 || !Number.isFinite(currentTime) || currentTime < 0) return -1;
  let hit = -1;
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (!cue) continue;
    if (currentTime >= cue.start - 0.05 && currentTime < cue.end) {
      hit = i;
    } else if (cue.start - 0.05 > currentTime) {
      break;
    }
  }
  if (hit !== -1) return hit;
  const first = cues[0];
  const last = cues[cues.length - 1];
  if (first && last && currentTime >= first.start && currentTime <= last.end) {
    let prev = -1;
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (cue && cue.start <= currentTime) prev = i;
      else break;
    }
    return prev;
  }
  return -1;
}

/** @param {boolean} follow */
function setReadAlongAutoFollow(follow) {
  readAlongAutoFollow = follow;
  if (npFollowBtn) {
    npFollowBtn.classList.toggle("hidden", follow || activeCues.length === 0);
  }
}

/**
 * Highlight the active timed cue and gently scroll `#npReadBody` while auto-follow is enabled.
 * @param {number} currentTime
 * @param {boolean} [forceScroll=false]
 */
function updateActiveCue(currentTime, forceScroll = false) {
  if (!npReadBody || activeCues.length === 0) return;
  const idx = findActiveCueIndex(activeCues, currentTime);
  if (idx === activeCueIndex && !forceScroll) return;

  if (activeCueIndex >= 0) {
    const prevEl = npReadBody.querySelector(`button.np-cue[data-cue-index="${activeCueIndex}"]`);
    if (prevEl) {
      prevEl.removeAttribute("data-active");
      prevEl.removeAttribute("aria-current");
    }
  }
  activeCueIndex = idx;
  if (idx < 0) return;

  const nextEl = /** @type {HTMLElement | null} */ (
    npReadBody.querySelector(`button.np-cue[data-cue-index="${idx}"]`)
  );
  if (!nextEl) return;
  nextEl.dataset.active = "true";
  nextEl.setAttribute("aria-current", "true");

  if (readAlongAutoFollow && npDialog?.open && activeNpTab === "read") {
    const reduced = typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const containerRect = npReadBody.getBoundingClientRect();
    const elRect = nextEl.getBoundingClientRect();
    const targetTop = Math.max(
      0,
      npReadBody.scrollTop + (elRect.top - containerRect.top) -
        (npReadBody.clientHeight - nextEl.offsetHeight) * 0.35,
    );
    if (Math.abs(npReadBody.scrollTop - targetTop) >= 1) {
      readAlongProgrammaticScroll = true;
      if (readAlongScrollGuardTimer !== null) clearTimeout(readAlongScrollGuardTimer);
      if (typeof npReadBody.scrollTo === "function") {
        npReadBody.scrollTo({ top: targetTop, behavior: reduced ? "auto" : "smooth" });
      } else {
        npReadBody.scrollTop = targetTop;
      }
      // TODO(baseline/scrollend): drop setTimeout fallback when scrollend reaches Baseline.
      // Native `scrollend` clears the programmatic-scroll guard immediately when scrolling stops;
      // the timer acts as a fallback on engines without scrollend (and a safety net when clamped).
      const fallbackMs = supportsScrollEnd
        ? (reduced ? 150 : 1200)
        : (reduced ? 80 : 450);
      readAlongScrollGuardTimer = setTimeout(clearReadAlongScrollGuard, fallbackMs);
    }
  }
}

/** @param {PlayerEpisode | null} episode */
async function loadReadAlong(episode) {
  if (!npReadBody) return;
  activeCues = [];
  activeCueIndex = -1;
  setReadAlongAutoFollow(true);
  if (!episode) {
    npReadBody.replaceChildren();
    return;
  }
  if (npExternalLink) {
    if (episode.articleUrl) {
      npExternalLink.href = episode.articleUrl;
      npExternalLink.classList.remove("hidden");
    } else {
      npExternalLink.removeAttribute("href");
      npExternalLink.classList.add("hidden");
    }
  }

  // 1. Try timed WebVTT transcript first for synced Read-Along.
  let cues = transcriptCache.has(episode.id) ? (transcriptCache.get(episode.id) ?? null) : undefined;
  if (cues === undefined) {
    const loading = document.createElement("p");
    loading.className = "np-empty";
    loading.textContent = "Loading read-along…";
    npReadBody.replaceChildren(loading);
    try {
      const vttRes = await fetch(
        ORIGIN + "/feed/" + encodeURIComponent(TOKEN) + "/transcript/" +
          encodeURIComponent(episode.id),
        { headers: { accept: "text/vtt, text/plain" } },
      );
      if (vttRes.ok) {
        const parsedCues = parseWebVtt(await vttRes.text());
        cues = parsedCues.length > 0 ? parsedCues : null;
        transcriptCache.set(episode.id, cues);
      } else if (vttRes.status === 404) {
        cues = null;
        transcriptCache.set(episode.id, null);
      } else {
        cues = null;
      }
    } catch {
      cues = null;
    }
  }
  if (current?.id !== episode.id) return;

  if (cues && cues.length > 0) {
    activeCues = cues;
    const buttons = cues.map((cue, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "np-cue";
      btn.dataset.cueIndex = String(idx);
      btn.dataset.start = String(cue.start);

      const meta = document.createElement("span");
      meta.className = "np-cue-meta";
      const timeEl = document.createElement("span");
      timeEl.className = "np-cue-time";
      timeEl.textContent = fmt(cue.start);
      meta.appendChild(timeEl);
      if (cue.speaker) {
        const spk = document.createElement("span");
        spk.className = "np-cue-speaker";
        spk.textContent = cue.speaker;
        meta.appendChild(spk);
      }
      btn.appendChild(meta);

      const textEl = document.createElement("span");
      textEl.className = "np-cue-text";
      textEl.textContent = cue.text;
      btn.appendChild(textEl);

      btn.addEventListener("click", () => {
        setReadAlongAutoFollow(true);
        if (Number.isFinite(audio.duration) || audio.readyState >= 1) {
          audio.currentTime = Math.min(cue.start, audio.duration || cue.start);
          if (current) savePosition(current.id, audio.currentTime);
          updateActiveChapter(audio.currentTime);
          updateActiveCue(audio.currentTime, true);
          scheduleStateSync(true);
          if (audio.paused) void audio.play().catch(() => {});
        } else if (current) {
          void select(current, true, cue.start);
        }
      });
      return btn;
    });
    npReadBody.replaceChildren(...buttons);
    setReadAlongAutoFollow(true);
    updateActiveCue(audio.currentTime, true);
    return;
  }

  // 2. Graceful fallback to plain article text when timed transcript is unavailable.
  let cached = articleCache.get(episode.id);
  if (!cached) {
    const loading = document.createElement("p");
    loading.className = "np-empty";
    loading.textContent = "Loading article text…";
    npReadBody.replaceChildren(loading);
    try {
      const res = await fetch(
        ORIGIN + "/listen/" + encodeURIComponent(TOKEN) + "/episodes/" +
          encodeURIComponent(episode.id) + "/article",
        { headers: { accept: "application/json" } },
      );
      if (res.ok) {
        cached = await res.json();
        if (cached) articleCache.set(episode.id, cached);
      }
    } catch { /* offline */ }
  }
  if (current?.id !== episode.id) return;
  const paragraphs = cached?.paragraphs ?? [];
  if (paragraphs.length === 0) {
    const emptyMsg = document.createElement("p");
    emptyMsg.className = "np-empty";
    emptyMsg.textContent = "Article text is unavailable offline.";
    npReadBody.replaceChildren(emptyMsg);
    return;
  }
  const nodes = paragraphs.map((text) => {
    const p = document.createElement("p");
    p.className = "np-read-para";
    p.textContent = text;
    return p;
  });
  npReadBody.replaceChildren(...nodes);
}

/** @param {string} tabName */
function activateNpTab(tabName) {
  activeNpTab = tabName;
  const map = [
    ["chapters", "npTabChapters", "npPanelChapters"],
    ["queue", "npTabQueue", "npPanelQueue"],
    ["read", "npTabRead", "npPanelRead"],
  ];
  for (const [name, tabId, panelId] of map) {
    const tab = document.getElementById(tabId);
    const panel = document.getElementById(panelId);
    const selected = name === tabName;
    if (tab) tab.setAttribute("aria-selected", selected ? "true" : "false");
    if (panel) panel.classList.toggle("hidden", !selected);
  }
  if (tabName === "read" && current) {
    void loadReadAlong(current);
  }
}

/** @param {string} [initialTab] */
function openNowPlaying(initialTab) {
  if (!npDialog || typeof npDialog.showModal !== "function") return;
  renderQueueUI();
  if (!npDialog.open) npDialog.showModal();
  if (initialTab) activateNpTab(initialTab);
  else if (activeNpTab === "read" && current) void loadReadAlong(current);
}

function updateSleepUI() {
  if (!sleepBtn || !sleepLabel) return;
  if (sleepTimerTarget === null) {
    sleepLabel.textContent = "";
    sleepBtn.dataset.active = "false";
    if (npSleepSelect) npSleepSelect.value = "0";
    return;
  }
  sleepBtn.dataset.active = "true";
  if (sleepTimerTarget === "episode") {
    sleepLabel.textContent = "End";
    if (npSleepSelect) npSleepSelect.value = "episode";
    return;
  }
  const remSec = Math.max(0, Math.ceil((sleepTimerTarget - Date.now()) / 1000));
  if (remSec <= 0) {
    audio.pause();
    clearSleepTimer();
    say("Sleep timer paused playback.", "ok");
    return;
  }
  sleepLabel.textContent = fmt(remSec);
}

function clearSleepTimer() {
  sleepTimerTarget = null;
  if (sleepInterval !== null) {
    clearInterval(sleepInterval);
    sleepInterval = null;
  }
  updateSleepUI();
}

/** @param {string} mode */
function setSleepTimer(mode) {
  clearSleepTimer();
  if (mode === "episode") {
    sleepTimerTarget = "episode";
    updateSleepUI();
    say("Sleep timer set for end of episode.", "ok");
    return;
  }
  const minutes = Number(mode);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    say("Sleep timer off.");
    return;
  }
  sleepTimerTarget = Date.now() + minutes * 60_000;
  sleepInterval = setInterval(updateSleepUI, 1000);
  updateSleepUI();
  say(`Sleep timer set for ${minutes} min.`, "ok");
}

function playNextEpisode() {
  while (upNextIds.length > 0) {
    const nextId = upNextIds.shift();
    saveQueue(upNextIds);
    saveNumberPref(QUEUE_UPDATED_KEY, Date.now());
    const nextEp = EPISODES.find((e) => e.id === nextId);
    if (nextEp) {
      renderQueueUI();
      render();
      scheduleStateSync(true);
      void select(nextEp, true, getPosition(nextEp.id));
      return true;
    }
  }
  if (!current || EPISODES.length < 2) return false;
  const idx = EPISODES.findIndex((e) => e.id === current?.id);
  const nextEp = idx >= 0 && idx + 1 < EPISODES.length ? EPISODES[idx + 1] : null;
  if (nextEp) {
    void select(nextEp, true, getPosition(nextEp.id));
    return true;
  }
  return false;
}

function playPreviousEpisode() {
  if (audio.currentTime > 5) {
    audio.currentTime = 0;
    setProgress();
    return;
  }
  if (!current || EPISODES.length < 2) return;
  const idx = EPISODES.findIndex((e) => e.id === current?.id);
  const prevEp = idx > 0 ? EPISODES[idx - 1] : null;
  if (prevEp) {
    void select(prevEp, true, 0);
  }
}

/** @param {PlayerEpisode} episode @param {boolean} autoplay @param {number} [startPos] */
async function select(episode, autoplay, startPos) {
  stopTrimSilenceLoop();
  current = episode;
  updateAudioFxUI();
  const isSameSrc = audio.src === episode.audioUrl;
  if (!isSameSrc) {
    audio.src = episode.audioUrl;
  }
  applyPlaybackRateForCurrentEpisode();

  const artSrc = episode.artworkUrl || "/icon.png";
  if (nowArt) nowArt.src = artSrc;
  if (npArt) npArt.src = artSrc;
  if (npSource) npSource.textContent = episode.source || "Audio Feed";
  if (npTitle) npTitle.textContent = episode.title;

  nowTitle.textContent = episode.title;
  const sub = [];
  if (episode.source) sub.push(episode.source);
  if (episode.author) sub.push(episode.author);
  const subText = sub.join(" — ") || "Audio Feed";
  nowSub.textContent = subText;
  if (npSub) npSub.textContent = subText;

  // Read-along linkback (audio-feed-585): the dock is where he listens, so the way back to the
  // article lives here too, not only in the list row.
  if (nowRead) {
    if (episode.articleUrl) {
      nowRead.href = episode.articleUrl;
      nowRead.setAttribute("aria-label", "Read the article: " + episode.title);
      nowRead.classList.remove("hidden");
    } else {
      nowRead.removeAttribute("href");
      nowRead.classList.add("hidden");
    }
  }
  seek.disabled = false;
  if (npSeek) npSeek.disabled = false;

  renderChaptersUI(episode, Number.isFinite(audio.duration) ? audio.duration : (episode.durationSeconds || 0));
  if (activeNpTab === "read" && npDialog?.open) {
    void loadReadAlong(episode);
  }

  for (const li of list.querySelectorAll("li.episode")) {
    // querySelectorAll hands back Element; these are the <li> rows row() builds, and dataset is
    // the whole reason they are selected. The cast says what the selector already guarantees.
    const row = /** @type {HTMLLIElement} */ (li);
    row.dataset.current = String(row.dataset.episodeId === episode.id);
  }
  nowOffline.classList.toggle("hidden", !downloaded.has(episode.id));

  const seekTarget = typeof startPos === "number" ? startPos : 0;
  if (seekTarget > 0) {
    if (audio.readyState >= 1) {
      audio.currentTime = seekTarget;
      setProgress();
      updateActiveChapter(seekTarget);
      updateActiveCue(seekTarget);
    } else {
      /** @type {() => void} */
      const onLoaded = () => {
        audio.removeEventListener("loadedmetadata", onLoaded);
        if (current?.id === episode.id) {
          audio.currentTime = seekTarget;
          audio.playbackRate = basePlaybackRate;
          setProgress();
          updateActiveChapter(seekTarget);
          updateActiveCue(seekTarget);
          if ("mediaSession" in navigator && audio.duration) {
            try {
              navigator.mediaSession.setPositionState({
                duration: audio.duration,
                playbackRate: audio.playbackRate,
                position: audio.currentTime,
              });
            } catch { /* unsupported position state */ }
          }
        }
      };
      audio.addEventListener("loadedmetadata", onLoaded);
    }
  } else {
    audio.currentTime = 0;
    setProgress();
    updateActiveChapter(0);
    updateActiveCue(0);
  }

  if ("mediaSession" in navigator) {
    const artAbs = artSrc.startsWith("http") ? artSrc : ORIGIN + artSrc;
    const iconPngAbs = ORIGIN + "/icon.png";
    /** @type {MediaMetadataInit & { chapterInfo?: Array<{ title: string; startTime: number }> }} */
    const metaInit = {
      title: episode.title,
      artist: episode.author || "Audio Feed",
      album: episode.source || "Audio Feed",
      artwork: [
        { src: artAbs, sizes: "512x512", type: "image/png" },
        { src: iconPngAbs, sizes: "512x512", type: "image/png" },
      ],
    };
    if (episode.chapters && episode.chapters.length > 0) {
      metaInit.chapterInfo = episode.chapters.map((c) => ({
        title: c.title,
        startTime: c.startTime,
      }));
    }
    try {
      navigator.mediaSession.metadata = new MediaMetadata(metaInit);
    } catch {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: episode.title,
        artist: episode.author || "Audio Feed",
        album: episode.source || "Audio Feed",
        artwork: [{ src: iconPngAbs, sizes: "512x512", type: "image/png" }],
      });
    }
  }
  if (autoplay) {
    try {
      await audio.play();
      say("");
    } catch {
      say("Press play to start — the browser blocked autoplay.");
    }
  }
}

function toggle() {
  if (!current) {
    const first = EPISODES[0];
    if (first) {
      const pos = getPosition(first.id);
      const dur = first.durationSeconds || 0;
      const isResume = pos > 5 && (dur === 0 || pos < dur - 5);
      void select(first, true, isResume ? pos : 0);
    }
    return;
  }
  if (audio.paused) void audio.play().catch(() => {});
  else audio.pause();
}

function setProgress() {
  const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
  const ratio = duration > 0 ? audio.currentTime / duration : 0;
  seek.style.setProperty("--progress", String(ratio));
  if (npSeek) npSeek.style.setProperty("--progress", String(ratio));
}

playPause.addEventListener("click", toggle);
backBtn.addEventListener("click", () => {
  audio.currentTime = Math.max(0, audio.currentTime - 15);
  if (current) {
    savePosition(current.id, audio.currentTime);
    updateActiveCue(audio.currentTime);
    scheduleStateSync(true);
  }
});
fwdBtn.addEventListener("click", () => {
  audio.currentTime = Math.min(audio.duration || Infinity, audio.currentTime + 30);
  if (current) {
    savePosition(current.id, audio.currentTime);
    updateActiveCue(audio.currentTime);
    scheduleStateSync(true);
  }
});

/** @param {number} value */
function handleSeekInput(value) {
  if (Number.isFinite(audio.duration)) {
    audio.currentTime = value;
    if (current) {
      if (audio.currentTime <= 2) {
        clearPosition(current.id);
      } else {
        savePosition(current.id, audio.currentTime);
      }
      const rowEl = /** @type {HTMLLIElement|null} */ (list.querySelector(
        `li[data-episode-id="${current.id}"]`,
      ));
      if (rowEl) updateRowResumeUI(rowEl, current);
      updateActiveChapter(audio.currentTime);
      updateActiveCue(audio.currentTime);
    }
  }
  setProgress();
}

seek.addEventListener("input", () => handleSeekInput(Number(seek.value)));
seek.addEventListener("change", () => scheduleStateSync(true));
if (npSeek) {
  npSeek.addEventListener("input", () => handleSeekInput(Number(npSeek.value)));
  npSeek.addEventListener("change", () => scheduleStateSync(true));
}
rate.addEventListener("change", () => {
  const next = Number(rate.value);
  if (Number.isFinite(next) && next >= 0.5 && next <= 3) {
    const rounded = Math.round(next * 100) / 100;
    globalPlaybackRate = rounded;
    if (current?.sourceId) {
      sessionShowRateOverrides.set(current.sourceId, rounded);
    }
    applyEffectivePlaybackRate(rounded, false);
    restoreBasePlaybackRate();
    saveRate(globalPlaybackRate);
    saveNumberPref(PREFS_UPDATED_KEY, Date.now());
    scheduleStateSync(true);
  }
});

if (voiceBoostBtn) {
  voiceBoostBtn.addEventListener("click", () => {
    if (!canAttachWebAudio(current)) {
      updateAudioFxUI();
      return;
    }
    voiceBoostEnabled = !voiceBoostEnabled;
    saveBoolPref(VOICE_BOOST_KEY, voiceBoostEnabled);
    saveNumberPref(PREFS_UPDATED_KEY, Date.now());
    syncWebAudioForPlayback();
    updateAudioFxUI();
    scheduleStateSync(true);
    say(voiceBoostEnabled ? "Voice Boost enabled." : "Voice Boost disabled.", "ok");
  });
}
if (trimSilenceBtn) {
  trimSilenceBtn.addEventListener("click", () => {
    if (!canAttachWebAudio(current)) {
      updateAudioFxUI();
      return;
    }
    trimSilenceEnabled = !trimSilenceEnabled;
    saveBoolPref(TRIM_SILENCE_KEY, trimSilenceEnabled);
    saveNumberPref(PREFS_UPDATED_KEY, Date.now());
    syncWebAudioForPlayback();
    updateAudioFxUI();
    scheduleStateSync(true);
    say(trimSilenceEnabled ? "Trim Silence enabled." : "Trim Silence disabled.", "ok");
  });
}
if (npFollowBtn) {
  npFollowBtn.addEventListener("click", () => {
    setReadAlongAutoFollow(true);
    updateActiveCue(audio.currentTime, true);
  });
}
if (npReadBody) {
  const pauseAutoFollow = () => {
    if (activeCues.length > 0 && readAlongAutoFollow) {
      setReadAlongAutoFollow(false);
    }
  };
  npReadBody.addEventListener("wheel", pauseAutoFollow, { passive: true });
  npReadBody.addEventListener("touchstart", pauseAutoFollow, { passive: true });
  npReadBody.addEventListener("pointerdown", pauseAutoFollow, { passive: true });
  npReadBody.addEventListener("scroll", () => {
    if (!readAlongProgrammaticScroll && activeCues.length > 0 && readAlongAutoFollow) {
      setReadAlongAutoFollow(false);
    }
  }, { passive: true });
  npReadBody.addEventListener("scrollend", () => {
    if (readAlongProgrammaticScroll) {
      clearReadAlongScrollGuard();
    }
  }, { passive: true });
}

if (expandPlayerBtn) expandPlayerBtn.addEventListener("click", () => openNowPlaying());
if (openQueueBtn) openQueueBtn.addEventListener("click", () => openNowPlaying("queue"));
if (npCloseBtn) npCloseBtn.addEventListener("click", () => npDialog?.close("close"));
if (npPlayPauseBtn) npPlayPauseBtn.addEventListener("click", toggle);
if (npBackBtn) {
  npBackBtn.addEventListener("click", () => {
    audio.currentTime = Math.max(0, audio.currentTime - 15);
    if (current) {
      savePosition(current.id, audio.currentTime);
      updateActiveCue(audio.currentTime);
      scheduleStateSync(true);
    }
  });
}
if (npFwdBtn) {
  npFwdBtn.addEventListener("click", () => {
    audio.currentTime = Math.min(audio.duration || Infinity, audio.currentTime + 30);
    if (current) {
      savePosition(current.id, audio.currentTime);
      updateActiveCue(audio.currentTime);
      scheduleStateSync(true);
    }
  });
}
if (npPrevBtn) npPrevBtn.addEventListener("click", playPreviousEpisode);
if (npNextBtn) npNextBtn.addEventListener("click", () => void playNextEpisode());
if (npSleepSelect) {
  npSleepSelect.addEventListener("change", () => setSleepTimer(npSleepSelect.value));
}
if (sleepBtn) {
  const presets = ["15", "30", "episode", "0"];
  sleepBtn.addEventListener("click", () => {
    const curVal = sleepTimerTarget === null
      ? "0"
      : sleepTimerTarget === "episode"
      ? "episode"
      : "15";
    const idx = presets.indexOf(curVal);
    setSleepTimer(presets[(idx + 1) % presets.length]);
  });
}
if (npClearQueueBtn) {
  npClearQueueBtn.addEventListener("click", () => {
    upNextIds = [];
    saveQueue(upNextIds);
    saveNumberPref(QUEUE_UPDATED_KEY, Date.now());
    renderQueueUI();
    render();
    scheduleStateSync(true);
    say("Cleared Up Next queue.");
  });
}
for (const tabBtn of document.querySelectorAll("[data-np-tab]")) {
  tabBtn.addEventListener("click", () => {
    const name = /** @type {HTMLElement} */ (tabBtn).dataset.npTab;
    if (name) activateNpTab(name);
  });
}

let lastSavedTime = 0;
let lastSavedRealTime = 0;

audio.addEventListener("play", () => {
  if (!trimSilenceBoosting && audio.playbackRate !== basePlaybackRate) {
    audio.playbackRate = basePlaybackRate;
  }
  syncWebAudioForPlayback();
  setIcon(playIcon, "pause");
  playPause.setAttribute("aria-label", "Pause");
  playPause.setAttribute("aria-pressed", "true");
  if (npPlayIcon) setIcon(npPlayIcon, "pause");
  if (npPlayPauseBtn) {
    npPlayPauseBtn.setAttribute("aria-label", "Pause");
    npPlayPauseBtn.setAttribute("aria-pressed", "true");
  }
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
});
audio.addEventListener("pause", () => {
  stopTrimSilenceLoop();
  setIcon(playIcon, "play");
  playPause.setAttribute("aria-label", "Play");
  playPause.setAttribute("aria-pressed", "false");
  if (npPlayIcon) setIcon(npPlayIcon, "play");
  if (npPlayPauseBtn) {
    npPlayPauseBtn.setAttribute("aria-label", "Play");
    npPlayPauseBtn.setAttribute("aria-pressed", "false");
  }
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  if (current && audio.currentTime > 2) {
    savePosition(current.id, audio.currentTime);
    const rowEl = /** @type {HTMLLIElement|null} */ (list.querySelector(
      `li[data-episode-id="${current.id}"]`,
    ));
    if (rowEl) updateRowResumeUI(rowEl, current);
    renderContinueListening();
    scheduleStateSync(true);
  }
});
audio.addEventListener("ended", () => {
  stopTrimSilenceLoop();
  if (current) {
    const played = loadPlayed();
    played.add(current.id);
    savePlayed(played);
    void updateAppBadge();
    clearPosition(current.id);
    const rowEl = /** @type {HTMLLIElement|null} */ (list.querySelector(
      `li[data-episode-id="${current.id}"]`,
    ));
    if (rowEl) updateRowResumeUI(rowEl, current);
    renderContinueListening();
    scheduleStateSync(true);
  }
  if (sleepTimerTarget === "episode") {
    clearSleepTimer();
    say("Sleep timer stopped playback at end of episode.", "ok");
    return;
  }
  if (upNextIds.length > 0) {
    void playNextEpisode();
  }
});
audio.addEventListener("loadedmetadata", () => {
  const durStr = String(audio.duration || 0);
  seek.max = durStr;
  if (npSeek) npSeek.max = durStr;
  const durFmt = fmt(audio.duration);
  nowDuration.textContent = durFmt;
  if (npDuration) npDuration.textContent = durFmt;
  const curFmt = fmt(audio.currentTime);
  nowTime.textContent = curFmt;
  if (npTime) npTime.textContent = curFmt;
  if (!trimSilenceBoosting) audio.playbackRate = basePlaybackRate;
  renderChaptersUI(current, audio.duration || 0);
  updateActiveChapter(audio.currentTime);
  updateActiveCue(audio.currentTime);
  setProgress();
});
audio.addEventListener("seeked", () => {
  updateActiveChapter(audio.currentTime);
  updateActiveCue(audio.currentTime);
});
audio.addEventListener("timeupdate", () => {
  const curStr = String(audio.currentTime);
  seek.value = curStr;
  if (npSeek) npSeek.value = curStr;
  const curFmt = fmt(audio.currentTime);
  nowTime.textContent = curFmt;
  if (npTime) npTime.textContent = curFmt;
  updateActiveChapter(audio.currentTime);
  updateActiveCue(audio.currentTime);
  setProgress();
  if ("mediaSession" in navigator && audio.duration) {
    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate,
        position: audio.currentTime,
      });
    } catch { /* unsupported position state is not fatal */ }
  }

  // Throttle position persistence: at most once every 3s of media or clock time
  if (current && audio.currentTime > 2) {
    const now = Date.now();
    if (Math.abs(audio.currentTime - lastSavedTime) >= 3 || now - lastSavedRealTime >= 3000) {
      lastSavedTime = audio.currentTime;
      lastSavedRealTime = now;
      savePosition(current.id, audio.currentTime);
      const rowEl = /** @type {HTMLLIElement|null} */ (list.querySelector(
        `li[data-episode-id="${current.id}"]`,
      ));
      if (rowEl) updateRowResumeUI(rowEl, current);
      scheduleStateSync(false);
    }
  }
});
audio.addEventListener("error", () => {
  stopTrimSilenceLoop();
  say(
    "That audio could not be played. If you are offline, download it while online first.",
    "error",
  );
});

function saveCurrentPlaybackPosition() {
  if (current && audio.currentTime > 2 && !audio.ended) {
    savePosition(current.id, audio.currentTime);
    syncDirty = true;
  }
}

// audio-feed-dfbu: Use pagehide and visibilitychange instead of beforeunload.
// beforeunload is unreliable on mobile, often restricted, and its registration
// can disable the back/forward cache (bfcache). pagehide and visibilitychange (hidden)
// reliably persist playback state without preventing bfcache restoration.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    flushStateBeacon();
  }
});

window.addEventListener("pagehide", () => {
  flushStateBeacon();
});

// ---- OS media controls --------------------------------------------------
if ("mediaSession" in navigator) {
  const handlers = {
    play: () => void audio.play().catch(() => {}),
    pause: () => audio.pause(),
    /** @param {MediaSessionActionDetails} details */
    seekbackward: (details) => {
      audio.currentTime = Math.max(0, audio.currentTime - (details.seekOffset || 15));
    },
    /** @param {MediaSessionActionDetails} details */
    seekforward: (details) => {
      audio.currentTime = Math.min(
        audio.duration || Infinity,
        audio.currentTime + (details.seekOffset || 30),
      );
    },
    /** @param {MediaSessionActionDetails} details */
    seekto: (details) => {
      if (typeof details.seekTime === "number" && Number.isFinite(audio.duration)) {
        audio.currentTime = Math.min(details.seekTime, audio.duration);
      }
    },
    previoustrack: () => playPreviousEpisode(),
    nexttrack: () => void playNextEpisode(),
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try {
      // Object.entries widens the key to string; the DOM type wants the action union.
      navigator.mediaSession.setActionHandler(/** @type {MediaSessionAction} */ (action), handler);
    } catch { /* unsupported action */ }
  }
}

// ---- downloads ----------------------------------------------------------

/** @param {PlayerEpisode} episode @param {HTMLButtonElement} button */
function markSaved(episode, button) {
  downloaded.add(episode.id);
  setDownloadState(button, "saved");
  button.setAttribute("aria-label", "Saved offline: " + episode.title);
  const rowEl = list.querySelector(`li[data-episode-id="${episode.id}"]`);
  if (rowEl) {
    rowEl.querySelector(".ep-download-error")?.remove();
  }
  if (current && current.id === episode.id) nowOffline.classList.remove("hidden");
  updateCounts();
}

/**
 * Wait for the bytes to appear in the cache, bounded.
 *
 * MEASURED (audio-feed-98i correction): a background fetch's page-side progress
 * event fires when the RECORD settles, while the service worker's
 * backgroundfetchsuccess handler writes the cache independently under
 * waitUntil. Reading the cache the instant the event fired returned EMPTY for a
 * download that had in fact succeeded. A single read is a race; this is not.
 */
/** @param {PlayerEpisode} episode @param {number} timeoutMs */
async function waitForCache(episode, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isCached(episode)) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return await isCached(episode);
}

/**
 * Background Fetch, or null if this browser/attempt cannot do it.
 *
 * Returns null rather than throwing so the caller falls back silently — on
 * Safari and Firefox, which have never implemented this API, the null path is
 * the NORMAL path and must not look like an error.
 */
/** @param {PlayerEpisode} episode @param {HTMLButtonElement} button */
async function tryBackgroundFetch(episode, button) {
  if (!("serviceWorker" in navigator)) return null;
  let reg = null;
  try {
    reg = await navigator.serviceWorker.ready;
  } catch {
    return null;
  }
  if (!reg || !("backgroundFetch" in reg)) return null;

  const id = "episode-" + episode.id;
  let record = null;
  try {
    record = await /** @type {RegistrationWithBackgroundFetch} */ (/** @type {unknown} */ (reg))
      .backgroundFetch?.get?.(id);
    if (!record) {
      /** @type {{title: string, icons: {src: string, sizes: string, type: string}[], downloadTotal?: number}} */
      const options = {
        title: episode.title,
        icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
      };
      if (episode.byteLength) options.downloadTotal = episode.byteLength;
      record = await /** @type {RegistrationWithBackgroundFetch} */ (/** @type {unknown} */ (reg))
        .backgroundFetch?.fetch?.(id, [episode.audioUrl], options);
    }
  } catch {
    return null;
  }
  if (!record) return null;

  // CONFIRM the registration rather than trusting fetch() to resolve.
  //
  // This is the whole lesson of audio-feed-98i: a resolved fetch() is not
  // evidence the download exists, and the previous attempt promised the
  // subscriber they could close the tab on exactly that evidence. Note the
  // ambiguity that makes the check subtle — getIds() is ALSO empty once a fetch
  // COMPLETES, because a finished registration is no longer pending. So an
  // absent id means "never registered OR already done", and only the cache can
  // tell those apart.
  /** @type {string[]} */
  let ids = [];
  try {
    ids = await /** @type {RegistrationWithBackgroundFetch} */ (/** @type {unknown} */ (reg))
      .backgroundFetch?.getIds?.() ?? [];
  } catch { /* treat as absent */ }
  if (!ids.includes(id)) {
    if (await waitForCache(episode, 1500)) return "success";
    return null;
  }

  // Confirmed registered. Only now is the OS-level promise true.
  say("Downloading in the background — you can close this tab.", "ok");

  const settled = await new Promise((resolve) => {
    let done = false;
    /** @param {unknown} value */
    const finish = (value) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    const bgRecord = /** @type {BackgroundFetchRecordLike} */ (record);
    bgRecord.addEventListener("progress", () => {
      if ((bgRecord.downloadTotal ?? 0) > 0) {
        const pct = Math.min(
          99,
          Math.round(((bgRecord.downloaded ?? 0) / (bgRecord.downloadTotal ?? 1)) * 100),
        );
        setDownloadState(button, "working", pct + "%");
      }
      if (bgRecord.result === "success") finish("success");
      else if (bgRecord.result === "failure") finish(bgRecord.failureReason || "failure");
    });
    // A bound, so a registration that never reports cannot hang the button the
    // way the 4xb attempt did.
    setTimeout(() => finish("timeout"), 120000);
  });

  if (settled !== "success") return null;
  return (await waitForCache(episode, 8000)) ? "success" : null;
}

/** The path that runs everywhere, including every non-Chromium browser. */
/** @param {PlayerEpisode} episode @param {HTMLButtonElement} button @param {Cache} store */
async function foregroundDownload(episode, button, store) {
  setDownloadState(button, "working", "0%");
  const response = await fetch(episode.audioUrl);
  if (!response.ok) throw new Error("HTTP " + response.status);
  const stamped = stampResponse(response);
  await store.put(episode.audioUrl, stamped);
  await boundOfflineAudio(store, episode.audioUrl);
  await syncSavedUI();
}

/** @param {PlayerEpisode} episode @param {HTMLButtonElement} button */
async function downloadEpisode(episode, button) {
  const store = await openOfflineCache();
  if (!store) {
    say("This browser cannot store audio offline.", "error");
    return;
  }
  if (downloaded.has(episode.id)) {
    say("Already saved on this device.", "ok");
    return;
  }

  setDownloadState(button, "working", "…");
  say("Starting download…");
  try {
    const viaBackground = await tryBackgroundFetch(episode, button);
    if (viaBackground === "success") {
      await syncSavedUI();
      markSaved(episode, button);
      say("Saved for offline listening.", "ok");
      return;
    }
    // Either unsupported, refused, or it did not complete — the verified path.
    await foregroundDownload(episode, button, store);
    markSaved(episode, button);
    say("Saved for offline listening.", "ok");
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return;
    setDownloadState(button, "idle");
    const errMsg = String(error instanceof Error ? error.message : error);
    say("Download failed: " + errMsg, "error");
    const rowEl = list.querySelector(`li[data-episode-id="${episode.id}"]`);
    if (rowEl) {
      let errEl = rowEl.querySelector(".ep-download-error");
      if (!errEl) {
        errEl = document.createElement("div");
        errEl.className = "ep-download-error";
        const bodyEl = rowEl.querySelector(".ep-body") || rowEl;
        bodyEl.appendChild(errEl);
      }
      errEl.textContent = "Download failed: " + errMsg;
    }
  }
}

window.addEventListener("online", () => {
  updateCounts();
  if (syncDirty) void pushPlaybackState();
  else void hydratePlaybackState();
});
window.addEventListener("offline", updateCounts);

// ---- install ------------------------------------------------------------
/** @type {{prompt: () => void, userChoice: Promise<{outcome: string}>} | null} */
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = /** @type {BeforeInstallPromptEventLike} */ (/** @type {unknown} */ (event));
  installBtn.classList.remove("hidden");
});
installBtn.addEventListener("click", async () => {
  if (!installPrompt) return;
  installBtn.disabled = true;
  try {
    await installPrompt.prompt();
    await installPrompt.userChoice;
  } finally {
    installPrompt = null;
    installBtn.classList.add("hidden");
    installBtn.disabled = false;
  }
});

// ---- filters (audio-feed-3h1) -------------------------------------------
filterText.addEventListener("input", () => {
  saveFilterState(filterSource.value, filterText.value);
  render();
});
filterText.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    filterText.value = "";
    saveFilterState(filterSource.value, "");
    render();
  }
});
filterSource.addEventListener("change", () => {
  saveFilterState(filterSource.value, filterText.value);
  render();
});
for (const pill of document.querySelectorAll("[data-listen-filter]")) {
  pill.addEventListener("click", () => {
    const next = /** @type {HTMLElement} */ (pill).dataset.listenFilter;
    if (
      next === "all" || next === "unplayed" || next === "inprogress" || next === "downloaded"
    ) {
      listenFilterState = next;
      for (const p of document.querySelectorAll("[data-listen-filter]")) {
        p.setAttribute("aria-pressed", p === pill ? "true" : "false");
      }
      render();
    }
  });
}

clearFilterBtn.addEventListener("click", () => {
  filterText.value = "";
  filterSource.value = "";
  listenFilterState = "all";
  for (const p of document.querySelectorAll("[data-listen-filter]")) {
    p.setAttribute(
      "aria-pressed",
      /** @type {HTMLElement} */ (p).dataset.listenFilter === "all" ? "true" : "false",
    );
  }
  saveFilterState("", "");
  render();
});

// ---- boot ---------------------------------------------------------------
async function boot() {
  await refreshDownloaded();

  // Restore persisted playback speed across reloads
  globalPlaybackRate = loadSavedRate();
  applyEffectivePlaybackRate(globalPlaybackRate, false);
  updateAudioFxUI();

  // Restore persisted filter state for this token (audio-feed-3h1)
  const savedFilter = loadFilterState();
  populateSourceFilter();
  if (savedFilter.source) filterSource.value = savedFilter.source;
  if (savedFilter.text) filterText.value = savedFilter.text;

  renderQueueUI();
  render();
  if (EPISODES.length > 0) {
    // Preselect so the dock shows something playable, without starting audio.
    const first = EPISODES[0];
    if (first) {
      const pos = getPosition(first.id);
      const dur = first.durationSeconds || 0;
      const isResume = pos > 5 && (dur === 0 || pos < dur - 5);
      await select(first, false, isResume ? pos : 0);
    }
  }
  updateAudioFxUI();
  updateCounts();
  void updateAppBadge();
  // Hydrate cross-device playback state asynchronously after local-first render.
  void hydratePlaybackState();

  if ("serviceWorker" in navigator) {
    try {
      await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    } catch {
      offlineStatus.textContent = "Offline mode unavailable";
    }
  }
}

// audio-feed-e21x: Native <dialog closedby="any"> light-dismiss fallback shim
/** @param {HTMLDialogElement | null} dialogEl */
function attachLightDismissFallback(dialogEl) {
  if (
    !dialogEl || typeof HTMLDialogElement === "undefined" ||
    "closedBy" in HTMLDialogElement.prototype
  ) {
    return;
  }
  // TODO(baseline/dialog-closedby): remove this click shim; keep closedby="any" on the dialog.
  dialogEl.addEventListener("click", (event) => {
    if (event.target !== dialogEl) return;
    const rect = dialogEl.getBoundingClientRect();
    const isInside = rect.top <= event.clientY &&
      event.clientY <= rect.top + rect.height &&
      rect.left <= event.clientX &&
      event.clientX <= rect.left + rect.width;
    if (!isInside) dialogEl.close("cancel");
  });
}

const shareDialogEl =
  /** @type {HTMLDialogElement | null} */ (document.getElementById("shareDialog"));
attachLightDismissFallback(shareDialogEl);
attachLightDismissFallback(npDialog);

void boot();
