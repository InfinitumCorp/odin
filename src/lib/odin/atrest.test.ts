import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createLedgerStore,
  EncryptedLedgerStore,
  isInf5Envelope,
  ledgerInfo,
  MASTER_KEY_ENV,
  readMasterKey,
  resetInf512WarningsForTests,
} from "./atrest.ts";
import * as web from "../../../third_party/inf512-v1/src/web.js";
import * as node from "../../../third_party/inf512-v1/src/index.js";
import vectors from "../../../third_party/inf512-v1/inf512-v1.json" with { type: "json" };
import { Ledger, type Entry } from "./firmament/ledger.ts";
import { generateSigner } from "./firmament/keys.ts";
import { MemoryStore } from "./firmament/store.ts";
import { createOdin } from "./service.ts";

/**
 * inf512-v1 at-rest tests for the ODIN° ledger.
 * KATs come from the frozen shared vectors; everything else exercises the
 * real call path (Ledger over EncryptedLedgerStore over MemoryStore).
 */

const hex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const text = (b: Uint8Array) => Buffer.from(b).toString("utf8");

function fakeEntry(seq: number) {
  return {
    seq,
    prevHash: "0".repeat(64),
    timestamp: "2026-12-06T00:00:00.000Z",
    signer: "pk",
    hash: "a".repeat(64),
    signature: "sig",
    type: "audit" as const,
    product: "odin",
    actor: "test",
    subject: "atrest",
    payload: { summary: `entry ${seq}`, classification: "CUI" },
  };
}

function masterHex(): string {
  // Deterministic 64-byte key for reproducible tests; a test key only.
  return "11".repeat(64);
}

describe("inf512-v1 known-answer vectors (vendored library)", () => {
  it("reproduces sha512, hmac, hkdf and gcm vectors", async () => {
    for (const v of vectors.sha512) {
      assert.equal(Buffer.from(await web.sha512(hex(v.input))).toString("hex"), v.digest);
    }
    for (const v of vectors.hmacSha512) {
      const mac = await web.hmacSha512(hex(v.key), hex(v.data));
      assert.equal(Buffer.from(mac).toString("hex"), v.mac);
      assert.equal(Buffer.from(node.hmacSha512(hex(v.key), hex(v.data))).toString("hex"), v.mac);
    }
    for (const v of vectors.hkdfSha512) {
      const okm = node.hkdfSha512(hex(v.master), hex(v.salt), v.info, v.length);
      assert.equal(Buffer.from(okm).toString("hex"), v.okm);
    }
    for (const v of vectors.gcm) {
      const env = node.sealGcm(hex(v.master), v.info, hex(v.plaintext), {
        salt: hex(v.salt),
        nonce: hex(v.nonce),
      });
      assert.equal(Buffer.from(env).toString("hex"), v.envelope, "GCM envelope must match the vector byte for byte");
      const opened = node.openGcm(hex(v.master), v.info, hex(v.envelope));
      assert.equal(text(opened), text(hex(v.plaintext)));
      // WebCrypto parity: same master/salt/nonce -> byte-identical envelope.
      const webEnv = await web.sealGcm(hex(v.master), v.info, hex(v.plaintext), {
        salt: hex(v.salt),
        nonce: hex(v.nonce),
      });
      assert.equal(Buffer.from(webEnv).toString("hex"), v.envelope, "WebCrypto envelope must equal the Node envelope");
    }
  });

  it("opens a WebCrypto-sealed envelope with Node and vice versa", async () => {
    const master = hex(masterHex());
    const info = infoOf();
    function infoOf() {
      return ledgerInfo(7);
    }
    const pt = new TextEncoder().encode("cross-implementation parity probe");
    const sealedByWeb = await web.sealGcm(master, info, pt);
    assert.deepEqual(text(node.openGcm(master, info, sealedByWeb)), text(pt));
    const salt = node.randomMaster().subarray(0, 32);
    const nonce = new Uint8Array(12).fill(9);
    const sealedByNode = node.sealGcm(master, info, pt, { salt, nonce });
    assert.deepEqual(
      Buffer.from(await web.openGcm(master, info, sealedByNode)).toString(),
      text(pt),
    );
  });

  it("keeps XTS vectors and rejects equal halves / tamper per negative contract", () => {
    for (const v of vectors.xtsEnvelope) {
      const env = node.sealXts(hex(v.master), v.info, hex(v.plaintext), hex(v.tweak), {
        salt: hex(v.salt),
      });
      assert.equal(Buffer.from(env).toString("hex"), v.envelope);
      assert.deepEqual(text(node.openXts(hex(v.master), v.info, hex(v.envelope))), text(hex(v.plaintext)));
    }
    // The negative contract: an XTS key whose two halves are equal is rejected
    // at the primitive level (sealXts derives okm first, so test xtsRaw itself).
    const equalHalves = hex(vectors.negative.xtsEqualHalvesKey);
    assert.equal(
      Buffer.from(equalHalves.subarray(0, 32)).equals(Buffer.from(equalHalves.subarray(32))),
      true,
      "negative vector key must have equal halves",
    );
    assert.throws(
      () => node.xtsRaw(equalHalves, new Uint8Array(16), new Uint8Array(32), true),
      /halves are equal/,
    );
    // XTS needs >= 16 bytes of plaintext.
    assert.throws(
      () => node.xtsRaw(node.randomMaster(), new Uint8Array(16), new Uint8Array(15), true),
      />= 16 bytes/,
    );
  });
});

