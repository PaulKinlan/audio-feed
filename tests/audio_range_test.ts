/**
 * Wave M3: HTTP byte-range streaming from R2 on `GET|HEAD /audio/:key+`, the endpoint Apple
 * Podcasts, Overcast and Pocket Casts hammer while scrubbing and resuming.
 *
 * Driven end to end through `createApp` with the REAL `R2BlobStore` over an in-memory bucket that
 * reproduces the R2 binding's observable behaviour — including its UNQUOTED `etag` (R2 exposes the
 * quoted form only as `httpEtag`), which used to reach the `ETag` header verbatim, so a client that
 * echoed it back in `If-Range` never matched and every resumed download restarted from byte 0.
 *
 * Pinned contract:
 *   - `Accept-Ranges: bytes` on 200, 206, 304 and 416.
 *   - `206 Partial Content` with exact `Content-Range` / `Content-Length` and the exact bytes, for
 *     `start-end`, open-ended `start-`, suffix `-n`, end-past-EOF clamping, and a case-insensitive
 *     unit.
 *   - `416` with `Content-Range: bytes *\/size` (and `no-store`) for an unsatisfiable range,
 *     including the zero-length suffix `bytes=-0` that R2's store used to serve as a whole file.
 *   - Ignored (200 full) for an unknown unit, a multi-range set, or a malformed header.
 *   - `HEAD` reports the full size with no body, and ignores `Range` (RFC 9110 §14.2).
 *   - `If-Range` honours the range only on a strong ETag match; `If-None-Match` answers 304.
 */
import { assert, assertEquals } from "@std/assert";
import { createApp } from "../src/app.ts";
import { createHandlers } from "../src/compose.ts";
import { type AppConfig, memoryStores, type Stores } from "../src/config.ts";
import { parseRangeHeader } from "../src/storage/mod.ts";
import {
  R2BlobStore,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
} from "../src/storage/r2.ts";
import {
  httpEtag,
  ifNoneMatchHits,
  ifRangeAllowsPartial,
  strongEtagMatch,
} from "../src/routes/audio.ts";
import { bytes, makeUser } from "./fixtures.ts";

const BASE = "https://audio.example.com";
const config: AppConfig = { port: 8000, publicBaseUrl: BASE, adminToken: "admin-secret" };
const SIZE = 1000;
const BODY = bytes(SIZE);
const KEY = "audio/user-1/direct/ep-range.mp3";
const R2_ETAG = "0123456789abcdef0123456789abcdef"; // R2 binding style: unquoted hex.
const HTTP_ETAG = `"${R2_ETAG}"`;

/** An R2 bucket double with the binding's range + unquoted-etag semantics. */
function fakeR2(): R2BucketLike & { gets: number; heads: number } {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const meta = (key: string, o: { bytes: Uint8Array; contentType: string }): R2ObjectLike => ({
    key,
    size: o.bytes.byteLength,
    etag: R2_ETAG,
    httpMetadata: { contentType: o.contentType },
  });
  const bucket = {
    gets: 0,
    heads: 0,
    put(key: string, value: unknown, options?: { httpMetadata?: { contentType?: string } }) {
      const b = value instanceof Uint8Array ? value : new Uint8Array();
      const o = { bytes: b, contentType: options?.httpMetadata?.contentType ?? "application/octet-stream" };
      objects.set(key, o);
      return Promise.resolve(meta(key, o));
    },
    get(key: string, options?: { range?: { offset?: number; length?: number } }) {
      bucket.gets++;
      const o = objects.get(key);
      if (!o) return Promise.resolve(null);
      const offset = options?.range?.offset ?? 0;
      const end = options?.range?.length !== undefined ? offset + options.range.length : o.bytes.byteLength;
      const slice = o.bytes.slice(offset, end);
      const result: R2ObjectBodyLike = {
        ...meta(key, o),
        body: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(slice);
            c.close();
          },
        }),
        range: options?.range,
      };
      return Promise.resolve(result);
    },
    head(key: string) {
      bucket.heads++;
      const o = objects.get(key);
      return Promise.resolve(o ? meta(key, o) : null);
    },
    delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
      return Promise.resolve();
    },
  };
  return bucket as unknown as R2BucketLike & { gets: number; heads: number };
}

