import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleArchitectRequest } from "./architect.ts";

const TOKEN = "architect-product-token-0123456789";

function call(action: string, init: RequestInit & { token?: string } = {}, env?: Record<string, string>) {
  const { token, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  return handleArchitectRequest(
    new Request(`http://local/architect/v1/actions/${action}`, { ...rest, headers }),
    action,
    env,
  );
}

describe("Architect action contract", () => {
  it("reads the product token from the Worker env, not from process.env", async () => {
    const before = process.env.ARCHITECT_PRODUCT_TOKEN;
    delete process.env.ARCHITECT_PRODUCT_TOKEN;
    try {
      const listed = await call("", { method: "GET", token: TOKEN }, { ARCHITECT_PRODUCT_TOKEN: TOKEN });
      assert.equal(listed.status, 200);
      const names = ((await listed.json()) as { name: string }[]).map((action) => action.name);
      assert.ok(names.includes("read_picture"));
      const noEnv = await call("", { method: "GET", token: TOKEN }, {});
      assert.equal(noEnv.status, 401);
    } finally {
      if (before !== undefined) process.env.ARCHITECT_PRODUCT_TOKEN = before;
    }
  });

  it("accepts the legacy token name only when the current one is not set", async () => {
    const legacy = await call("", { method: "GET", token: TOKEN }, { ARCHITCT_PRODUCT_TOKEN: TOKEN });
    assert.equal(legacy.status, 200);
    const both = await call("", { method: "GET", token: "legacy-value-0123456789abcdef" }, {
      ARCHITECT_PRODUCT_TOKEN: TOKEN,
      ARCHITCT_PRODUCT_TOKEN: "legacy-value-0123456789abcdef",
    });
    assert.equal(both.status, 401);
  });

  it("rejects an empty bearer and a token of a different length", async () => {
    const empty = await call("", { method: "GET", headers: { authorization: "Bearer " } }, { ARCHITECT_PRODUCT_TOKEN: TOKEN });
    assert.equal(empty.status, 401);
    const short = await call("", { method: "GET", token: "x" }, { ARCHITECT_PRODUCT_TOKEN: TOKEN });
    assert.equal(short.status, 401);
  });

  it("serves read_picture for a role and refuses an unknown role", async () => {
    const env = { ARCHITECT_PRODUCT_TOKEN: TOKEN };
    const ok = await call("read_picture", {
      method: "POST",
      token: TOKEN,
      body: JSON.stringify({ payload: { role: "observer" } }),
    }, env);
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { ok: boolean; result: { role: string } };
    assert.equal(body.ok, true);
    const bad = await call("read_picture", {
      method: "POST",
      token: TOKEN,
      body: JSON.stringify({ payload: { role: "admiral" } }),
    }, env);
    assert.equal(bad.status, 400);
  });

  it("refuses an action it does not know", async () => {
    const res = await call("approve_course", {
      method: "POST",
      token: TOKEN,
      body: JSON.stringify({ payload: { role: "commander" } }),
    }, { ARCHITECT_PRODUCT_TOKEN: TOKEN });
    assert.equal(res.status, 404);
  });

  it("refuses an oversized action body with 413 and does not run the action", async () => {
    const res = await call(
      "file_note",
      { method: "POST", token: TOKEN, body: JSON.stringify({ payload: { role: "analyst", note: "x".repeat(20 * 1024) } }) },
      { ARCHITECT_PRODUCT_TOKEN: TOKEN },
    );
    assert.equal(res.status, 413);
  });
});
