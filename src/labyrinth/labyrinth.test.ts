import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.ts";
import { createOdinLabyrinth, proxyLabyrinthRequest } from "./index.ts";

test("repository route fails closed without configuration or a CID session", async () => {
  const request = () => new Request("https://product.example/api/labyrinth", { method: "POST", headers: { "content-type": "application/json", "x-labyrinth": "1" }, body: JSON.stringify({ action: "list" }) });
  assert.equal((await worker.fetch(request(), {})).status, 503);
  assert.equal((await worker.fetch(request(), { LBRNTH_ENDPOINT: "https://cid.example/api/labyrinth" })).status, 401);
});

test("thin client sends real CID bearer; relay pins product and preserves central denial", async () => {
  const client = createOdinLabyrinth({ endpoint: "https://product.example/api/labyrinth", token: () => "cid-session", fetch: async (_url, init) => {
    const req = new Request("https://product.example/api/labyrinth", init);
    return proxyLabyrinthRequest(req, "https://cid.example/api/labyrinth", "odin", async (_target, forwarded) => {
      assert.equal(new Headers(forwarded?.headers).get("authorization"), "Bearer cid-session");
      assert.equal(JSON.parse(String(forwarded?.body)).product, "odin");
      assert.equal(forwarded?.redirect, "error");
      return Response.json([], { status: 200 });
    });
  } });
  assert.deepEqual(await client.repositories(), []);
  const req = new Request("https://product.example/api/labyrinth", { method: "POST", headers: { authorization: "Bearer forged", "content-type": "application/json", "x-labyrinth": "1" }, body: JSON.stringify({ action: "list", product: "spoof" }) });
  assert.equal((await proxyLabyrinthRequest(req, "https://cid.example/api/labyrinth", "odin", async () => Response.json({ error: "revoked" }, { status: 401 }))).status, 401);
});

test("relay answers a body that is not JSON with 400, not 502", async () => {
  const req = new Request("https://product.example/api/labyrinth", { method: "POST", headers: { authorization: "Bearer cid-session", "content-type": "application/json", "x-labyrinth": "1" }, body: "{not json" });
  const res = await proxyLabyrinthRequest(req, "https://cid.example/api/labyrinth", "odin", async () => Response.json([], { status: 200 }));
  assert.equal(res.status, 400);
});


const CID = "https://cid.example/api/labyrinth";
const jsonHeaders = { authorization: "Bearer cid-session", "content-type": "application/json", "x-labyrinth": "1" };
const ok = async () => Response.json([], { status: 200 });

test("relay fails closed on every refused shape, before anything is forwarded", async () => {
  let forwarded = 0;
  const upstream = async () => {
    forwarded += 1;
    return Response.json([], { status: 200 });
  };
  const body = JSON.stringify({ action: "list" });
  const post = (headers: Record<string, string>, init: Partial<RequestInit> = {}) =>
    new Request("https://product.example/api/labyrinth", { method: "POST", headers, body, ...init });

  assert.equal((await proxyLabyrinthRequest(post(jsonHeaders), undefined, "odin", upstream)).status, 503, "no endpoint");
  assert.equal((await proxyLabyrinthRequest(post(jsonHeaders), "http://cid.example/api", "odin", upstream)).status, 503, "plain http endpoint is refused");
  assert.equal((await proxyLabyrinthRequest(new Request("https://product.example/api/labyrinth", { method: "GET", headers: jsonHeaders }), CID, "odin", upstream)).status, 405, "GET");
  assert.equal((await proxyLabyrinthRequest(post({ ...jsonHeaders, authorization: "Basic abc" }), CID, "odin", upstream)).status, 401, "not a bearer");
  assert.equal((await proxyLabyrinthRequest(post({ ...jsonHeaders, authorization: "Bearer a b" }), CID, "odin", upstream)).status, 401, "bearer with a space in it");
  assert.equal((await proxyLabyrinthRequest(post({ ...jsonHeaders, "content-type": "text/plain" }), CID, "odin", upstream)).status, 403, "wrong content type");
  assert.equal((await proxyLabyrinthRequest(post({ ...jsonHeaders, "x-labyrinth": "0" }), CID, "odin", upstream)).status, 403, "missing x-labyrinth header");
  assert.equal(forwarded, 0, "no refused request reached the upstream");
});

test("relay refuses an oversized body with 413 and never forwards it", async () => {
  let forwarded = 0;
  const big = `{"action":"save","content":"${"x".repeat(2 * 1024 * 1024 + 16)}"}`;
  const req = new Request("https://product.example/api/labyrinth", { method: "POST", headers: jsonHeaders, body: big });
  const res = await proxyLabyrinthRequest(req, CID, "odin", async () => {
    forwarded += 1;
    return Response.json([], { status: 200 });
  });
  assert.equal(res.status, 413);
  assert.equal(forwarded, 0);
});

test("relay answers 502 when the central service cannot be reached, and passes its status through", async () => {
  const req = () => new Request("https://product.example/api/labyrinth", { method: "POST", headers: jsonHeaders, body: JSON.stringify({ action: "list" }) });
  const down = await proxyLabyrinthRequest(req(), CID, "odin", async () => {
    throw new TypeError("fetch failed");
  });
  assert.equal(down.status, 502);
  assert.equal(down.headers.get("cache-control"), "no-store");
  const denied = await proxyLabyrinthRequest(req(), CID, "odin", async () => Response.json({ error: "forbidden" }, { status: 403 }));
  assert.equal(denied.status, 403, "central refusal is passed through, not rewritten");
});

test("relay answers with no-store and nosniff, and the GET route on the Worker is 405", async () => {
  const res = await proxyLabyrinthRequest(new Request("https://product.example/api/labyrinth", { method: "POST", headers: jsonHeaders, body: JSON.stringify({ action: "list" }) }), CID, "odin", ok);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  const viaWorker = await worker.fetch(new Request("https://product.example/api/labyrinth", { method: "GET" }), { LBRNTH_ENDPOINT: CID });
  assert.equal(viaWorker.status, 405);
});
