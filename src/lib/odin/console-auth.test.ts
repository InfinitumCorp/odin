import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { clearCumulusIdKeyCache, type CumulusIdClaims, type CumulusIdEnv } from "./cumulus-id.ts";
import { consoleRole, consoleSignIn, ConsoleClearanceError } from "./console-auth.ts";

const ISSUER = "https://id.example.test/realms/cumulus";
const CLIENT = "odin-console-client";
const NOW = Date.parse("2026-12-03T12:00:00Z");
const ANALYST_SUB = "sub-analyst-0002";
const COMMANDER_SUB = "sub-commander-0002";
const OBSERVER_SUB = "sub-observer-0002";

const ENV: CumulusIdEnv = {
  CUMULUS_ID_CLIENT_ID: CLIENT,
  CUMULUS_ID_ISSUER: ISSUER,
  ODIN_ANALYST_SUBS: ANALYST_SUB,
  ODIN_COMMANDER_SUBS: COMMANDER_SUB,
};

const b64url = (text: string) => {
  const raw = new TextEncoder().encode(text);
  let bin = "";
  for (const byte of raw) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);

async function mint(sub: string): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: "c1", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ iss: ISSUER, aud: CLIENT, sub, iat: NOW / 1000, exp: NOW / 1000 + 300, preferred_username: "console-test" }),
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keyPair.privateKey, new TextEncoder().encode(`${header}.${payload}`)),
  );
  let bin = "";
  for (const byte of sig) bin += String.fromCharCode(byte);
  return `${header}.${payload}.${btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

const jwksFetch = (async () =>
  Response.json({ keys: [{ kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y, kid: "c1", alg: "ES256", use: "sig" }] })) as typeof fetch;

const request = (token?: string) =>
  new Request("https://odin.example.test/", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const session = (grant: CumulusIdClaims["grant"]): CumulusIdClaims =>
  ({ sub: `sub-${grant}`, grant, username: "console-test" }) as CumulusIdClaims;

describe("ODIN° console server functions: Cumulus ID gate", () => {
  beforeEach(() => clearCumulusIdKeyCache());

  it("refuses a call with no Cumulus ID token", async () => {
    const result = await consoleSignIn(request(), ENV, { fetch: jwksFetch, now: () => NOW });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.status, 401);
  });

  it("refuses every call when Cumulus ID is not configured (no open mode)", async () => {
    const token = await mint(COMMANDER_SUB);
    const result = await consoleSignIn(request(token), {}, { fetch: jwksFetch, now: () => NOW });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.status, 503);
  });

  it("signs in a granted commander and carries the verified subject", async () => {
    const token = await mint(COMMANDER_SUB);
    const result = await consoleSignIn(request(token), ENV, { fetch: jwksFetch, now: () => NOW });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.session.sub, COMMANDER_SUB);
      assert.equal(result.session.grant, "commander");
    }
  });

  it("an observer signed in with Cumulus ID is capped at observer, not raised", async () => {
    const token = await mint(OBSERVER_SUB);
    const result = await consoleSignIn(request(token), ENV, { fetch: jwksFetch, now: () => NOW });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.session.grant, "observer");
      assert.throws(() => consoleRole(result.session, "commander"), ConsoleClearanceError);
      assert.throws(() => consoleRole(result.session, "analyst"), ConsoleClearanceError);
      assert.equal(consoleRole(result.session, "observer"), "observer");
    }
  });

  it("a client's role is a request, never a grant: an analyst cannot act as commander", () => {
    assert.throws(() => consoleRole(session("analyst"), "commander"), ConsoleClearanceError);
    assert.equal(consoleRole(session("analyst"), "analyst"), "analyst");
    assert.equal(consoleRole(session("commander"), "commander"), "commander");
  });
});
