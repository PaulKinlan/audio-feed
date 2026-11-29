/**
 * Wave M3: Pre-TTS Script Inspection / Edit & Re-Synthesize.
 *
 * Pins, in order:
 *   1. The pure rules (`validateScriptEdit`, `buildScriptView`, `applyEpisodeEditPatch`).
 *   2. The routes' auth posture: session, Origin wall, approval gate, OWNER scoping (another
 *      subscriber's episode is a 404, never a leak), in-flight 409, content-type 415, body cap 413.
 *   3. The store transition: the edit lands inside the atomic requeue/retry and survives it, and the
 *      existing workflow trigger fires with `fresh: true`.
 *   4. The synthesis Workflow narrates EXACTLY the edited script (direct and deepdive), honours the
 *      voice override, never re-runs the script generator, and keeps the edit as the transcript.
 *   5. The account page: the editor is XSS-safe (no innerHTML, no inline styles, titles escaped).
 */
import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { type AppContext, createApp } from "../src/app.ts";
import { createHandlers } from "../src/compose.ts";
import { type AppConfig, memoryStores, type Stores } from "../src/config.ts";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.ts";
import {
  buildScriptView,
  cleanScriptText,
  editedScriptBody,
  MAX_SCRIPT_BODY_BYTES,
  MAX_SCRIPT_TOTAL_BYTES,
  MAX_SCRIPT_TURN_CHARS,
  MAX_SCRIPT_TURNS,
  validateScriptEdit,
} from "../src/compose/episode_script.ts";
import { applyEpisodeEditPatch, type Episode, type User } from "../src/types.ts";
import { MemoryBlobStore, MemoryMetadataStore } from "../src/storage/memory.ts";
import { GeminiTtsClient, pcmToWav, uint8ArrayToBase64 } from "../src/tts/gemini.ts";
import { runEpisodeSynthesisWorkflow, type WorkflowStepLike } from "../src/worker/synthesis_workflow.ts";
import type { D1DatabaseLike } from "../src/storage/d1/types.ts";
import { makeArticle, makeEpisode, makeSource, makeUser } from "./fixtures.ts";

const BASE = "https://audio.example.com";
const EVIL = "https://evil.example";
const FIXED_NOW = () => new Date("2026-11-29T12:00:00.000Z");

// -- 1. pure rules ---------------------------------------------------------------

Deno.test("M3 script: validateScriptEdit accepts a direct-mode edit and defaults the speaker", () => {
  const r = validateScriptEdit({ turns: [{ text: "  Hello\r\nworld  " }, { speaker: "Narrator", text: "Two" }] }, {
    mode: "direct",
  }, FIXED_NOW);
  assert(r.ok);
  assertEquals(r.patch.editedScript, {
    turns: [{ speaker: "Narrator", text: "Hello\nworld" }, { speaker: "Narrator", text: "Two" }],
    editedAt: "2026-11-29T12:00:00.000Z",
  });
});

Deno.test("M3 script: validateScriptEdit restricts deepdive speakers to the pipeline pair", () => {
  assert(validateScriptEdit({ turns: [{ speaker: "Alex", text: "a" }, { speaker: "Sam", text: "b" }] }, {
    mode: "deepdive",
  }).ok);
  const bad = validateScriptEdit({ turns: [{ speaker: "Mallory", text: "x" }] }, { mode: "deepdive" });
  assert(!bad.ok);
  assertStringIncludes(bad.error, "Alex, Sam");
  assert(!validateScriptEdit({ turns: [{ text: "no speaker" }] }, { mode: "deepdive" }).ok);
  assert(!validateScriptEdit({ turns: [{ speaker: "Alex", text: "x" }] }, { mode: "direct" }).ok);
});

