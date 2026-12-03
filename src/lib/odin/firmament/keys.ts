import { createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, sign, verify, type KeyObject } from "node:crypto";

/** Ed25519 signing identity. Public keys are base64url-encoded raw 32-byte keys. */
export interface Signer {
  publicKey: string;
  sign(message: string): string;
}

/** PKCS#8 DER prefix for an Ed25519 private key; the 32-byte seed follows it. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SEED_MIN_BYTES = 32;

/** The ledger seed is configured wrongly. The exercise service cannot start until it is fixed. */
export class LedgerConfigError extends Error {}

/**
 * Reads the optional ODIN° ledger seed (`ODIN_LEDGER_SEED`, base64, at least 32 bytes).
 * Unset or blank means no seed: the signers are then generated per isolate and health says so.
 * A value that is set but not usable is refused, never quietly replaced with a random key.
 */
export function parseLedgerSeed(value: string | undefined): Uint8Array | undefined {
  const text = value?.trim() ?? "";
  if (!text) return undefined;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new LedgerConfigError("ODIN° ledger seed must be base64.");
  const bytes = Buffer.from(text, "base64");
  if (bytes.length < SEED_MIN_BYTES) {
    throw new LedgerConfigError(`ODIN° ledger seed must decode to at least ${SEED_MIN_BYTES} bytes.`);
  }
  return new Uint8Array(bytes);
}

/**
 * A stable Ed25519 signer for one role, derived from the ledger seed with HKDF.
 * The same seed and role always give the same key, so the public keys survive a restart.
 */
export function signerFromSeed(seed: Uint8Array, role: string): Signer & { exportPrivateKey(): string } {
  const derived = Buffer.from(
    hkdfSync("sha256", seed, Buffer.from("odin-firmament-v1"), Buffer.from(`signer:${role}`), 32),
  );
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, derived]),
    format: "der",
    type: "pkcs8",
  });
  return fromKeyObjects(privateKey, createPublicKey(privateKey));
}

export function generateSigner(): Signer & { exportPrivateKey(): string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return fromKeyObjects(privateKey, publicKey);
}

export function signerFromPrivateKey(pkcs8Base64: string): Signer & { exportPrivateKey(): string } {
  const privateKey = createPrivateKey({
    key: Buffer.from(pkcs8Base64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return fromKeyObjects(privateKey, createPublicKey(privateKey));
}

function fromKeyObjects(privateKey: KeyObject, publicKey: KeyObject) {
  const jwk = publicKey.export({ format: "jwk" });
  const pub = jwk.x as string;
  return {
    publicKey: pub,
    sign: (message: string) => sign(null, Buffer.from(message), privateKey).toString("base64url"),
    exportPrivateKey: () =>
      (privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64"),
  };
}

/** Public key objects by their encoded key. Building one from JWK is the slow part of a check. */
const keyCache = new Map<string, KeyObject | null>();
/** Verified (key, message, signature) triples. The result is a pure function of those three strings. */
const verifiedCache = new Set<string>();
const KEY_CACHE_MAX = 256;
const VERIFIED_CACHE_MAX = 8192;

function publicKeyObject(publicKey: string): KeyObject | null {
  const cached = keyCache.get(publicKey);
  if (cached !== undefined) return cached;
  let key: KeyObject | null;
  try {
    key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
  } catch {
    key = null;
  }
  if (keyCache.size >= KEY_CACHE_MAX) keyCache.clear();
  keyCache.set(publicKey, key);
  return key;
}

/**
 * Ed25519 check of one signature. Caching is sound: a verdict depends only on the public key,
 * the signed message and the signature, so a changed byte in any of them is a cache miss and a
 * full check. Only "valid" verdicts are remembered; a refusal is always re-checked.
 */
export function verifySignature(publicKey: string, message: string, signature: string): boolean {
  const memoKey = `${publicKey}\u0000${message}\u0000${signature}`;
  if (verifiedCache.has(memoKey)) return true;
  const key = publicKeyObject(publicKey);
  if (!key) return false;
  let ok = false;
  try {
    ok = verify(null, Buffer.from(message), key, Buffer.from(signature, "base64url"));
  } catch {
    ok = false;
  }
  if (ok) {
    if (verifiedCache.size >= VERIFIED_CACHE_MAX) verifiedCache.clear();
    verifiedCache.add(memoKey);
  }
  return ok;
}