async function app() {
  const stores: Stores = memoryStores();
  const bucket = fakeR2();
  stores.blobs = new R2BlobStore(bucket);
  await stores.metadata.putUser(makeUser({ id: "user-1", status: "approved" }));
  await stores.blobs.put(KEY, BODY, { contentType: "audio/mpeg" });
  const ctx = { config, stores };
  const { fetch } = createApp(ctx, createHandlers(ctx));
  const req = (headers: Record<string, string> = {}, method = "GET") =>
    fetch(new Request(`${BASE}/${KEY}`, { method, headers }));
  return { req, bucket };
}

async function bodyBytes(res: Response): Promise<Uint8Array> {
  return new Uint8Array(await res.arrayBuffer());
}

// -- unit: parsing and validators ----------------------------------------------

Deno.test("M3 range: parseRangeHeader accepts the forms podcast clients send", () => {
  assertEquals(parseRangeHeader("bytes=0-1"), { start: 0, end: 1 });
  assertEquals(parseRangeHeader("bytes=500-"), { start: 500 });
  assertEquals(parseRangeHeader("bytes=-200"), { start: -200 });
  assertEquals(parseRangeHeader("Bytes=0-99"), { start: 0, end: 99 }, "unit is case-insensitive");
  assertEquals(parseRangeHeader("bytes = 10 - 20"), { start: 10, end: 20 }, "optional whitespace");
  assert(Object.is(parseRangeHeader("bytes=-0")?.start, -0), "zero suffix keeps its sign");
});

Deno.test("M3 range: parseRangeHeader ignores what it cannot honour (200 full)", () => {
  assertEquals(parseRangeHeader(null), undefined);
  assertEquals(parseRangeHeader(""), undefined);
  assertEquals(parseRangeHeader("bytes=-"), undefined);
  assertEquals(parseRangeHeader("items=0-1"), undefined);
  assertEquals(parseRangeHeader("bytes=0-1,4-5"), undefined, "multi-range is not supported");
  assertEquals(parseRangeHeader("bytes=a-b"), undefined);
});

Deno.test("M3 range: absurd offsets clamp to MAX_SAFE_INTEGER instead of losing precision", () => {
  assertEquals(parseRangeHeader("bytes=99999999999999999999-"), { start: Number.MAX_SAFE_INTEGER });
});

Deno.test("M3 range: httpEtag quotes R2's bare etag and passes quoted/weak tags through", () => {
  assertEquals(httpEtag(R2_ETAG), HTTP_ETAG);
  assertEquals(httpEtag(HTTP_ETAG), HTTP_ETAG);
  assertEquals(httpEtag('W/"abc"'), 'W/"abc"');
  assertEquals(httpEtag(undefined), undefined);
  assertEquals(httpEtag("  "), undefined);
});

Deno.test("M3 range: If-Range / If-None-Match comparison rules", () => {
  assert(strongEtagMatch('"a"', '"a"'));
  assert(!strongEtagMatch('W/"a"', '"a"'), "weak tags never strongly match");
  assert(ifRangeAllowsPartial(null, HTTP_ETAG), "no If-Range honours the range");
  assert(ifRangeAllowsPartial(HTTP_ETAG, HTTP_ETAG));
  assert(!ifRangeAllowsPartial('"stale"', HTTP_ETAG));
  assert(!ifRangeAllowsPartial(`W/${HTTP_ETAG}`, HTTP_ETAG));
  assert(!ifRangeAllowsPartial("Wed, 21 Oct 2015 07:28:00 GMT", HTTP_ETAG), "dates are unprovable");
  assert(ifNoneMatchHits("*", HTTP_ETAG));
  assert(ifNoneMatchHits(`"x", W/${HTTP_ETAG}`, HTTP_ETAG), "weak comparison over a list");
  assert(!ifNoneMatchHits('"x"', HTTP_ETAG));
  assert(!ifNoneMatchHits(null, HTTP_ETAG));
});

// -- route: HEAD -----------------------------------------------------------------