describe("inf512 master key handling", () => {
  it("falls back to plaintext with no key configured (no behaviour change)", () => {
    resetInf512WarningsForTests();
    const saved = process.env[MASTER_KEY_ENV];
    delete process.env[MASTER_KEY_ENV];
    try {
      const warned: string[] = [];
      const originalWarn = console.warn;
      console.warn = (line?: unknown) => {
        warned.push(String(line));
      };
      try {
        assert.equal(readMasterKey({}), null);
      } finally {
        console.warn = originalWarn;
      }
      assert.equal(warned.length, 1, "exactly one missing-key warning");
      assert.match(warned[0]!, /INF512_MASTER_KEY is not set/);

      // Full service round trip still works in plaintext mode.
      return createOdin({ useEnvMasterKey: false }).then(async (odin) => {
        const picture = await odin.picture("commander");
        assert.equal(picture.ledgerOk, true);
        assert.ok(picture.ledgerLength >= 3);
        const asked = await odin.ask("observer", "What is on the picture?");
        assert.equal(asked.ok, true);
      });
    } finally {
      if (saved !== undefined) process.env[MASTER_KEY_ENV] = saved;
    }
  });

  it("accepts 64-byte hex and base64 keys and rejects malformed ones", () => {
    resetInf512WarningsForTests();
    const saved = process.env[MASTER_KEY_ENV];
    delete process.env[MASTER_KEY_ENV];
    try {
      const hexKey = "ab".repeat(64);
      assert.deepEqual(readMasterKey({ INF512_MASTER_KEY: hexKey }), hex(hexKey));
      const b64 = Buffer.from(hex(hexKey)).toString("base64");
      assert.deepEqual(readMasterKey({ INF512_MASTER_KEY: b64 }), hex(hexKey));
      assert.equal(readMasterKey({ INF512_MASTER_KEY: "" }), null);
      assert.equal(readMasterKey({ INF512_MASTER_KEY: "   " }), null);
      assert.throws(() => readMasterKey({ INF512_MASTER_KEY: "ab".repeat(31) }), /64 bytes/);
      assert.throws(() => readMasterKey({ INF512_MASTER_KEY: "zz-not-base64!!" }), /64 bytes/);
      assert.throws(() => readMasterKey({ INF512_MASTER_KEY: "abc" }), /64 bytes|hex characters/);
    } finally {
      if (saved !== undefined) process.env[MASTER_KEY_ENV] = saved;
    }
  });
});

