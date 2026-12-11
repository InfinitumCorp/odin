import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { clearCumulusIdKeyCache } from "./cumulus-id.ts";
import { handleOdinRequest, type OdinHttpEnv } from "./http.ts";

const ISSUER = "https://id.example.test/realms/cumulus";
const CLIENT = "odin-exercise-client";
const NOW = Date.parse("2026-12-03T12:00:00Z");
const ANALYST_SUB = "sub-analyst-0001";
const COMMANDER_SUB = "sub-commander-0001";
const OBSERVER_SUB = "sub-observer-0001";

const ENV: OdinHttpEnv = {
  CUMULUS_ID_CLIENT_ID: CLIENT,
  CUMULUS_ID_ISSUER: ISSUER,
  ODIN_ANALYST_SUBS: ANALYST_SUB,
  ODIN_COMMANDER_SUBS: COMMANDER_SUB,
};

const b64url = (bytes: Uint8Array | string) => {
  const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let text = "";
  for (const byte of raw) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
const otherPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);

async function mint(
  claims: Record<string, unknown> = {},
  options: { alg?: string; key?: CryptoKey } = {},
): Promise<string> {
  const header = b64url(JSON.stringify({ alg: options.alg ?? "ES256", kid: "k1", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      iss: ISSUER,
      aud: CLIENT,
      sub: OBSERVER_SUB,
      iat: NOW / 1000,
      exp: NOW / 1000 + 300,
      preferred_username: "lantern-test",
      ...claims,
    }),
  );
  const data = new TextEncoder().encode(`${header}.${payload}`);
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, options.key ?? keyPair.privateKey, data),
  );
  return `${header}.${payload}.${b64url(sig)}`;
}

let keyFetches = 0;
const jwksFetch = async () => {
  keyFetches += 1;
  return Response.json({ keys: [{ kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y, kid: "k1", alg: "ES256", use: "sig" }] });
};

