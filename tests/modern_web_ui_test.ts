/**
 * Vitest-native verification suite for all `[factory:modern-web]` UI improvements (#21–#33):
 * - #21/#26/#29: `<dialog closedby="any">` + non-Baseline fallback shim across all modals
 * - #22/#27/#30: CSS Anchor Positioning + `popover="manual"` top-layer tooltips
 * - #23: Container scroll-state queries (`container-type: scroll-state`, `scroll-state(stuck: top)`)
 * - #24/#32: `Temporal.PlainDate` / `Temporal.Instant` with TC39-strict `Z` handling & `Date` fallback
 * - #25/#33: `content-visibility: auto` + `contain-intrinsic-size` + `@media print` override
 * - #28/#31: Native `scrollend` event for Read-Along programmatic scroll tracking
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { assetBody } from "../src/routes/assets.ts";
import { renderAccountPage } from "../src/routes/account.ts";
import { renderAdminPage } from "../src/routes/admin.ts";
import { renderListenPage } from "../src/routes/listen.ts";
import { renderShell, SHELL_CSS, TOOLTIP_CLIENT, TOOLTIP_HTML } from "../src/routes/shell.ts";
import { toRfc2822 } from "../src/feed/rss.ts";
import { makeEpisode, makeSource, makeUser } from "./fixtures.ts";

/** Extract a balanced-brace function body from a shipped JS asset by prefix. */
function extractFunctionSource(source: string, signaturePrefix: string): string {
  const start = source.indexOf(signaturePrefix);
  assert(start >= 0, `expected "${signaturePrefix}" in asset`);
  const brace = source.indexOf("{", start);
  assert(brace >= 0, `expected opening brace for "${signaturePrefix}"`);
  let depth = 0;
  let end = -1;
  for (let i = brace; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert(end > brace, `unbalanced braces for "${signaturePrefix}"`);
  return source.slice(start, end);
}

/** Minimal TC39-spec-faithful Temporal stub for verifying both Temporal and fallback paths on Node. */
function makeTc39TemporalStub(nowIso: string) {
  let instantCalls = 0;
  let plainDateCalls = 0;

  class StubPlainDate {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    constructor(year: number, month: number, day: number) {
      this.year = year;
      this.month = month;
      this.day = day;
    }
    toString(): string {
      return `${String(this.year).padStart(4, "0")}-${String(this.month).padStart(2, "0")}-${
        String(this.day).padStart(2, "0")
      }`;
    }
    since(other: StubPlainDate) {
      const a = Date.UTC(this.year, this.month - 1, this.day);
      const b = Date.UTC(other.year, other.month - 1, other.day);
      const diffDays = Math.round((a - b) / 86_400_000);
      return {
        total({ unit }: { unit: string }) {
          if (unit !== "days") throw new RangeError(`unsupported unit: ${unit}`);
          return diffDays;
        },
      };
    }
    toLocaleString(locale?: string, opts?: Intl.DateTimeFormatOptions): string {
      return new Date(Date.UTC(this.year, this.month - 1, this.day)).toLocaleDateString(locale, {
        ...opts,
        timeZone: "UTC",
      });
    }
    static from(iso: string): StubPlainDate {
      plainDateCalls++;
      // TC39 Temporal spec: PlainDate.from rejects UTC 'Z' designator!
      if (/[zZ]$/.test(iso)) {
        throw new RangeError("Temporal.PlainDate.from cannot parse UTC designator Z");
      }
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
      if (!m) throw new RangeError(`Invalid PlainDate: ${iso}`);
      return new StubPlainDate(Number(m[1]), Number(m[2]), Number(m[3]));
    }
  }

  class StubInstant {
    readonly epochMilliseconds: number;
    constructor(ms: number) {
      this.epochMilliseconds = ms;
    }
    toZonedDateTimeISO(tz: string) {
      if (tz !== "UTC") throw new RangeError(`StubInstant only supports UTC, got ${tz}`);
      const d = new Date(this.epochMilliseconds);
      const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
      return {
        dayOfWeek: dow,
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
        hour: d.getUTCHours(),
        minute: d.getUTCMinutes(),
        second: d.getUTCSeconds(),
        toPlainDate: () =>
          new StubPlainDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()),
      };
    }
    since(other: StubInstant) {
      const diffSec = (this.epochMilliseconds - other.epochMilliseconds) / 1000;
      return {
        total({ unit }: { unit: string }) {
          if (unit === "seconds") return diffSec;
          throw new RangeError(`unsupported unit: ${unit}`);
        },
      };
    }
    static from(iso: string): StubInstant {
      instantCalls++;
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) throw new RangeError(`Invalid Instant: ${iso}`);
      return new StubInstant(ms);
    }
    static compare(a: StubInstant, b: StubInstant): number {
      return Math.sign(a.epochMilliseconds - b.epochMilliseconds);
    }
  }

  const nowMs = Date.parse(nowIso);
  const nowDate = new Date(nowMs);
  return {
    Temporal: {
      Instant: StubInstant,
      PlainDate: StubPlainDate,
      Now: {
        instant: () => new StubInstant(nowMs),
        plainDateISO: () =>
          new StubPlainDate(
            nowDate.getUTCFullYear(),
            nowDate.getUTCMonth() + 1,
            nowDate.getUTCDate(),
          ),
        timeZoneId: () => "UTC",
      },
    },
    counts: () => ({ instantCalls, plainDateCalls }),
  };
}