Deno.test("M3 script: validateScriptEdit enforces shape and size limits", () => {
  const direct = { mode: "direct" as const };
  assert(!validateScriptEdit({}, direct).ok, "an empty body changes nothing");
  assert(!validateScriptEdit({ turns: "text" }, direct).ok);
  assert(!validateScriptEdit({ turns: [] }, direct).ok);
  assert(!validateScriptEdit({ turns: [{ text: "   " }] }, direct).ok, "all-blank is no script");
  assert(!validateScriptEdit({ turns: [42] }, direct).ok);
  assert(!validateScriptEdit({ turns: [{ text: 7 }] }, direct).ok);
  const tooMany = Array.from({ length: MAX_SCRIPT_TURNS + 1 }, () => ({ text: "x" }));
  assert(!validateScriptEdit({ turns: tooMany }, direct).ok);
  assert(!validateScriptEdit({ turns: [{ text: "x".repeat(MAX_SCRIPT_TURN_CHARS + 1) }] }, direct).ok);
  const turnsOverTotal = Array.from(
    { length: Math.ceil(MAX_SCRIPT_TOTAL_BYTES / MAX_SCRIPT_TURN_CHARS) + 1 },
    () => ({ text: "y".repeat(MAX_SCRIPT_TURN_CHARS) }),
  );
  const over = validateScriptEdit({ turns: turnsOverTotal }, direct);
  assert(!over.ok);
  assertStringIncludes(over.error, "bytes");
});

Deno.test("M3 script: blank turns are dropped, control characters are stripped", () => {
  const r = validateScriptEdit({ turns: [{ text: "" }, { text: "a\u0000b\u0007c\u202Ed" }, { text: "\n\n" }] }, {
    mode: "direct",
  });
  assert(r.ok);
  assertEquals(r.patch.editedScript?.turns, [{ speaker: "Narrator", text: "abc\u202Ed" }]);
  assertEquals(cleanScriptText("x\n\n\n\ny"), "x\n\ny");
});

Deno.test("M3 script: narrationStyle and voice are validated and direct-mode only", () => {
  const ok = validateScriptEdit({ narrationStyle: "brief", voice: "Kore" }, { mode: "direct" });
  assert(ok.ok);
  assertEquals(ok.patch, { narrationStyle: "brief", voice: "Kore" });
  const reset = validateScriptEdit({ narrationStyle: null, voice: null, turns: null }, { mode: "direct" });
  assert(reset.ok);
  assertEquals(reset.patch, { narrationStyle: null, voice: null, editedScript: null });
  assert(!validateScriptEdit({ narrationStyle: "podcast" }, { mode: "direct" }).ok);
  assert(!validateScriptEdit({ voice: "Alloy" }, { mode: "direct" }).ok);
  assert(!validateScriptEdit({ voice: "Kore" }, { mode: "deepdive" }).ok);
  assert(!validateScriptEdit({ narrationStyle: "brief" }, { mode: "deepdive" }).ok);
  assert(validateScriptEdit({ voice: null }, { mode: "deepdive" }).ok, "clearing is always allowed");
});

Deno.test("M3 script: applyEpisodeEditPatch sets and clears without touching other fields", () => {
  const ep = makeEpisode({ voice: "Puck", narrationStyle: "brief", title: "Keep" });
  const next = applyEpisodeEditPatch(ep, {
    voice: null,
    narrationStyle: "walkthrough",
    editedScript: { turns: [{ speaker: "Narrator", text: "x" }], editedAt: "t" },
  });
  assertEquals(next.voice, undefined);
  assertFalse("voice" in next);
  assertEquals(next.narrationStyle, "walkthrough");
  assertEquals(next.editedScript?.turns.length, 1);
  assertEquals(next.title, "Keep");
  assertEquals(ep.voice, "Puck", "the input record is not mutated");
  assertEquals(applyEpisodeEditPatch(ep, undefined), ep);
});

Deno.test("M3 script: buildScriptView prefers edited, then transcript/turns, then the article", () => {
  const article = makeArticle({ title: "T", content: "First para.\n\nSecond para." });
  const direct = buildScriptView(makeEpisode({ mode: "direct" }), article);
  assertEquals(direct.source, "article");
  assert(direct.turns.length >= 2);
  assertEquals(direct.turns.at(-1), { speaker: "Narrator", text: "Second para." });
  assertEquals(direct.speakers, ["Narrator"]);
  assert(direct.editable);
  assertEquals(direct.voices.includes("Kore"), true);

  const deep = buildScriptView(
    makeEpisode({ mode: "deepdive", transcript: "Alex: Hi Sam.\n\nSam: Hi Alex!" }),
    null,
  );
  assertEquals(deep.source, "generated");
  assertEquals(deep.turns, [{ speaker: "Alex", text: "Hi Sam." }, { speaker: "Sam", text: "Hi Alex!" }]);
  assertEquals(deep.speakers, ["Alex", "Sam"]);

  const edited = buildScriptView(
    makeEpisode({
      mode: "deepdive",
      transcript: "Alex: old",
      editedScript: { turns: [{ speaker: "Sam", text: "new" }], editedAt: "2026-11-29T00:00:00Z" },
    }),
    null,
  );
  assertEquals(edited.source, "edited");
  assertEquals(edited.editedAt, "2026-11-29T00:00:00Z");
  assertEquals(edited.turns, [{ speaker: "Sam", text: "new" }]);

  const none = buildScriptView(makeEpisode({ mode: "deepdive", status: "pending" }), null);
  assertEquals(none.source, "none");
  assertEquals(none.editable, false);
  assertEquals(none.overLimit, false);
});