function call(path: string, init: { method?: string; token?: string; body?: unknown; env?: OdinHttpEnv } = {}) {
  const headers: Record<string, string> = {};
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const [route = "", query = ""] = path.split("?");
  return handleOdinRequest(
    new Request(`http://local/api/odin/${route}${query ? `?${query}` : ""}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    route,
    { env: init.env ?? ENV, cid: { fetch: jwksFetch as typeof fetch, now: () => NOW } },
  );
}

describe("ODIN° HTTP API sign-in", () => {
  beforeEach(() => {
    clearCumulusIdKeyCache();
    keyFetches = 0;
  });

  it("keeps health public and publishes the ledger root", async () => {
    const res = await call("health");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; auth: string; ledger: { root: string } };
    assert.equal(body.ok, true);
    assert.equal(body.auth, "Cumulus ID");
    assert.match(body.ledger.root, /^[0-9a-f]{64}$/);
  });

  it("asks for a Cumulus ID session before any picture", async () => {
    const res = await call("picture?role=observer");
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), "Bearer");
  });

  it("refuses every role-bearing route when Cumulus ID is not configured", async () => {
    const res = await call("picture?role=observer", { token: await mint(), env: {} });
    assert.equal(res.status, 503);
  });

  it("rejects a token signed by a key that is not the issuer's", async () => {
    const forged = await mint({}, { key: otherPair.privateKey });
    assert.equal((await call("picture?role=observer", { token: forged })).status, 401);
  });

  it("rejects an expired token, a wrong audience, a wrong issuer and an unsigned algorithm", async () => {
    assert.equal((await call("picture?role=observer", { token: await mint({ exp: NOW / 1000 - 3600 }) })).status, 401);
    assert.equal((await call("picture?role=observer", { token: await mint({ aud: "someone-else" }) })).status, 401);
    // Issued to our client (azp) but addressed to another audience: refused.
    assert.equal((await call("picture?role=observer", { token: await mint({ aud: "someone-else", azp: CLIENT }) })).status, 401);
    assert.equal((await call("picture?role=observer", { token: await mint({ iss: "https://evil.example" }) })).status, 401);
    assert.equal((await call("picture?role=observer", { token: await mint({}, { alg: "none" }) })).status, 401);
  });

  it("lets a verified observer read the observer picture and no higher", async () => {
    const token = await mint();
    const ok = await call("picture?role=observer", { token });
    assert.equal(ok.status, 200);
    const denied = await call("picture?role=commander", { token });
    assert.equal(denied.status, 403);
  });

  it("never raises a clearance from the request: an analyst cannot decide a course", async () => {
    const token = await mint({ sub: ANALYST_SUB });
    const res = await call("decisions", {
      method: "POST",
      token,
      body: { role: "commander", courseId: "course-1", decision: "approve" },
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /commander/);
  });

  it("lets the granted commander reach the service and gets its own answer", async () => {
    const token = await mint({ sub: COMMANDER_SUB });
    const res = await call("decisions", {
      method: "POST",
      token,
      body: { role: "commander", courseId: "no-such-course", decision: "approve" },
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /not on the picture/);
  });

  it("reports the granted clearance on the session route", async () => {
    const res = await call("session", { token: await mint({ sub: ANALYST_SUB, preferred_username: "analyst-x" }) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, username: "analyst-x", grant: "analyst" });
  });

  it("caches the issuer keys between requests", async () => {
    const token = await mint();
    await call("picture?role=observer", { token });
    await call("picture?role=observer", { token });
    assert.equal(keyFetches, 1);
  });

  it("gives a bad role a 400, not a clearance error", async () => {
    const res = await call("picture?role=admiral", { token: await mint() });
    assert.equal(res.status, 400);
  });

  it("refuses an oversized body with 413 before it reads the question", async () => {
    const token = await mint({ sub: COMMANDER_SUB });
    const res = await call("ask", {
      method: "POST",
      token,
      body: { role: "commander", question: "x".repeat(20 * 1024) },
    });
    assert.equal(res.status, 413);
  });

  it("accepts the bearer scheme in any case, and still refuses a token with no scheme", async () => {
    const token = await mint({ sub: OBSERVER_SUB });
    const lower = await handleOdinRequest(
      new Request("http://local/api/odin/session", { headers: { authorization: `bearer ${token}` } }),
      "session",
      { env: ENV, cid: { fetch: jwksFetch as typeof fetch, now: () => NOW } },
    );
    assert.equal(lower.status, 200);
    const bare = await handleOdinRequest(
      new Request("http://local/api/odin/session", { headers: { authorization: token } }),
      "session",
      { env: ENV, cid: { fetch: jwksFetch as typeof fetch, now: () => NOW } },
    );
    assert.equal(bare.status, 401);
  });

  it("refuses an access token from the same issuer, and accepts an ID token", async () => {
    const access = await call("picture?role=observer", { token: await mint({ typ: "Bearer" }) });
    assert.equal(access.status, 401);
    const id = await call("picture?role=observer", { token: await mint({ typ: "ID" }) });
    assert.equal(id.status, 200);
  });

  it("refuses a token issued in the future", async () => {
    const res = await call("picture?role=observer", { token: await mint({ iat: NOW / 1000 + 3600 }) });
    assert.equal(res.status, 401);
  });

  it("answers a token that is not base64 or not JSON with 401, not 503", async () => {
    assert.equal((await call("picture?role=observer", { token: "a.b.c" })).status, 401);
    assert.equal((await call("picture?role=observer", { token: "abcde.fghij.klmno" })).status, 401);
    assert.equal((await call("picture?role=observer", { token: `${b64url("not json")}.x.y` })).status, 401);
  });

  it("refuses an observer's write routes with 403 and nothing is sent or tasked", async () => {
    const observer = await mint({ sub: OBSERVER_SUB });
    const traffic = await call("traffic", {
      method: "POST",
      token: observer,
      body: { role: "observer", to: "Harbor Civil", body: "hello" },
    });
    assert.equal(traffic.status, 403);
    const task = await call("tasks", {
      method: "POST",
      token: observer,
      body: { role: "observer", taskId: "task-1", status: "done" },
    });
    assert.equal(task.status, 403);
    const decision = await call("decisions", {
      method: "POST",
      token: observer,
      body: { role: "observer", courseId: "course-1", decision: "approve" },
    });
    assert.equal(decision.status, 403);
  });

  it("refuses an analyst's course decision, and a commander's decision on a course that is not there", async () => {
    const analyst = await mint({ sub: ANALYST_SUB });
    const refused = await call("decisions", {
      method: "POST",
      token: analyst,
      body: { role: "analyst", courseId: "course-1", decision: "approve" },
    });
    assert.equal(refused.status, 403);
    const commander = await mint({ sub: COMMANDER_SUB });
    const missing = await call("decisions", {
      method: "POST",
      token: commander,
      body: { role: "commander", courseId: "course-does-not-exist", decision: "approve" },
    });
    assert.equal(missing.status, 403);
  });

  it("answers a request body that is not JSON, or a route that does not exist, without reaching the service", async () => {
    const token = await mint({ sub: COMMANDER_SUB });
    const notJson = await call("ask", { method: "POST", token, body: undefined });
    assert.equal(notJson.status, 400);
    const unknown = await call("nope", { method: "POST", token, body: { role: "commander" } });
    assert.equal(unknown.status, 404);
  });
});

describe("ODIN° HTTP methods and the issuer's keys", () => {
  beforeEach(() => {
    clearCumulusIdKeyCache();
    keyFetches = 0;
  });

  it("answers a known route with the wrong method 405 and names the allowed one", async () => {
    const token = await mint({ sub: COMMANDER_SUB });
    const wrongGet = await call("ask", { method: "GET", token });
    assert.equal(wrongGet.status, 405);
    assert.equal(wrongGet.headers.get("allow"), "POST");
    const wrongPost = await call("picture?role=observer", { method: "POST", token, body: {} });
    assert.equal(wrongPost.status, 405);
    assert.equal(wrongPost.headers.get("allow"), "GET");
  });

  it("answers health to any method other than GET with 405, before any sign-in challenge", async () => {
    const res = await call("health", { method: "POST", body: {} });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET");
    const get = await call("health", { method: "GET" });
    assert.equal(get.status, 200);
  });

  it("keeps 404 for a route that does not exist, whatever the method", async () => {
    const token = await mint({ sub: COMMANDER_SUB });
    const res = await call("nope", { method: "PUT", token });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("allow"), null);
  });

  it("answers 503 when the issuer's key set is not served, not 401", async () => {
    const token = await mint({ sub: OBSERVER_SUB });
    const down = await handleOdinRequest(
      new Request("http://local/api/odin/picture?role=observer", { headers: { authorization: `Bearer ${token}` } }),
      "picture",
      { env: ENV, cid: { fetch: (async () => new Response("no", { status: 500 })) as typeof fetch, now: () => NOW } },
    );
    assert.equal(down.status, 503);
  });

  it("refuses a key set larger than the cap, with 503, and does not parse it", async () => {
    const token = await mint({ sub: OBSERVER_SUB });
    const huge = JSON.stringify({ keys: [], padding: "x".repeat(70 * 1024) });
    const res = await handleOdinRequest(
      new Request("http://local/api/odin/picture?role=observer", { headers: { authorization: `Bearer ${token}` } }),
      "picture",
      { env: ENV, cid: { fetch: (async () => new Response(huge)) as typeof fetch, now: () => NOW } },
    );
    assert.equal(res.status, 503);
  });
});

describe("ODIN° request body cap", () => {
  it("cuts off a chunked body past the cap without reading the whole stream", async () => {
    const token = await mint({ sub: COMMANDER_SUB });
    const chunk = new Uint8Array(4096).fill(0x61);
    let pulled = 0;
    // An endless body with no Content-Length: the server must stop reading, not buffer it.
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 10_000) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const res = await handleOdinRequest(
      new Request("http://local/api/odin/ask", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: endless,
        duplex: "half",
      } as RequestInit),
      "ask",
      { env: ENV, cid: { fetch: jwksFetch as typeof fetch, now: () => NOW } },
    );
    assert.equal(res.status, 413);
    assert.ok(pulled < 20, `read ${pulled} chunks; the cap is about 4 chunks`);
  });
});

describe("ODIN° unknown routes", () => {
  beforeEach(() => {
    clearCumulusIdKeyCache();
    keyFetches = 0;
  });

  it("answers an unknown route 404 without asking for a Cumulus ID, and a known one still needs it", async () => {
    const unknown = await call("nope");
    assert.equal(unknown.status, 404);
    const unknownPost = await call("nope", { method: "POST", body: {} });
    assert.equal(unknownPost.status, 404);
    const known = await call("picture?role=observer");
    assert.equal(known.status, 401);
  });
});

describe("ODIN° ledger paging", () => {
  beforeEach(() => {
    clearCumulusIdKeyCache();
    keyFetches = 0;
  });

  it("returns the whole ledger when no limit is asked for, and pages it when one is", async () => {
    const token = await mint({ sub: COMMANDER_SUB });
    const full = await call("ledger?role=commander", { token });
    assert.equal(full.status, 200);
    const all = ((await full.json()) as { entries: Array<{ seq: number }> }).entries;
    assert.ok(all.length >= 3, "the seeded exercise has several entries");
    assert.equal(all.length, [...new Set(all.map((e) => e.seq))].length);

    const first = await call("ledger?role=commander&limit=2", { token });
    const page1 = (await first.json()) as { entries: Array<{ seq: number }>; next: number | null };
    assert.deepEqual(page1.entries.map((e) => e.seq), all.slice(0, 2).map((e) => e.seq));
    assert.equal(page1.next, all[1]!.seq);

    const second = await call(`ledger?role=commander&limit=2&after=${page1.next}`, { token });
    const page2 = (await second.json()) as { entries: Array<{ seq: number }>; next: number | null };
    assert.deepEqual(page2.entries.map((e) => e.seq), all.slice(2, 4).map((e) => e.seq));
    assert.ok(page2.entries.every((e) => e.seq > page1.next!));
  });

  it("gives null for next when the page ends exactly at the end of the ledger", async () => {
    const token = await mint({ sub: COMMANDER_SUB });
    const full = await call("ledger?role=commander", { token });
    const total = ((await full.json()) as { entries: unknown[] }).entries.length;
    const exact = await call(`ledger?role=commander&limit=${total}`, { token });
    const exactBody = (await exact.json()) as { entries: unknown[]; next: unknown };
    assert.equal(exactBody.entries.length, total);
    assert.equal(exactBody.next, null, "a full last page is the last page");
    const short = await call(`ledger?role=commander&limit=${total - 1}`, { token });
    const shortBody = (await short.json()) as { entries: Array<{ seq: number }>; next: number | null };
    assert.equal(shortBody.next, shortBody.entries[shortBody.entries.length - 1]!.seq);
  });

  it("gives null for next on the last page, and refuses a bad page request with 400", async () => {
    const token = await mint({ sub: COMMANDER_SUB });
    const huge = await call("ledger?role=commander&limit=500&after=999999", { token });
    const empty = (await huge.json()) as { entries: unknown[]; next: unknown };
    assert.equal(huge.status, 200);
    assert.equal(empty.entries.length, 0);
    assert.equal(empty.next, null);
    for (const query of ["limit=0", "limit=501", "limit=abc", "after=-5", "after=x", "after=", "after=%20", "after=1e3", "limit="]) {
      const res = await call(`ledger?role=commander&${query}`, { token });
      assert.equal(res.status, 400, query);
    }
  });
});

describe("ODIN° HTTP response headers", () => {
  it("tells caches and browsers to keep exercise answers, including the health answer, to themselves", async () => {
    const res = await call("health");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  });
});

describe("ODIN° session and feeds routes", () => {
  beforeEach(() => {
    clearCumulusIdKeyCache();
    keyFetches = 0;
  });

  it("answers the session with the verified grant and username, and no subject", async () => {
    const res = await call("session", { token: await mint({ sub: COMMANDER_SUB, preferred_username: "cmdr-test" }) });
    assert.equal(res.status, 200);
    const body = (await res.text());
    assert.deepEqual(JSON.parse(body), { ok: true, username: "cmdr-test", grant: "commander" });
    assert.ok(!body.includes(COMMANDER_SUB), "the subject is not echoed back");
  });

  it("answers the session as an observer for a signed-in subject with no grant", async () => {
    const res = await call("session", { token: await mint() });
    const body = (await res.json()) as { grant: string; username: string | null };
    assert.equal(body.grant, "observer");
    assert.equal(body.username, "lantern-test");
  });

  it("refuses the session without a Cumulus ID token", async () => {
    assert.equal((await call("session")).status, 401);
  });

  it("serves the feeds to a session at or below the requested clearance, and never the subject", async () => {
    const token = await mint({ sub: OBSERVER_SUB });
    const ok = await call("feeds?role=observer", { token });
    assert.equal(ok.status, 200);
    const text = await ok.text();
    const body = JSON.parse(text) as { sources: unknown[]; objects: unknown[]; entities: unknown[]; launches: unknown[] };
    assert.equal(body.sources.length, 3);
    assert.ok(Array.isArray(body.objects) && Array.isArray(body.entities));
    assert.equal(body.launches.length, 1);
    assert.ok(!text.includes(OBSERVER_SUB), "the subject is not in the feeds");
    assert.ok(!text.includes(COMMANDER_SUB) && !text.includes(ANALYST_SUB), "no other subject is in the feeds");
  });

  it("does not let an observer ask for analyst feeds", async () => {
    const res = await call("feeds?role=analyst", { token: await mint({ sub: OBSERVER_SUB }) });
    assert.equal(res.status, 403);
  });

  it("answers a wrong method on feeds and session with 405 and the allowed method", async () => {
    const token = await mint();
    const post = await call("feeds", { method: "POST", token, body: { role: "observer" } });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET");
    const sessionPost = await call("session", { method: "POST", token, body: {} });
    assert.equal(sessionPost.status, 405);
    assert.equal(sessionPost.headers.get("allow"), "GET");
  });

  it("answers feeds with a bad role as 400 once signed in", async () => {
    const res = await call("feeds?role=admin", { token: await mint() });
    assert.equal(res.status, 400);
  });
});

describe("ODIN° issuer key use", () => {
  beforeEach(() => {
    clearCumulusIdKeyCache();
  });

  const serveKey = (extra: Record<string, unknown>) => async () =>
    Response.json({ keys: [{ kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y, kid: "k1", ...extra }] });

  async function verdict(extra: Record<string, unknown>) {
    // Each verdict reads its own key set: a cached key from an earlier case must not decide this one.
    clearCumulusIdKeyCache();
    const token = await mint();
    const res = await handleOdinRequest(
      new Request("http://local/api/odin/session", { headers: { authorization: `Bearer ${token}` } }),
      "session",
      { env: ENV, cid: { fetch: serveKey(extra) as typeof fetch, now: () => NOW } },
    );
    return res.status;
  }

  it("accepts a key the issuer marks for signing or leaves unmarked", async () => {
    assert.equal(await verdict({ use: "sig", alg: "ES256", key_ops: ["verify"] }), 200);
    assert.equal(await verdict({}), 200);
  });

  it("refuses a key marked for encryption, another algorithm, or without verify", async () => {
    assert.equal(await verdict({ use: "enc" }), 401);
    assert.equal(await verdict({ alg: "ES384" }), 401);
    assert.equal(await verdict({ key_ops: ["encrypt"] }), 401);
  });
});

describe("ODIN° HTTP rate limits", () => {
  beforeEach(() => {
    clearCumulusIdKeyCache();
    keyFetches = 0;
  });

  it("refuses a signed read the rate limiter denies, with retry-after and no picture work", async () => {
    const keys: string[] = [];
    const env: OdinHttpEnv = {
      ...ENV,
      ODIN_RATE_READ: {
        async limit({ key }) {
          keys.push(key);
          return { success: false };
        },
      },
    };
    const res = await call("picture?role=observer", { token: await mint(), env });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after") !== null, true);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(keys, [`read:${OBSERVER_SUB}`], "budget is per verified subject");
  });

  it("counts a signed write under the write budget, keyed by the subject", async () => {
    const keys: string[] = [];
    const env: OdinHttpEnv = {
      ...ENV,
      ODIN_RATE_WRITE: {
        async limit({ key }) {
          keys.push(key);
          return { success: true };
        },
      },
    };
    const res = await call("observations", {
      method: "POST",
      token: await mint({ sub: OBSERVER_SUB }),
      body: { role: "observer", note: "Quiet on the east side." },
      env,
    });
    assert.notEqual(res.status, 429);
    assert.deepEqual(keys, [`write:${OBSERVER_SUB}`]);
  });

  it("does not count requests that fail sign-in against a subject budget", async () => {
    const keys: string[] = [];
    const env: OdinHttpEnv = {
      ...ENV,
      ODIN_RATE_READ: {
        async limit({ key }) {
          keys.push(key);
          return { success: true };
        },
      },
    };
    assert.equal((await call("picture?role=observer", { env })).status, 401);
    assert.deepEqual(keys, []);
  });
});

describe("ODIN° API version and operational metrics", () => {
  beforeEach(() => {
    clearCumulusIdKeyCache();
    keyFetches = 0;
  });

  it("names the contract version on every answer, and in health", async () => {
    const health = await call("health");
    assert.equal(health.headers.get("x-odin-api-version"), "1");
    const body = (await health.json()) as { api: { version: number } };
    assert.equal(body.api.version, 1);
    const picture = await call("picture?role=observer", { token: await mint() });
    assert.equal(picture.headers.get("x-odin-api-version"), "1");
  });

  it("gives the metrics to a commander and to no lower clearance", async () => {
    await call("picture?role=observer", { token: await mint() });
    const commander = await call("metrics", { token: await mint({ sub: COMMANDER_SUB }) });
    assert.equal(commander.status, 200);
    const snap = (await commander.json()) as { apiVersion: number; byRoute: Record<string, number>; requests: number };
    assert.equal(snap.apiVersion, 1);
    // Counted after each answer, so the picture call made first shows here; this call itself is not yet in it.
    assert.ok(snap.byRoute.picture! >= 1);
    assert.ok(snap.requests >= 1);
    const analyst = await call("metrics", { token: await mint({ sub: ANALYST_SUB }) });
    assert.equal(analyst.status, 403);
    const observer = await call("metrics", { token: await mint() });
    assert.equal(observer.status, 403);
  });

  it("refuses the metrics without a Cumulus ID, and answers a wrong method with 405", async () => {
    assert.equal((await call("metrics")).status, 401);
    const wrong = await call("metrics", { method: "POST", token: await mint({ sub: COMMANDER_SUB }), body: {} });
    assert.equal(wrong.status, 405);
    assert.equal(wrong.headers.get("allow"), "GET");
  });

  it("keeps the metrics free of the caller's subject, address and content", async () => {
    await call("picture?role=observer", { token: await mint({ sub: "sub-secret-caller-9999" }) });
    const commander = await call("metrics", { token: await mint({ sub: COMMANDER_SUB }) });
    const text = await commander.text();
    assert.equal(text.includes("sub-secret-caller-9999"), false);
    assert.equal(text.includes(COMMANDER_SUB), false);
  });
});

describe("ODIN° idempotent writes over HTTP", () => {
  beforeEach(() => {
    clearCumulusIdKeyCache();
    keyFetches = 0;
  });

  it("files a retried observation once and replays the first answer to the retry", async () => {
    const token = await mint();
    const send = (note: string, key: string) =>
      handleOdinRequest(
        new Request("http://local/api/odin/observations", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify({ role: "observer", note }),
        }),
        "observations",
        { env: ENV, cid: { fetch: jwksFetch as typeof fetch, now: () => NOW } },
      );
    const key = "http-retry-key-0001";
    const first = await send("Idempotent field note", key);
    assert.equal(first.status, 200);
    const second = await send("Idempotent field note", key);
    assert.equal(second.headers.get("idempotent-replayed"), "true");
    assert.equal(await second.text(), await (await send("Idempotent field note", key)).text());
    const reused = await send("A different note", key);
    assert.equal(reused.status, 422);
  });

  it("refuses a malformed Idempotency-Key with 400 before any work", async () => {
    const token = await mint();
    const res = await handleOdinRequest(
      new Request("http://local/api/odin/observations", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "bad key!" },
        body: JSON.stringify({ role: "observer", note: "x" }),
      }),
      "observations",
      { env: ENV, cid: { fetch: jwksFetch as typeof fetch, now: () => NOW } },
    );
    assert.equal(res.status, 400);
  });
});