describe("EncryptedLedgerStore", () => {
  it("seals rows into carriers and opens them back through the Ledger", async () => {
    const master = hex(masterHex());
    const backing = new MemoryStore();
    const store = createLedgerStore(backing, master) as EncryptedLedgerStore;
    // A real Ed25519 signer, so verify() has genuine signatures to check.
    const signer = generateSigner();
    const ledger = new Ledger(store, { authorizedSigners: [signer.publicKey] });
    await ledger.append(fakeEntry(0), signer);
    await ledger.append(fakeEntry(1), signer);

    // The backing store holds carriers, not plaintext entries.
    const rawRows = (backing as unknown as { rows: Array<Record<string, unknown>> }).rows;
    assert.ok(rawRows.length === 2);
    for (const row of rawRows) {
      assert.equal(row.__inf5, 1);
      const envelope = new Uint8Array(Buffer.from(row.b64 as string, "base64"));
      assert.equal(isInf5Envelope(envelope), true, "stored row must be an INF5 envelope");
      assert.doesNotMatch(row.b64 as string, /summary|entry/, "carrier must not contain plaintext JSON");
    }

    // Verify chain over decrypted content.
    const verify = await ledger.verify();
    assert.equal(verify.ok, true, `ledger verification over encrypted store failed: ${verify.reason}`);
    const entries = await ledger.entries();
    assert.equal(entries.length, 2);
    assert.match(entries[0]!.payload.summary as string, /entry 0/);
  });

  it("fails with the wrong key (wrong-key test)", async () => {
    const store = createLedgerStore(new MemoryStore(), hex("22".repeat(64))) as EncryptedLedgerStore;
    const ledger = new Ledger(store, { authorizedSigners: ["pk"] });
    await ledger.append(fakeEntry(0), { publicKey: "pk", sign: () => "sig" });

    // The raw sealed rows from inside the encrypted wrapper.
    const rawRows = await (store["inner" as keyof EncryptedLedgerStore] as unknown as {
      all(): Promise<unknown[]>;
    }).all();
    assert.equal(rawRows.length, 1);

    const attacked = new EncryptedLedgerStore(
      {
        async last() {
          return rawRows.at(-1) as Entry | undefined;
        },
        async append() { return false; },
        async all() {
          return rawRows as Entry[];
        },
      },
      hex("33".repeat(64)), // wrong master
    );
    await assert.rejects(() => attacked.all(), /authentication failed/);
  });

  it("binds seq into the info string (wrong-info test)", () => {
    const master = hex(masterHex());
    const pt = new TextEncoder().encode("payload bound to seq 4");
    const env = node.sealGcm(master, ledgerInfo(4), pt);
    // Opening the same envelope under a different entry's info must fail.
    assert.throws(() => node.openGcm(master, ledgerInfo(5), env), /authentication failed/);
    assert.deepEqual(text(node.openGcm(master, ledgerInfo(4), env)), text(pt));
  });

  it("fails when one ciphertext byte is flipped (tamper test)", async () => {
    const master = hex(masterHex());
    const store = createLedgerStore(new MemoryStore(), master) as EncryptedLedgerStore;
    const ledger = new Ledger(store, { authorizedSigners: ["pk"] });
    await ledger.append(fakeEntry(0), { publicKey: "pk", sign: () => "sig" });

    const inner = (store as unknown as { inner: ReplaceableProbe }).inner;
    const rows = await inner.all();
    const carrier = rows[0] as unknown as { __inf5: 1; seq: number; b64: string };
    const bytes = Buffer.from(carrier.b64, "base64");
    bytes[bytes.length - 20] ^= 0x01; // flip one bit inside the ciphertext
    const tampered = { ...carrier, b64: bytes.toString("base64") };

    const attacked = new EncryptedLedgerStore(
      {
        async last() {
          return tampered as never;
        },
        async append() { return false; },
        async all() {
          return [tampered] as never[];
        },
      },
      master,
    );
    await assert.rejects(() => attacked.all(), /authentication failed/);
    await assert.rejects(() => attacked.last(), /authentication failed/);
    // Sanity: the untouched row still opens.
    assert.deepEqual(await store.all().then((rows) => rows.length), 1);
    void inner;
  });

  interface ReplaceableProbe {
    all(): Promise<unknown[]>;
  }

  it("migrates pre-existing plaintext entries on read (migration test)", async () => {
    const legacy = new LegacyMemoryStore() as LegacyMemoryStore;
    const master = hex(masterHex());
    const store = new EncryptedLedgerStore(legacy, master);

    const first = await store.all();
    assert.equal(first.length, 2);
    assert.match(first[0]!.payload.summary as string, /entry 0/);

    // After migration the backing store keeps envelopes.
    const storedNow = legacy.rows();
    assert.equal(storedNow.length, 2);
    for (const row of storedNow) {
      const carrier = row as { __inf5?: number };
      assert.equal(carrier.__inf5, 1, "migrated row should be rewritten sealed");
    }

    // And they decrypt correctly again on the next read.
    const second = await store.all();
    assert.deepEqual(second, first);
  });

  class LegacyMemoryStore {
    private readonly data: Entry[] = [fakeEntry(0), fakeEntry(1)];
    async last(): Promise<Entry | undefined> {
      return this.data[this.data.length - 1];
    }
    async append(entry: Entry, expectedLength: number): Promise<boolean> {
      if (this.data.length !== expectedLength) return false;
      this.data.push(entry);
      return true;
    }
    async all(): Promise<Entry[]> {
      return this.data.slice();
    }
    async replaceAt(index: number, value: unknown): Promise<void> {
      this.data[index] = value as Entry;
    }
    rows(): unknown[] {
      return this.data.slice();
    }
  }
});

describe("inf512-v1 through the real ODIN call path", () => {
  it("runs bootstrap, ask, draft, decide and verify over an encrypted ledger", async () => {
    const odin = await createOdin({ masterKey: hex(masterHex()) });
    const picture = await odin.picture("analyst");
    assert.equal(picture.ledgerOk, true);
    assert.ok(picture.ledgerLength >= 3, "bootstrap entries present");

    const asked = await odin.ask("analyst", "Is the east relay degraded?");
    assert.equal(asked.ok, true);
    assert.ok(asked.answer.length > 0);

    const drafted = await odin.draft("analyst");
    assert.equal(drafted.ok, true);
    const course = drafted.picture.courses.find((item) => !("redacted" in item) && item.status === "draft");
    assert.ok(course && !("redacted" in course));

    const approved = await odin.decide("commander", (course as { id: string }).id, "approve");
    assert.equal(approved.ok, true);

    const sent = await odin.sendTraffic("commander", "Harbor Civil", "Welfare check.");
    assert.equal(sent.ok, true);
    const filed = await odin.observe("commander", "Commander note for the ledger.");
    assert.equal(filed.ok, true);

    const verify = await odin.verify();
    assert.equal(verify.ok, true, `chain must verify end to end over GCM envelopes: ${verify.reason}`);
    const finalPicture = await odin.picture("commander");
    assert.equal(finalPicture.ledgerOk, true);
    assert.ok(finalPicture.ledgerLength >= 7);
  });
});