// ---------------------------------------------------------------------------
// 1. <dialog closedby="any"> (#21, #26, #29)
// ---------------------------------------------------------------------------

Deno.test("modern-web dialog-closedby: every modal <dialog> declares closedby='any'", () => {
  const shellHtml = renderShell({ nonce: "n", title: "T", viewer: null, main: "" });
  assertStringIncludes(shellHtml, '<dialog id="confirmDialog" class="confirm-dialog" closedby="any"');

  const listenHtml = renderListenPage({
    nonce: "n",
    userId: "u-1",
    token: "tok",
    subscriber: "Listener",
    feedUrl: "https://example.com/feed/tok",
    episodes: [{
      ...makeEpisode({ id: "ep-1", title: "Episode 1" }),
      audioUrl: "https://example.com/audio/ep-1.wav",
    }],
    offlineEnabled: true,
  });
  assertStringIncludes(
    listenHtml,
    '<dialog id="shareDialog" class="confirm-dialog share-dialog" closedby="any"',
  );
  assertStringIncludes(
    listenHtml,
    '<dialog id="nowPlayingDialog" class="np-sheet" closedby="any"',
  );
});

Deno.test("modern-web dialog-closedby: listen.js wires fallback shim to both shareDialog and nowPlayingDialog", () => {
  const listenJs = assetBody("listen.js") ?? "";
  assertStringIncludes(listenJs, "TODO(baseline/dialog-closedby)");
  assertStringIncludes(listenJs, "attachLightDismissFallback(shareDialogEl)");
  assertStringIncludes(listenJs, "attachLightDismissFallback(npDialog)");

  const fnSrc = extractFunctionSource(listenJs, "function attachLightDismissFallback(");
  const makeDialogStub = () => {
    const clickListeners: Array<(e: { target: unknown; clientX: number; clientY: number }) => void> =
      [];
    const dialog = {
      open: true,
      closedWith: null as string | null,
      addEventListener(type: string, fn: (e: { target: unknown; clientX: number; clientY: number }) => void) {
        if (type === "click") clickListeners.push(fn);
      },
      getBoundingClientRect() {
        return { top: 100, left: 100, width: 200, height: 150, bottom: 250, right: 300 };
      },
      close(val = "") {
        dialog.open = false;
        dialog.closedWith = val;
      },
      fireClick(e: { target: unknown; clientX: number; clientY: number }) {
        for (const fn of clickListeners) fn(e);
      },
      listenerCount: () => clickListeners.length,
    };
    return dialog;
  };

  // Native closedBy supported -> no redundant click listener attached
  const attachNative = new Function(
    "HTMLDialogElement",
    `${fnSrc}\nreturn attachLightDismissFallback;`,
  )({ prototype: { closedBy: "any" } }) as (el: unknown) => void;
  const nativeDialog = makeDialogStub();
  attachNative(nativeDialog);
  assertEquals(nativeDialog.listenerCount(), 0);

  // Non-closedBy engine -> fallback closes on outside click only
  const attachFallback = new Function(
    "HTMLDialogElement",
    `${fnSrc}\nreturn attachLightDismissFallback;`,
  )({ prototype: {} }) as (el: unknown) => void;
  const fallbackDialog = makeDialogStub();
  attachFallback(fallbackDialog);
  assertEquals(fallbackDialog.listenerCount(), 1);

  // Child target click -> stays open
  fallbackDialog.fireClick({ target: {}, clientX: 10, clientY: 10 });
  assertEquals(fallbackDialog.open, true);

  // Inside dialog rect -> stays open
  fallbackDialog.fireClick({ target: fallbackDialog, clientX: 150, clientY: 150 });
  assertEquals(fallbackDialog.open, true);

  // Backdrop click outside dialog rect -> closes with "cancel"
  fallbackDialog.fireClick({ target: fallbackDialog, clientX: 20, clientY: 20 });
  assertEquals(fallbackDialog.open, false);
  assertEquals(fallbackDialog.closedWith, "cancel");
});