Deno.test("M3 script: buildScriptView flags a script a save would refuse", () => {
  const huge = makeArticle({
    content: Array.from({ length: MAX_SCRIPT_TURNS + 5 }, (_, i) => `Para ${i}.`).join("\n\n"),
  });
  assertEquals(buildScriptView(makeEpisode({ mode: "direct" }), huge).overLimit, true);
});

Deno.test("M3 script: editedScriptBody joins turns as paragraphs", () => {
  assertEquals(
    editedScriptBody({ turns: [{ speaker: "Narrator", text: " a " }, { speaker: "Narrator", text: "b" }] }),
    "a\n\nb",
  );
});

// -- 2/3. routes ----------------------------------------------------------------

async function setup(status: User["status"] = "approved") {
  const stores: Stores = memoryStores();
  const config: AppConfig = { port: 8000, publicBaseUrl: BASE, adminToken: "admin-secret" };
  const me = makeUser({ id: "user-1", email: "me@example.com", status });
  const other = makeUser({ id: "user-2", email: "other@example.com" });
  await stores.metadata.putUser(me);
  await stores.metadata.putUser(other);
  await stores.metadata.putSource(makeSource({ id: "src-a", userId: me.id, title: "Src A" }));
  await stores.metadata.putArticle(
    makeArticle({ id: "art-1", userId: me.id, sourceId: "src-a", title: "Art", content: "Para one.\n\nPara two." }),
  );
  const put = (id: string, extra: Partial<Episode> = {}) =>
    stores.metadata.putEpisode(
      makeEpisode({
        id,
        userId: me.id,
        sourceId: "src-a",
        articleId: "art-1",
        audioKey: `audio/user-1/direct/${id}.mp3`,
        contentType: "audio/mpeg",
        ...extra,
      }),
    );
  await put("ep-ready");
  await put("ep-failed", { status: "failed", error: "boom", audioKey: undefined });
  await put("ep-pending", { status: "pending", audioKey: undefined });
  await put("ep-deep", {
    mode: "deepdive",
    audioKey: "audio/user-1/deepdive/ep-deep.mp3",
    transcript: "Alex: Welcome.\n\nSam: Thanks!",
  });
  await stores.metadata.putEpisode(
    makeEpisode({ id: "ep-theirs", userId: other.id, sourceId: "src-b", transcript: "secret words" }),
  );
  const triggered: Array<{ episodeId: string; userId: string; opts: unknown }> = [];
  const ctx: AppContext = {
    config,
    stores,
    triggerSynthesis: (episodeId, userId, opts) => {
      triggered.push({ episodeId, userId, opts });
      return Promise.resolve();
    },
  };
  const { fetch } = createApp(ctx, createHandlers(ctx));
  const cookie = async (userId = me.id) => `${SESSION_COOKIE}=${await createSession(stores.metadata, userId)}`;
  const get = (id: string, headers: Record<string, string> = {}) =>
    fetch(new Request(`${BASE}/api/account/episodes/${id}/script`, { headers }));
  const post = (
    id: string,
    body: unknown,
    opts: { cookie?: string; origin?: string | null; contentType?: string | null } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (opts.contentType !== null) headers["content-type"] = opts.contentType ?? "application/json";
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.origin !== null) headers.origin = opts.origin ?? BASE;
    return fetch(
      new Request(`${BASE}/api/account/episodes/${id}/script`, {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  };
  return { fetch, stores, me, other, cookie, get, post, triggered };
}

Deno.test("M3 script route: GET requires a session", async () => {
  const t = await setup();
  const res = await t.get("ep-ready");
  assertEquals(res.status, 401);
});

Deno.test("M3 script route: GET refuses a cross-site read", async () => {
  const t = await setup();
  const res = await t.get("ep-ready", { cookie: await t.cookie(), "sec-fetch-site": "cross-site" });
  assertEquals(res.status, 403);
  const res2 = await t.get("ep-ready", { cookie: await t.cookie(), origin: EVIL });
  assertEquals(res2.status, 403);
});

Deno.test("M3 script route: GET of another subscriber's episode is a 404 and leaks nothing", async () => {
  const t = await setup();
  const res = await t.get("ep-theirs", { cookie: await t.cookie() });
  assertEquals(res.status, 404);
  const text = await res.text();
  assertFalse(text.includes("secret words"));
});

Deno.test("M3 script route: GET returns the owner's direct script from the article, no-store", async () => {
  const t = await setup();
  const res = await t.get("ep-ready", { cookie: await t.cookie(), "sec-fetch-site": "same-origin" });
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("cache-control"), "no-store");
  const { script } = await res.json();
  assertEquals(script.source, "article");
  assertEquals(script.mode, "direct");
  assertEquals(script.editable, true);
  assertEquals(script.turns.at(-1), { speaker: "Narrator", text: "Para two." });
});

Deno.test("M3 script route: GET returns deepdive dialogue turns", async () => {
  const t = await setup();
  const res = await t.get("ep-deep", { cookie: await t.cookie() });
  const { script } = await res.json();
  assertEquals(script.turns, [{ speaker: "Alex", text: "Welcome." }, { speaker: "Sam", text: "Thanks!" }]);
});

Deno.test("M3 script route: POST requires a session and a same-origin request", async () => {
  const t = await setup();
  assertEquals((await t.post("ep-ready", { turns: [{ text: "x" }] })).status, 401);
  const cookie = await t.cookie();
  assertEquals((await t.post("ep-ready", { turns: [{ text: "x" }] }, { cookie, origin: EVIL })).status, 403);
  assertEquals((await t.post("ep-ready", { turns: [{ text: "x" }] }, { cookie, origin: null })).status, 403);
  assertEquals(t.triggered.length, 0);
  assertEquals((await t.stores.metadata.getEpisode(t.me.id, "ep-ready"))?.status, "ready");
});

Deno.test("M3 script route: POST is approval-gated (TTS spend)", async () => {
  const t = await setup("pending");
  const res = await t.post("ep-ready", { turns: [{ text: "x" }] }, { cookie: await t.cookie() });
  assertEquals(res.status, 403);
  assertEquals(t.triggered.length, 0);
});

Deno.test("M3 script route: POST to another subscriber's episode is a 404 and writes nothing", async () => {
  const t = await setup();
  const res = await t.post("ep-theirs", { turns: [{ text: "pwned" }] }, { cookie: await t.cookie() });
  assertEquals(res.status, 404);
  const theirs = await t.stores.metadata.getEpisode(t.other.id, "ep-theirs");
  assertEquals(theirs?.editedScript, undefined);
  assertEquals(theirs?.status, "ready");
  assertEquals(t.triggered.length, 0);
});

Deno.test("M3 script route: POST while queued or synthesizing is a 409", async () => {
  const t = await setup();
  const res = await t.post("ep-pending", { turns: [{ text: "x" }] }, { cookie: await t.cookie() });
  assertEquals(res.status, 409);
});

Deno.test("M3 script route: POST needs JSON and stays under the body cap", async () => {
  const t = await setup();
  const cookie = await t.cookie();
  assertEquals((await t.post("ep-ready", "turns=x", { cookie, contentType: "text/plain" })).status, 415);
  const big = JSON.stringify({ turns: [{ text: "z".repeat(MAX_SCRIPT_BODY_BYTES + 10) }] });
  assertEquals((await t.post("ep-ready", big, { cookie })).status, 413);
});

Deno.test("M3 script route: POST rejects an invalid script with 400 and writes nothing", async () => {
  const t = await setup();
  const res = await t.post("ep-deep", { turns: [{ speaker: "Eve", text: "x" }] }, { cookie: await t.cookie() });
  assertEquals(res.status, 400);
  assertStringIncludes((await res.json()).error, "speaker");
  assertEquals((await t.stores.metadata.getEpisode(t.me.id, "ep-deep"))?.status, "ready");
});

Deno.test("M3 script route: saving a ready episode's script requeues it atomically and triggers the workflow", async () => {
  const t = await setup();
  const res = await t.post("ep-ready", {
    turns: [{ text: "My own words." }, { text: "<script>alert(1)</script>" }],
    voice: "Kore",
    narrationStyle: "brief",
  }, { cookie: await t.cookie() });
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("cache-control"), "no-store");
  const json = await res.json();
  assertEquals(json.queued, 1);
  assertEquals(json.script.source, "edited");

  const ep = await t.stores.metadata.getEpisode(t.me.id, "ep-ready");
  assertEquals(ep?.status, "pending");
  assertEquals(ep?.regenerating, true, "the old audio keeps publishing until the new render lands");
  assertEquals(ep?.audioKey, "audio/user-1/direct/ep-ready.mp3");
  assertEquals(ep?.voice, "Kore");
  assertEquals(ep?.narrationStyle, "brief");
  assertEquals(ep?.editedScript?.turns, [
    { speaker: "Narrator", text: "My own words." },
    { speaker: "Narrator", text: "<script>alert(1)</script>" },
  ], "stored as inert text; the UI renders it via .value");
  assertEquals(t.triggered, [{ episodeId: "ep-ready", userId: "user-1", opts: { fresh: true } }]);

  // A second save while it is queued is refused rather than double-billed.
  const again = await t.post("ep-ready", { turns: [{ text: "x" }] }, { cookie: await t.cookie() });
  assertEquals(again.status, 409);
  assertEquals(t.triggered.length, 1);
});

