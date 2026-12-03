import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clientAddress, consumeRate, RateStore, type RateLimitBinding, type RateRule } from "./ratelimit.ts";

const RULE: RateRule = { name: "test", max: 3, windowMs: 60_000, binding: "ODIN_RATE_READ" };

describe("ODIN° rate limits: fixed windows", () => {
  it("allows the budget in one window, refuses the next request, and says when to retry", () => {
    let now = 1_000_000;
    const store = new RateStore(() => now);
    assert.deepEqual(store.consume(RULE, "a"), { ok: true });
    assert.deepEqual(store.consume(RULE, "a"), { ok: true });
    assert.deepEqual(store.consume(RULE, "a"), { ok: true });
    now += 15_000; // 15 seconds into the window
    assert.deepEqual(store.consume(RULE, "a"), { ok: false, retryAfter: 45 });
  });

  it("starts a fresh budget when the window ends", () => {
    let now = 1_000_000;
    const store = new RateStore(() => now);
    for (let i = 0; i < 3; i += 1) store.consume(RULE, "a");
    assert.equal(store.consume(RULE, "a").ok, false);
    now += 60_000;
    assert.deepEqual(store.consume(RULE, "a"), { ok: true });
  });

  it("counts each key and each rule on its own", () => {
    const store = new RateStore(() => 1_000_000);
    for (let i = 0; i < 3; i += 1) store.consume(RULE, "a");
    assert.equal(store.consume(RULE, "a").ok, false);
    assert.equal(store.consume(RULE, "b").ok, true, "another key has its own budget");
    assert.equal(store.consume({ ...RULE, name: "other" }, "a").ok, true, "another rule has its own budget");
  });

  it("keeps the map bounded under a flood of distinct keys", () => {
    const store = new RateStore(() => 1_000_000);
    for (let i = 0; i < 10_500; i += 1) store.consume(RULE, `flood-${i}`);
    // The most recent key is still counted; the store did not grow without bound.
    const internal = (store as unknown as { windows: Map<string, unknown> }).windows;
    assert.ok(internal.size <= 10_000, `size ${internal.size}`);
    assert.equal(store.consume(RULE, "flood-10499").ok, true);
  });
});

describe("ODIN° rate limits: the binding decides when one is configured", () => {
  it("asks the binding with a rule-scoped key and honours its answer", async () => {
    const seen: string[] = [];
    const binding: RateLimitBinding = {
      async limit({ key }) {
        seen.push(key);
        return { success: key !== "test:blocked" };
      },
    };
    assert.deepEqual(await consumeRate(RULE, "fine", { ODIN_RATE_READ: binding }), { ok: true });
    const refused = await consumeRate(RULE, "blocked", { ODIN_RATE_READ: binding });
    assert.equal(refused.ok, false);
    assert.deepEqual(seen, ["test:fine", "test:blocked"]);
  });

  it("fails closed when the binding throws", async () => {
    const binding: RateLimitBinding = {
      async limit() {
        throw new Error("binding offline");
      },
    };
    const decision = await consumeRate(RULE, "a", { ODIN_RATE_READ: binding }, new RateStore(() => 0));
    assert.equal(decision.ok, false);
  });

  it("uses the store when no binding is configured", async () => {
    const store = new RateStore(() => 0);
    for (let i = 0; i < 3; i += 1) assert.equal((await consumeRate(RULE, "a", {}, store)).ok, true);
    assert.equal((await consumeRate(RULE, "a", {}, store)).ok, false);
  });
});

describe("ODIN° rate limits: client address", () => {
  it("reads the address Cloudflare set, and buckets requests without one together", () => {
    const withAddress = new Request("https://odin.test/", { headers: { "cf-connecting-ip": " 203.0.113.9 " } });
    assert.equal(clientAddress(withAddress), "203.0.113.9");
    assert.equal(clientAddress(new Request("https://odin.test/")), "unknown");
  });
});