Deno.test("M3 range: HEAD reports full size, bytes ranges and a quoted ETag, with no body", async () => {
  const { req } = await app();
  const res = await req({}, "HEAD");
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("accept-ranges"), "bytes");
  assertEquals(res.headers.get("content-length"), String(SIZE));
  assertEquals(res.headers.get("content-type"), "audio/mpeg");
  assertEquals(res.headers.get("etag"), HTTP_ETAG);
  assertEquals((await bodyBytes(res)).byteLength, 0);
});

Deno.test("M3 range: HEAD ignores Range and still reports the whole object", async () => {
  const { req } = await app();
  const res = await req({ range: "bytes=0-1" }, "HEAD");
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-length"), String(SIZE));
  assertEquals(res.headers.get("content-range"), null);
});

Deno.test("M3 range: HEAD with a matching If-None-Match is 304", async () => {
  const { req } = await app();
  const res = await req({ "if-none-match": HTTP_ETAG }, "HEAD");
  assertEquals(res.status, 304);
  assertEquals(res.headers.get("etag"), HTTP_ETAG);
});

// -- route: GET 200 / 206 --------------------------------------------------------

Deno.test("M3 range: GET without Range is 200 with the whole object and Accept-Ranges", async () => {
  const { req } = await app();
  const res = await req();
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("accept-ranges"), "bytes");
  assertEquals(res.headers.get("content-length"), String(SIZE));
  assertEquals(res.headers.get("etag"), HTTP_ETAG);
  assertEquals(await bodyBytes(res), BODY);
});

Deno.test("M3 range: Apple's bytes=0-1 probe is a 206 of exactly two bytes", async () => {
  const { req } = await app();
  const res = await req({ range: "bytes=0-1" });
  assertEquals(res.status, 206);
  assertEquals(res.headers.get("accept-ranges"), "bytes");
  assertEquals(res.headers.get("content-range"), `bytes 0-1/${SIZE}`);
  assertEquals(res.headers.get("content-length"), "2");
  assertEquals(await bodyBytes(res), BODY.slice(0, 2));
});

Deno.test("M3 range: a mid-file scrub returns exactly the requested window", async () => {
  const { req } = await app();
  const res = await req({ range: "bytes=300-449" });
  assertEquals(res.status, 206);
  assertEquals(res.headers.get("content-range"), `bytes 300-449/${SIZE}`);
  assertEquals(res.headers.get("content-length"), "150");
  assertEquals(await bodyBytes(res), BODY.slice(300, 450));
});

Deno.test("M3 range: open-ended resume (bytes=N-) streams to the end", async () => {
  const { req } = await app();
  const res = await req({ range: "bytes=900-" });
  assertEquals(res.status, 206);
  assertEquals(res.headers.get("content-range"), `bytes 900-999/${SIZE}`);
  assertEquals(res.headers.get("content-length"), "100");
  assertEquals(await bodyBytes(res), BODY.slice(900));
});

Deno.test("M3 range: suffix range (bytes=-N) returns the last N bytes", async () => {
  const { req } = await app();
  const res = await req({ range: "bytes=-25" });
  assertEquals(res.status, 206);
  assertEquals(res.headers.get("content-range"), `bytes 975-999/${SIZE}`);
  assertEquals(await bodyBytes(res), BODY.slice(975));
});

Deno.test("M3 range: a suffix longer than the object is the whole object as 206", async () => {
  const { req } = await app();
  const res = await req({ range: "bytes=-5000" });
  assertEquals(res.status, 206);
  assertEquals(res.headers.get("content-range"), `bytes 0-999/${SIZE}`);
  assertEquals(res.headers.get("content-length"), String(SIZE));
});

Deno.test("M3 range: an end past EOF is clamped, not refused", async () => {
  const { req } = await app();
  const res = await req({ range: "bytes=990-999999" });
  assertEquals(res.status, 206);
  assertEquals(res.headers.get("content-range"), `bytes 990-999/${SIZE}`);
  assertEquals(await bodyBytes(res), BODY.slice(990));
});

Deno.test("M3 range: the unit is case-insensitive end to end", async () => {
  const { req } = await app();
  const res = await req({ range: "BYTES=0-9" });
  assertEquals(res.status, 206);
  assertEquals(res.headers.get("content-range"), `bytes 0-9/${SIZE}`);
});

// -- route: 416 --------------------------------------------------------------

