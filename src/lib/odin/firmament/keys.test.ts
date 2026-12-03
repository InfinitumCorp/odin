import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LedgerConfigError, parseLedgerSeed, signerFromSeed, verifySignature } from "./keys.ts";

const SEED_A = Buffer.alloc(32, 7).toString("base64");
const SEED_B = Buffer.alloc(32, 9).toString("base64");

describe("ODIN° ledger seed", () => {
  it("is optional: unset or blank means no seed", () => {
    assert.equal(parseLedgerSeed(undefined), undefined);
    assert.equal(parseLedgerSeed(""), undefined);
    assert.equal(parseLedgerSeed("   "), undefined);
  });

  it("accepts base64 that decodes to at least 32 bytes", () => {
    const seed = parseLedgerSeed(SEED_A);
    assert.ok(seed);
    assert.equal(seed.length, 32);
  });

  it("refuses a seed that is too short, and one that is not base64, rather than making a random key", () => {
    assert.throws(() => parseLedgerSeed(Buffer.alloc(31, 1).toString("base64")), LedgerConfigError);
    assert.throws(() => parseLedgerSeed("not base64 at all!"), LedgerConfigError);
    assert.throws(() => parseLedgerSeed("abc$"), LedgerConfigError);
  });

  it("the error never echoes the seed value", () => {
    const bad = "short-seed-value";
    try {
      parseLedgerSeed(bad);
      assert.fail("expected a refusal");
    } catch (error) {
      assert.ok(error instanceof LedgerConfigError);
      assert.ok(!String(error.message).includes(bad));
    }
  });
});

describe("ODIN° seeded signers", () => {
  it("gives the same public key for the same seed and role, so keys survive a restart", () => {
    const a1 = signerFromSeed(parseLedgerSeed(SEED_A)!, "commander");
    const a2 = signerFromSeed(parseLedgerSeed(SEED_A)!, "commander");
    assert.equal(a1.publicKey, a2.publicKey);
  });

  it("gives each role its own key, and each seed its own keys", () => {
    const seed = parseLedgerSeed(SEED_A)!;
    const keys = ["system", "observer", "analyst", "commander"].map((role) => signerFromSeed(seed, role).publicKey);
    assert.equal(new Set(keys).size, 4);
    assert.notEqual(signerFromSeed(seed, "analyst").publicKey, signerFromSeed(parseLedgerSeed(SEED_B)!, "analyst").publicKey);
  });

  it("signs in a form the ledger verifies, and refuses a signature from another role", () => {
    const seed = parseLedgerSeed(SEED_A)!;
    const analyst = signerFromSeed(seed, "analyst");
    const commander = signerFromSeed(seed, "commander");
    const message = "seq=1|payload=test";
    const signature = analyst.sign(message);
    assert.equal(verifySignature(analyst.publicKey, message, signature), true);
    assert.equal(verifySignature(commander.publicKey, message, signature), false);
  });
});

describe("ODIN° signature checks with the verified cache", () => {
  it("accepts a good signature again after the first check, and refuses any changed byte", () => {
    const signer = signerFromSeed(Buffer.alloc(32, 3), "system");
    const message = "entry-hash-abc";
    const signature = signer.sign(message);
    assert.equal(verifySignature(signer.publicKey, message, signature), true);
    assert.equal(verifySignature(signer.publicKey, message, signature), true, "cached verdict");
    assert.equal(verifySignature(signer.publicKey, message + "x", signature), false, "changed message");
    const flipped = Buffer.from(signature, "base64url");
    flipped[0] = flipped[0]! ^ 0x01;
    assert.equal(verifySignature(signer.publicKey, message, flipped.toString("base64url")), false, "changed signature");
  });

  it("does not accept a signature under another key, even after the right key verified it", () => {
    const a = signerFromSeed(Buffer.alloc(32, 3), "system");
    const b = signerFromSeed(Buffer.alloc(32, 4), "system");
    const signature = a.sign("m");
    assert.equal(verifySignature(a.publicKey, "m", signature), true);
    assert.equal(verifySignature(b.publicKey, "m", signature), false);
  });

  it("refuses a key that is not a valid Ed25519 public key, every time", () => {
    assert.equal(verifySignature("not-a-key", "m", "AAAA"), false);
    assert.equal(verifySignature("not-a-key", "m", "AAAA"), false);
  });
});
