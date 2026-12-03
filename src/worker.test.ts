import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker, { type WorkerEnv } from "./worker.ts";

const ARCHITECT_TOKEN = "architect-product-token-0123456789";
const ENV_WITH_ARCHITECT: WorkerEnv = { ARCHITECT_PRODUCT_TOKEN: ARCHITECT_TOKEN };

/** Routes a request through the Worker's fetch, the same way the runtime does. */
function send(path: string, init: RequestInit = {}, env: WorkerEnv = {}) {
  const request = new Request(`https://odin.test${path}`, init);
  return worker.fetch(request, env);
}

describe("ODIN° Worker routing", () => {
  it("answers the root with a plain-text pointer and an unknown path with 404", async () => {
    const root = await send("/");
    assert.equal(root.status, 200);
    assert.match(root.headers.get("content-type") ?? "", /text\/plain/);
    assert.match(await root.text(), /GET \/api\/odin\/health/);
    assert.equal(root.headers.get("x-content-type-options"), "nosniff");
    assert.equal(root.headers.get("referrer-policy"), "no-referrer");
    const missing = await send("/no-such-path");
    assert.equal(missing.status, 404);
  });

  it("serves the public health answer on both /health and /api/odin/health", async () => {
    for (const path of ["/health", "/api/odin/health"]) {
      const res = await send(path);
      assert.equal(res.status, 200, path);
      const body = (await res.json()) as { product: string; auth: string };
      assert.equal(body.product, "ODIN°");
      assert.equal(body.auth, "Cumulus ID");
    }
  });

  it("refuses every role-bearing ODIN° route without a Cumulus ID token", async () => {
    const picture = await send("/api/odin/picture?role=observer", {}, {});
    assert.equal(picture.status, 503, "no client id configured: 503, never an open mode");
    const write = await send("/api/odin/courses", { method: "POST", body: JSON.stringify({ role: "commander" }) }, {});
    assert.equal(write.status, 503);
    const withClient = await send(
      "/api/odin/picture?role=observer",
      {},
      { CUMULUS_ID_CLIENT_ID: "odin-exercise-client" },
    );
    assert.equal(withClient.status, 401);
  });

  it("serves the Architect action list only to the product token, on the current path and the alias", async () => {
    for (const path of ["/architect/v1/actions", "/architct/v1/actions"]) {
      const anonymous = await send(path, {}, ENV_WITH_ARCHITECT);
      assert.equal(anonymous.status, 401, path);
      const listed = await send(
        path,
        { headers: { authorization: `Bearer ${ARCHITECT_TOKEN}` } },
        ENV_WITH_ARCHITECT,
      );
      assert.equal(listed.status, 200, path);
      const names = ((await listed.json()) as { name: string }[]).map((action) => action.name);
      assert.ok(names.includes("read_picture"), path);
    }
  });

  it("does not route a look-alike prefix to the ODIN° or Architect handlers", async () => {
    const lookalike = await send("/api/odinx/health");
    assert.equal(lookalike.status, 404);
    const architectLookalike = await send("/architect/v1/actionsx", {}, ENV_WITH_ARCHITECT);
    assert.equal(architectLookalike.status, 404);
  });
});
