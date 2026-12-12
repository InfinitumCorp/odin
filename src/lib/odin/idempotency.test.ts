import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IdempotencyStore, IDEMPOTENCY_MAX_KEYS, IDEMPOTENCY_TTL_MS, readIdempotencyKey, withIdempotency } from "./idempotency.ts";

const KEY = "retry-key-0001";

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://local/api/odin/observations", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer token-a", ...headers },
    body: JSON.stringify(body),
  });
}

let runs = 0;
const work = async () => {
  runs += 1;
  return Response.json({ ok: true, seq: runs }, { status: 200, headers: { "cache-control": "no-store" } });
};

describe("ODIN° idempotency keys", () => {
  it("accepts a well-formed key, takes none as no key, and refuses a malformed one", () => {
    assert.deepEqual(readIdempotencyKey(post({}, {})), { ok: true, key: null });
    assert.deepEqual(readIdempotencyKey(post({}, { "idempotency-key": KEY })), { ok: true, key: KEY });
    assert.equal(readIdempotencyKey(post({}, { "idempotency-key": "short" })).ok, false);
    assert.equal(readIdempotencyKey(post({}, { "idempotency-key": "has spaces in it" })).ok, false);
  });

  it("runs the work once and replays the same answer to a retry with the same body", async () => {
    runs = 0;
    const store = new IdempotencyStore(() => 1_000);
    const first = await withIdempotency(post({ role: "observer", note: "a" }, { "idempotency-key": KEY }), "observations", work, store);
    const second = await withIdempotency(post({ role: "observer", note: "a" }, { "idempotency-key": KEY }), "observations", work, store);
    assert.equal(runs, 1);
    assert.equal(await first.text(), await second.text());
    assert.equal(second.headers.get("idempotent-replayed"), "true");
    assert.equal(second.headers.get("cache-control"), "no-store");
  });

  it("refuses a reused key with a different body, and does not run the work", async () => {
    runs = 0;
    const store = new IdempotencyStore(() => 1_000);
    await withIdempotency(post({ role: "observer", note: "a" }, { "idempotency-key": KEY }), "observations", work, store);
    const other = await withIdempotency(post({ role: "observer", note: "b" }, { "idempotency-key": KEY }), "observations", work, store);
    assert.equal(other.status, 422);
    assert.equal(runs, 1);
  });

  it("keeps keys apart per caller token", async () => {
    runs = 0;
    const store = new IdempotencyStore(() => 1_000);
    await withIdempotency(post({ n: 1 }, { "idempotency-key": KEY }), "observations", work, store);
    await withIdempotency(post({ n: 1 }, { "idempotency-key": KEY, authorization: "Bearer token-b" }), "observations", work, store);
    assert.equal(runs, 2);
  });

  it("does not keep a server error, so a retry runs again", async () => {
    let calls = 0;
    const store = new IdempotencyStore(() => 1_000);
    const failing = async () => {
      calls += 1;
      return Response.json({ ok: false }, { status: 500 });
    };
    await withIdempotency(post({ n: 2 }, { "idempotency-key": KEY }), "observations", failing, store);
    await withIdempotency(post({ n: 2 }, { "idempotency-key": KEY }), "observations", work, store);
    assert.equal(calls, 1);
    assert.equal(store.size, 1);
  });

  it("does not keep a rate-limit refusal, so a retry after retry-after reaches the limiter again", async () => {
    runs = 0;
    let refused = true;
    const store = new IdempotencyStore(() => 1_000);
    const limited = async () =>
      Response.json({ ok: false, error: "Too many requests. Try again later." }, {
        status: 429,
        headers: { "retry-after": "1", "cache-control": "no-store" },
      });
    const first = await withIdempotency(post({ role: "observer", note: "a" }, { "idempotency-key": KEY }), "observations", limited, store);
    assert.equal(first.status, 429);
    assert.equal(store.size, 0);
    // The client waits out `retry-after` and retries with the same key and body.
    refused = false;
    const second = await withIdempotency(post({ role: "observer", note: "a" }, { "idempotency-key": KEY }), "observations", work, store);
    assert.equal(second.status, 200);
    assert.equal(runs, 1);
  });

  it("answers a second request with the same key 409 while the first is still running", async () => {
    const store = new IdempotencyStore(() => 1_000);
    let release!: () => void;
    const slow = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(Response.json({ ok: true }));
      });
    const first = withIdempotency(post({ n: 3 }, { "idempotency-key": KEY }), "observations", slow, store);
    const second = await withIdempotency(post({ n: 3 }, { "idempotency-key": KEY }), "observations", work, store);
    assert.equal(second.status, 409);
    release();
    assert.equal((await first).status, 200);
  });

  it("forgets a key after its time to live, and caps how many it keeps", async () => {
    runs = 0;
    let now = 0;
    const store = new IdempotencyStore(() => now);
    await withIdempotency(post({ n: 4 }, { "idempotency-key": KEY }), "observations", work, store);
    now = IDEMPOTENCY_TTL_MS + 1;
    await withIdempotency(post({ n: 4 }, { "idempotency-key": KEY }), "observations", work, store);
    assert.equal(runs, 2);
    for (let i = 0; i < IDEMPOTENCY_MAX_KEYS + 20; i++) {
      await withIdempotency(post({ n: i }, { "idempotency-key": `burst-key-${i}-xx` }), "observations", work, store);
    }
    assert.ok(store.size <= IDEMPOTENCY_MAX_KEYS);
  });
});