Deno.test("M3 script route: saving a failed episode retries it without marking it publishable", async () => {
  const t = await setup();
  const res = await t.post("ep-failed", { turns: [{ text: "Fixed text." }] }, { cookie: await t.cookie() });
  assertEquals(res.status, 200);
  const ep = await t.stores.metadata.getEpisode(t.me.id, "ep-failed");
  assertEquals(ep?.status, "pending");
  assertEquals(ep?.regenerating, undefined);
  assertEquals(ep?.error, undefined);
  assertEquals(ep?.editedScript?.turns, [{ speaker: "Narrator", text: "Fixed text." }]);
  assertEquals(t.triggered.length, 1);
});

Deno.test("M3 script route: turns:null resets an edited script back to the generated one", async () => {
  const t = await setup();
  await t.stores.metadata.putEpisode({
    ...(await t.stores.metadata.getEpisode(t.me.id, "ep-deep"))!,
    editedScript: { turns: [{ speaker: "Alex", text: "edited" }], editedAt: "2026-11-01T00:00:00Z" },
  });
  const before = await (await t.get("ep-deep", { cookie: await t.cookie() })).json();
  assertEquals(before.script.source, "edited");
  const res = await t.post("ep-deep", { turns: null }, { cookie: await t.cookie() });
  assertEquals(res.status, 200);
  const ep = await t.stores.metadata.getEpisode(t.me.id, "ep-deep");
  assertEquals(ep?.editedScript, undefined);
  assertEquals(ep?.status, "pending");
});