// ---------------------------------------------------------------------------
// 2. CSS Anchor Positioning (#22, #27, #30)
// ---------------------------------------------------------------------------

Deno.test("modern-web anchor-positioning: all CSS & JS homes keep anchor rules, fallback order, and top-layer popover", () => {
  assertStringIncludes(TOOLTIP_HTML, 'popover="manual"');

  const listenCss = assetBody("listen.css") ?? "";
  const adminCss = assetBody("admin.css") ?? "";
  const conservative = "position-try-fallbacks: flip-block;";
  const full = "position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;";

  for (const [name, css] of [["shell", SHELL_CSS], ["listen.css", listenCss], ["admin.css", adminCss]] as const) {
    assertStringIncludes(css, "@supports (anchor-name: --tooltip-anchor)", name);
    assertStringIncludes(css, "position-anchor: --tooltip-anchor;", name);
    assertStringIncludes(css, "position-area: bottom span-right;", name);
    assertStringIncludes(css, ":popover-open", name);
    assertStringIncludes(css, "@starting-style", name);
    assertStringIncludes(css, "TODO(baseline/anchor-positioning)", name);
    const first = css.indexOf(conservative);
    const second = css.indexOf(full);
    assert(first !== -1 && second !== -1 && first < second, `${name}: conservative fallback must precede full list`);
  }

  const listenJs = assetBody("listen.js") ?? "";
  for (const [name, js] of [["tooltip-client.js", TOOLTIP_CLIENT], ["listen.js", listenJs]] as const) {
    assertStringIncludes(js, 'CSS.supports("anchor-name", "--a")', name);
    assertStringIncludes(js, "showPopover", name);
    assertStringIncludes(js, "hidePopover", name);
    assertStringIncludes(js, "TODO(baseline/anchor-positioning)", name);
  }
});

// ---------------------------------------------------------------------------
// 3. Container scroll-state queries (#23)
// ---------------------------------------------------------------------------