for (
  const [label, range] of [
    ["start at EOF", `bytes=${SIZE}-`],
    ["start past EOF", "bytes=5000-6000"],
    ["end before start", "bytes=500-100"],
    ["zero-length suffix (bytes=-0)", "bytes=-0"],
    ["absurd start", "bytes=99999999999999999999-"],
  ] as const
) {
  Deno.test(`M3 range: 416 for ${label}`, async () => {
    const { req } = await app();
    const res = await req({ range });
    assertEquals(res.status, 416);
    assertEquals(res.headers.get("content-range"), `bytes */${SIZE}`);
    assertEquals(res.headers.get("accept-ranges"), "bytes");
    assertEquals(res.headers.get("cache-control"), "no-store");
    await res.body?.cancel();
  });
}

// -- route: ignored ranges -------------------------------------------------------

for (
  const [label, range] of [
    ["an unknown unit", "items=0-1"],
    ["a multi-range set", "bytes=0-1,10-20"],
    ["a malformed value", "bytes=x-y"],
  ] as const
) {
  Deno.test(`M3 range: ${label} is ignored and the whole object is served`, async () => {
    const { req } = await app();
    const res = await req({ range });
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-length"), String(SIZE));
    assertEquals((await bodyBytes(res)).byteLength, SIZE);
  });
}

// -- route: conditional requests ----------------------------------------------

Deno.test("M3 range: If-Range with the current ETag honours the range", async () => {
  const { req } = await app();
  const res = await req({ range: "bytes=10-19", "if-range": HTTP_ETAG });
  assertEquals(res.status, 206);
  assertEquals(res.headers.get("content-range"), `bytes 10-19/${SIZE}`);
  assertEquals(await bodyBytes(res), BODY.slice(10, 20));
});

Deno.test("M3 range: If-Range with a stale ETag sends the whole current object", async () => {
  const { req } = await app();
  const res = await req({ range: "bytes=10-19", "if-range": '"stale-etag"' });
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-range"), null);
  assertEquals(await bodyBytes(res), BODY);
});

Deno.test("M3 range: If-Range with a date (unprovable here) sends the whole object", async () => {
  const { req } = await app();
  const res = await req({ range: "bytes=10-19", "if-range": "Wed, 21 Oct 2015 07:28:00 GMT" });
  assertEquals(res.status, 200);
  assertEquals((await bodyBytes(res)).byteLength, SIZE);
});

Deno.test("M3 range: a matching If-None-Match is 304 and reads no object bytes", async () => {
  const { req, bucket } = await app();
  const getsBefore = bucket.gets;
  const res = await req({ "if-none-match": HTTP_ETAG });
  assertEquals(res.status, 304);
  assertEquals(res.headers.get("etag"), HTTP_ETAG);
  assertEquals(res.headers.get("accept-ranges"), "bytes");
  assertEquals(bucket.gets, getsBefore, "a 304 must not open the object body");
});

Deno.test("M3 range: a non-matching If-None-Match still serves the range", async () => {
  const { req } = await app();
  const res = await req({ "if-none-match": '"other"', range: "bytes=0-3" });
  assertEquals(res.status, 206);
  assertEquals(await bodyBytes(res), BODY.slice(0, 4));
});

Deno.test("M3 range: an unconditional GET costs no extra HEAD round trip", async () => {
  const { req, bucket } = await app();
  const headsBefore = bucket.heads;
  const res = await req();
  await res.arrayBuffer();
  assertEquals(bucket.heads, headsBefore, "audio-feed-1rx: whole-object GETs skip head()");
});

Deno.test("M3 range: an unknown key is still a 404, conditional or not", async () => {
  const stores: Stores = memoryStores();
  stores.blobs = new R2BlobStore(fakeR2());
  await stores.metadata.putUser(makeUser({ id: "user-1", status: "approved" }));
  const ctx = { config, stores };
  const { fetch } = createApp(ctx, createHandlers(ctx));
  for (const headers of [{}, { "if-none-match": HTTP_ETAG }, { range: "bytes=0-1", "if-range": HTTP_ETAG }]) {
    const res = await fetch(new Request(`${BASE}/audio/user-1/direct/missing.mp3`, { headers }));
    assertEquals(res.status, 404);
    await res.body?.cancel();
  }
});