Deno.test("M3 script route: a trigger failure does not lose the queued edit", async () => {
  const t = await setup();
  const ctx: AppContext = {
    config: { port: 8000, publicBaseUrl: BASE, adminToken: "x" },
    stores: t.stores,
    triggerSynthesis: () => Promise.reject(new Error("workflow binding down")),
  };
  const { fetch } = createApp(ctx, createHandlers(ctx));
  const res = await fetch(
    new Request(`${BASE}/api/account/episodes/ep-ready/script`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: await t.cookie() },
      body: JSON.stringify({ turns: [{ text: "Still queued." }] }),
    }),
  );
  assertEquals(res.status, 200);
  const ep = await t.stores.metadata.getEpisode(t.me.id, "ep-ready");
  assertEquals(ep?.status, "pending", "the cron fallback will still pick it up");
  assertEquals(ep?.editedScript?.turns[0]?.text, "Still queued.");
});

Deno.test("M3 script store: the edit survives retry/requeue resets that clear worker checkpoints", async () => {
  const store = new MemoryMetadataStore();
  await store.putEpisode(makeEpisode({ id: "e1", status: "ready", scriptTurns: [{ speaker: "Alex", text: "old" }] }));
  const queued = await store.requeueEpisode("user-1", "e1", {
    editedScript: { turns: [{ speaker: "Narrator", text: "keep" }], editedAt: "t" },
  });
  assertEquals(queued?.scriptTurns, undefined, "worker checkpoint is cleared as before");
  assertEquals(queued?.editedScript?.turns[0]?.text, "keep");
  // A later plain requeue (e.g. "Regenerate outdated") keeps the subscriber's text.
  await store.putEpisode({ ...queued!, status: "ready", regenerating: undefined });
  const again = await store.requeueEpisode("user-1", "e1");
  assertEquals(again?.editedScript?.turns[0]?.text, "keep");
});

