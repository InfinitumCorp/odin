import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleOdinRequest, type OdinHttpEnv } from "./http.ts";

// This file runs in its own process: the exercise service is one per isolate, so its first
// start decides the ledger seed. The bad seed goes first, to prove a refused start is not cached.
const GOOD_SEED = Buffer.alloc(32, 3).toString("base64");
const BAD_SEED = "too-short";

function health(env: OdinHttpEnv) {
  return handleOdinRequest(new Request("http://local/api/odin/health"), "health", { env });
}

describe("ODIN° ledger seed at start", () => {
  it("answers 503 and does not start the exercise when the seed is set but unusable", async () => {
    const res = await health({ ODIN_LEDGER_SEED: BAD_SEED });
    assert.equal(res.status, 503);
    const body = (await res.json()) as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.ok(!JSON.stringify(body).includes(BAD_SEED));
  });

  it("starts with stable signers once a usable seed is configured, and says so on health", async () => {
    const res = await health({ ODIN_LEDGER_SEED: GOOD_SEED });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; signer: string; ledger: { ok: boolean } };
    assert.equal(body.signer, "configured");
    assert.equal(body.ledger.ok, true);
    assert.ok(!JSON.stringify(body).includes(GOOD_SEED));
  });
});