Deno.test("modern-web container-scroll-state: sticky headers use paint-only @container scroll-state(stuck: top)", () => {
  const shellHtml = renderShell({ nonce: "n", title: "T", viewer: null, main: "" });
  assertStringIncludes(shellHtml, '<div class="site-header-sticky"><header class="site-header">');
  assertStringIncludes(SHELL_CSS, "container-type: scroll-state;");
  assertStringIncludes(SHELL_CSS, "@container site-sticky scroll-state(stuck: top)");

  const listenCss = assetBody("listen.css") ?? "";
  assertStringIncludes(listenCss, "container-type: scroll-state;");
  assertStringIncludes(listenCss, "@container app-sticky scroll-state(stuck: top)");

  for (const [label, css] of [["shell", SHELL_CSS], ["listen", listenCss]] as const) {
    const match = /@container \S+ scroll-state\(stuck: top\) \{[\s\S]*?\n\s*\}/.exec(css);
    assert(match !== null, `${label}: missing stuck container query`);
    assert(
      !/(padding|margin|block-size|inline-size|min-block-size|font-size|line-height|transform)\s*:/
        .test(match[0]),
      `${label}: stuck rules must be paint-only to prevent layout/scroll-anchoring flicker`,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. Temporal.PlainDate (#24, #32)
// ---------------------------------------------------------------------------

Deno.test("modern-web temporal: account page when() handles TC39-strict UTC 'Z' instants via Temporal.Instant -> PlainDate", () => {
  const iso = "2026-09-24T12:30:45.000Z";
  const stub = makeTc39TemporalStub(iso);
  const g = globalThis as { Temporal?: unknown };
  const saved = g.Temporal;

  const renderOnce = () =>
    renderAccountPage({
      nonce: "n",
      user: makeUser(),
      baseUrl: "https://example.com",
      rpId: "example.com",
      sources: [makeSource({ lastPolledAt: iso })],
      credentials: [],
      episodes: [makeEpisode({ createdAt: iso, title: "Temporal Episode" })],
      outdatedCount: 0,
      failedCount: 0,
    });

  let htmlWithTemporal = "";
  let htmlWithoutTemporal = "";
  try {
    g.Temporal = stub.Temporal;
    htmlWithTemporal = renderOnce();
    assert(
      stub.counts().instantCalls >= 2,
      "account.ts when() must parse UTC 'Z' timestamps through Temporal.Instant without throwing in PlainDate.from",
    );

    delete g.Temporal;
    htmlWithoutTemporal = renderOnce();
  } finally {
    if (saved === undefined) delete g.Temporal;
    else g.Temporal = saved;
  }

  assertStringIncludes(htmlWithTemporal, "2026-09-24");
  assertEquals(htmlWithTemporal, htmlWithoutTemporal);
});

Deno.test("modern-web temporal: toRfc2822, listen.js when(), and admin.js ago() agree with and without Temporal", () => {
  const nowIso = "2026-10-04T12:00:00.000Z";
  const stub = makeTc39TemporalStub(nowIso);
  const g = globalThis as { Temporal?: unknown };
  const saved = g.Temporal;

  // 1. rss.ts toRfc2822
  try {
    g.Temporal = stub.Temporal;
    const withT = toRfc2822("2026-09-24T12:30:45.000Z");
    assertEquals(withT, "Thu, 24 Sep 2026 12:30:45 +0000");
    delete g.Temporal;
    const withoutT = toRfc2822("2026-09-24T12:30:45.000Z");
    assertEquals(withT, withoutT);
  } finally {
    if (saved === undefined) delete g.Temporal;
    else g.Temporal = saved;
  }

  // 2. listen.js when()
  const listenJs = assetBody("listen.js") ?? "";
  const whenSrc = extractFunctionSource(listenJs, "const when = (").replace(/^const when = /, "return ") + ";";
  const nowMs = Date.parse(nowIso);
  const FrozenDate = new Proxy(Date, {
    get(target, prop, receiver) {
      if (prop === "now") return () => nowMs;
      return Reflect.get(target, prop, receiver);
    },
  });
  const whenWithT = new Function("Date", "Temporal", whenSrc)(FrozenDate, stub.Temporal) as (
    iso: string,
  ) => string;
  const whenWithoutT = new Function("Date", "Temporal", whenSrc)(FrozenDate, undefined) as (
    iso: string,
  ) => string;

  for (
    const [iso, expected] of [
      ["2026-10-04T09:00:00.000Z", "Today"],
      ["2026-10-03T12:00:00.000Z", "Yesterday"],
      ["2026-10-01T12:00:00.000Z", "3 days ago"],
    ] as const
  ) {
    assertEquals(whenWithT(iso), expected);
    assertEquals(whenWithoutT(iso), expected);
  }

  // 3. admin.js ago()
  const adminJs = assetBody("admin.js") ?? "";
  const agoSrc = extractFunctionSource(adminJs, "function ago(");
  const agoWithT = new Function("Date", "Temporal", `${agoSrc}\nreturn ago;`)(
    FrozenDate,
    stub.Temporal,
  ) as (iso?: string) => string;
  const agoWithoutT = new Function("Date", "Temporal", `${agoSrc}\nreturn ago;`)(
    FrozenDate,
    undefined,
  ) as (iso?: string) => string;

  for (
    const deltaMs of [0, 30_000, 5 * 60_000, 3 * 3_600_000, 5 * 86_400_000]
  ) {
    const iso = new Date(nowMs - deltaMs).toISOString();
    assertEquals(agoWithT(iso), agoWithoutT(iso));
  }

  // Admin page still renders cleanly
  const adminHtml = renderAdminPage({
    nonce: "n",
    publicBaseUrl: "https://example.com",
    adminConfigured: true,
  });
  assertStringIncludes(adminHtml, 'id="confirmDialog"');
});

// ---------------------------------------------------------------------------
// 5. content-visibility: auto (#25, #33)
// ---------------------------------------------------------------------------

Deno.test("modern-web content-visibility: listen.css defers off-screen episodes, queue, and chapters with print override", () => {
  const css = assetBody("listen.css") ?? "";

  const episodeRule = /li\.episode\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? "";
  assertStringIncludes(episodeRule, "content-visibility: auto;");
  assertStringIncludes(episodeRule, "contain-intrinsic-size: auto none auto 92px;");

  const queueRule = /\.np-queue-item\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? "";
  assertStringIncludes(queueRule, "content-visibility: auto;");
  assertStringIncludes(queueRule, "contain-intrinsic-size: auto none auto 56px;");

  const chapterRule = /\.np-chapter-item\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? "";
  assertStringIncludes(chapterRule, "content-visibility: auto;");
  assertStringIncludes(chapterRule, "contain-intrinsic-size: auto none auto 44px;");

  const printBlock = /@media print\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  assertStringIncludes(printBlock, "li.episode");
  assertStringIncludes(printBlock, ".np-queue-item");
  assertStringIncludes(printBlock, ".np-chapter-item");
  assertStringIncludes(printBlock, "content-visibility: visible;");
});

// ---------------------------------------------------------------------------
// 6. Native scrollend event (#28, #31)
// ---------------------------------------------------------------------------

Deno.test("modern-web scrollend: listen.js uses native scrollend with bounded fallback for Read-Along auto-follow", () => {
  const listenJs = assetBody("listen.js") ?? "";
  assertStringIncludes(listenJs, '"onscrollend" in window');
  assertStringIncludes(listenJs, 'npReadBody.addEventListener("scrollend"');
  assertStringIncludes(listenJs, "TODO(baseline/scrollend)");
  assertStringIncludes(listenJs, "clearReadAlongScrollGuard");

  // Behaviorally exercise the shipped Read-Along scrollend + fallback logic:
  // Extract clearReadAlongScrollGuard and updateActiveCue's guard contract directly.
  const clearFnSrc = extractFunctionSource(listenJs, "function clearReadAlongScrollGuard(");
  const updateFnSrc = extractFunctionSource(listenJs, "function updateActiveCue(");

  const listeners = new Map<string, Array<() => void>>();
  let timerId = 0;
  const activeTimers = new Map<number, { fn: () => void; ms: number }>();
  const fakeSetTimeout = (fn: () => void, ms: number) => {
    const id = ++timerId;
    activeTimers.set(id, { fn, ms });
    return id;
  };
  const fakeClearTimeout = (id: number) => {
    activeTimers.delete(id);
  };

  let scrollToCalls = 0;
  let lastScrollTarget = 0;
  const cueEl = {
    dataset: {} as Record<string, string>,
    offsetHeight: 40,
    setAttribute() {},
    removeAttribute() {},
    getBoundingClientRect: () => ({ top: 400 }),
  };
  const npReadBody = {
    scrollTop: 0,
    clientHeight: 200,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: () => cueEl,
    scrollTo({ top }: { top: number; behavior: string }) {
      scrollToCalls++;
      lastScrollTarget = top;
      npReadBody.scrollTop = top;
    },
    addEventListener(type: string, fn: () => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    dispatch(type: string) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };

  const harness = new Function(
    "window",
    "npReadBody",
    "npDialog",
    "setTimeout",
    "clearTimeout",
    `
    let activeCues = [{ start: 0, end: 10, text: "hello" }];
    let activeCueIndex = -1;
    let readAlongAutoFollow = true;
    let readAlongProgrammaticScroll = false;
    let readAlongScrollGuardTimer = null;
    let activeNpTab = "read";
    const supportsScrollEnd = typeof window !== "undefined" && "onscrollend" in window;
    const findActiveCueIndex = () => 0;
    const setReadAlongAutoFollow = (v) => { readAlongAutoFollow = v; };
    ${clearFnSrc}
    ${updateFnSrc}
    npReadBody.addEventListener("scroll", () => {
      if (!readAlongProgrammaticScroll && activeCues.length > 0 && readAlongAutoFollow) {
        setReadAlongAutoFollow(false);
      }
    }, { passive: true });
    npReadBody.addEventListener("scrollend", () => {
      if (readAlongProgrammaticScroll) clearReadAlongScrollGuard();
    }, { passive: true });
    return {
      updateActiveCue,
      state: () => ({ readAlongAutoFollow, readAlongProgrammaticScroll, hasTimer: readAlongScrollGuardTimer !== null }),
    };
    `,
  )(
    { onscrollend: null, matchMedia: () => ({ matches: false }) },
    npReadBody,
    { open: true },
    fakeSetTimeout,
    fakeClearTimeout,
  ) as {
    updateActiveCue: (t: number, force?: boolean) => void;
    state: () => { readAlongAutoFollow: boolean; readAlongProgrammaticScroll: boolean; hasTimer: boolean };
  };

  // Trigger programmatic scroll to active cue
  harness.updateActiveCue(1, true);
  assertEquals(scrollToCalls, 1);
  assert(lastScrollTarget > 0);
  assertEquals(harness.state().readAlongProgrammaticScroll, true);
  assertEquals(harness.state().hasTimer, true);
  assertEquals(activeTimers.size, 1);

  // Programmatic scroll events during animation must NOT pause auto-follow
  npReadBody.dispatch("scroll");
  assertEquals(harness.state().readAlongAutoFollow, true);

  // Native scrollend immediately clears the guard and cancels the fallback timer
  npReadBody.dispatch("scrollend");
  assertEquals(harness.state().readAlongProgrammaticScroll, false);
  assertEquals(harness.state().hasTimer, false);
  assertEquals(activeTimers.size, 0);

  // Subsequent user scroll immediately pauses auto-follow (zero timer latency)
  npReadBody.dispatch("scroll");
  assertEquals(harness.state().readAlongAutoFollow, false);
});