// -- 4. workflow narrates the edit -------------------------------------------------

function fakeStep(): WorkflowStepLike {
  return {
    async do<T>(_name: string, a: unknown, b?: () => Promise<T>): Promise<T> {
      const fn = (typeof a === "function" ? a : b) as () => Promise<T>;
      return await fn();
    },
    sleepUntil: () => Promise.resolve(),
  } as WorkflowStepLike;
}

function capturingTts(): { client: GeminiTtsClient; bodies: string[] } {
  const bodies: string[] = [];
  const pcm = new Uint8Array(24_000 * 2).fill(1);
  const wav = pcmToWav(pcm, { sampleRate: 24_000, numChannels: 1, bitsPerSample: 16 });
  const client = new GeminiTtsClient({
    apiKey: "test-key",
    fetchFn: async (_url, init) => {
      bodies.push(String((init as RequestInit | undefined)?.body ?? ""));
      return new Response(
        JSON.stringify({
          candidates: [{
            finishReason: "STOP",
            content: { parts: [{ inlineData: { mimeType: "audio/wav", data: uint8ArrayToBase64(wav) } }] },
          }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  return { client, bodies };
}

const workflowEnv = {
  DB: {} as unknown as D1DatabaseLike,
  GEMINI_API_KEY: "test-key",
  PUBLIC_BASE_URL: BASE,
};

Deno.test("M3 script workflow: direct mode narrates exactly the edited text with the voice override", async () => {
  const metadata = new MemoryMetadataStore();
  const blobs = new MemoryBlobStore();
  await metadata.putUser(makeUser({ id: "u1", status: "approved" }));
  await metadata.putSource(makeSource({ id: "inbox", userId: "u1", voice: "Puck" }));
  await metadata.putArticle(makeArticle({
    id: "a1",
    userId: "u1",
    sourceId: "inbox",
    title: "Original Title",
    content: "ORIGINAL ARTICLE BODY that must not be read.",
  }));
  await metadata.putEpisode(makeEpisode({
    id: "ep-ed",
    userId: "u1",
    sourceId: "inbox",
    articleId: "a1",
    status: "pending",
    mode: "direct",
    audioKey: undefined,
    voice: "Kore",
    narrationStyle: "brief",
    editedScript: {
      turns: [{ speaker: "Narrator", text: "EDITED LINE ONE." }, { speaker: "Narrator", text: "EDITED LINE TWO." }],
      editedAt: "2026-11-29T00:00:00Z",
    },
  }));
  const { client, bodies } = capturingTts();
  const styleCalls: unknown[] = [];
  const result = await runEpisodeSynthesisWorkflow(
    workflowEnv,
    { payload: { episodeId: "ep-ed", userId: "u1" }, instanceId: "inst-ed" },
    fakeStep(),
    {
      metadata,
      blobs,
      ttsClient: client,
      scriptGenerator: null,
      styleFetchFn: (...args: unknown[]) => {
        styleCalls.push(args);
        return Promise.reject(new Error("the brief LLM must not run for an edited script"));
      },
    },
  );
  assertEquals(result.status, "ready");
  const sent = bodies.join("\n");
  assertStringIncludes(sent, "EDITED LINE ONE.");
  assertStringIncludes(sent, "EDITED LINE TWO.");
  assertFalse(sent.includes("ORIGINAL ARTICLE BODY"), "the article is not narrated");
  assertFalse(sent.includes("Original Title"), "no generated intro is prepended");
  assertStringIncludes(sent, "Kore", "the episode voice override wins over the source voice");
  assertFalse(sent.includes('"Puck"'));
  assertEquals(styleCalls.length, 0);

  const ep = await metadata.getEpisode("u1", "ep-ed");
  assertEquals(ep?.status, "ready");
  assertEquals(ep?.transcript, "EDITED LINE ONE.\n\nEDITED LINE TWO.");
  assertEquals(ep?.editedScript?.turns.length, 2, "the edit persists past completion");
});

Deno.test("M3 script workflow: deepdive narrates the edited dialogue and never calls the script generator", async () => {
  const metadata = new MemoryMetadataStore();
  const blobs = new MemoryBlobStore();
  await metadata.putUser(makeUser({ id: "u1", status: "approved" }));
  await metadata.putSource(makeSource({ id: "inbox", userId: "u1" }));
  await metadata.putArticle(makeArticle({ id: "a1", userId: "u1", sourceId: "inbox", content: "Body." }));
  await metadata.putEpisode(makeEpisode({
    id: "ep-dd",
    userId: "u1",
    sourceId: "inbox",
    articleId: "a1",
    status: "pending",
    mode: "deepdive",
    audioKey: undefined,
    scriptTurns: [{ speaker: "Alex", text: "STALE CHECKPOINT" }],
    editedScript: {
      turns: [{ speaker: "Sam", text: "EDITED QUESTION?" }, { speaker: "Alex", text: "EDITED ANSWER." }],
      editedAt: "2026-11-29T00:00:00Z",
    },
  }));
  const { client, bodies } = capturingTts();
  let generatorCalls = 0;
  const result = await runEpisodeSynthesisWorkflow(
    workflowEnv,
    { payload: { episodeId: "ep-dd", userId: "u1" }, instanceId: "inst-dd" },
    fakeStep(),
    {
      metadata,
      blobs,
      ttsClient: client,
      scriptGenerator: () => {
        generatorCalls++;
        return Promise.resolve({ turns: [{ speaker: "Alex", text: "GENERATED" }] });
      },
    },
  );
  assertEquals(result.status, "ready");
  assertEquals(generatorCalls, 0);
  const sent = bodies.join("\n");
  assertStringIncludes(sent, "EDITED QUESTION?");
  assertStringIncludes(sent, "EDITED ANSWER.");
  assertFalse(sent.includes("STALE CHECKPOINT"));
  assertFalse(sent.includes("GENERATED"));
  const ep = await metadata.getEpisode("u1", "ep-dd");
  assertEquals(ep?.transcript, "Sam: EDITED QUESTION?\n\nAlex: EDITED ANSWER.");
});

// -- 5. account page -------------------------------------------------------------

Deno.test("M3 script UI: the account page renders an XSS-safe editor and escaped Script buttons", async () => {
  const t = await setup();
  await t.stores.metadata.putEpisode(makeEpisode({
    id: "ep-xss",
    userId: t.me.id,
    sourceId: "src-a",
    title: `"><img src=x onerror=alert(1)>`,
    audioKey: "audio/user-1/direct/ep-xss.mp3",
  }));
  const res = await t.fetch(new Request(`${BASE}/account?limit=50`, { headers: { cookie: await t.cookie() } }));
  assertEquals(res.status, 200);
  const html = await res.text();
  assertStringIncludes(html, `<dialog id="scriptDialog"`);
  assertStringIncludes(html, `data-edit-script="ep-ready"`);
  assertStringIncludes(html, `data-edit-script="ep-failed"`);
  assertFalse(html.includes(`data-edit-script="ep-pending"`), "no editor for in-flight episodes");
  assertFalse(html.includes(`<img src=x onerror=alert(1)>`), "titles are escaped");
  assertStringIncludes(html, "&lt;img src=x onerror=alert(1)&gt;");

  const scriptStart = html.indexOf("Wave M3 — Pre-TTS script inspection");
  assert(scriptStart > 0, "the editor client ships on the page");
  const client = html.slice(scriptStart, html.indexOf("</script>", scriptStart));
  assertFalse(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=|document\.write/.test(client));
  assertStringIncludes(client, "ta.value = turn.text");
  const dialog = html.slice(html.indexOf(`<dialog id="scriptDialog"`), html.indexOf("</dialog>", html.indexOf(`<dialog id="scriptDialog"`)));
  assertFalse(/\sstyle=/.test(dialog), "no inline styles under the nonce CSP");
});

Deno.test("M3 script UI: an unapproved account gets no editor", async () => {
  const t = await setup("pending");
  const res = await t.fetch(new Request(`${BASE}/account`, { headers: { cookie: await t.cookie() } }));
  const html = await res.text();
  assertFalse(html.includes(`<dialog id="scriptDialog"`));
  assertFalse(html.includes("data-edit-script="));
});
