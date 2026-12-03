import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canonicalize, sha256Hex } from "./canonical.ts";
import { generateSigner } from "./keys.ts";
import { GENESIS, Ledger, type Entry, type RecordInput } from "./ledger.ts";
import { MemoryStore, type LedgerStore } from "./store.ts";
import { merkleRoot } from "./merkle.ts";

const RECORD: RecordInput = {
  type: "audit",
  product: "odin",
  actor: "CID-EX-ANALYST",
  subject: "ask",
  payload: { summary: "A sighting, filed.", classification: "SECRET" },
};

/** A store that serves whatever rows the test gives it. Verification reads only from the store. */
class ServedStore implements LedgerStore {
  private readonly rows: Entry[];
  constructor(rows: Entry[]) {
    this.rows = rows;
  }
  async last() {
    return this.rows[this.rows.length - 1];
  }
  async append(entry: Entry) {
    this.rows.push(entry);
  }
  async all() {
    return this.rows.map((row) => ({ ...row }));
  }
}

/** Rebuilds an entry's hash and signature after an edit, so only the signer is in question. */
function forge(entry: Entry, edit: Partial<Entry>, signer: ReturnType<typeof generateSigner>): Entry {
  const body = {
    seq: entry.seq,
    prevHash: entry.prevHash,
    timestamp: entry.timestamp,
    signer: signer.publicKey,
    type: entry.type,
    product: entry.product,
    actor: entry.actor,
    subject: entry.subject,
    payload: entry.payload,
    ...edit,
  };
  const hash = sha256Hex(canonicalize(body));
  return { ...entry, ...edit, signer: signer.publicKey, hash, signature: signer.sign(hash) };
}

describe("Firmament ledger", () => {
  it("chains and verifies entries signed by an authorized signer", async () => {
    const signer = generateSigner();
    const ledger = new Ledger(new MemoryStore(), { authorizedSigners: [signer.publicKey] });
    const first = await ledger.append(RECORD, signer);
    const second = await ledger.append({ ...RECORD, subject: "decide" }, signer);
    assert.equal(first.prevHash, GENESIS);
    assert.equal(second.prevHash, first.hash);
    assert.equal(second.seq, 1);
    assert.deepEqual(await ledger.verify(), { ok: true, length: 2 });
    assert.match(await ledger.root(), /^[0-9a-f]{64}$/);
  });

  it("refuses a write from a signer that is not authorized", async () => {
    const owner = generateSigner();
    const intruder = generateSigner();
    const ledger = new Ledger(new MemoryStore(), { authorizedSigners: [owner.publicKey] });
    await assert.rejects(ledger.append(RECORD, intruder), /not authorized/);
    assert.equal((await ledger.entries()).length, 0);
  });

  it("fails closed when no signer is authorized: no writes, and verify is not ok", async () => {
    const signer = generateSigner();
    const ledger = new Ledger(new MemoryStore(), { authorizedSigners: [] });
    await assert.rejects(ledger.append(RECORD, signer), /not authorized/);
    const verdict = await ledger.verify();
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, "no authorized signer");
  });

  it("detects an altered payload", async () => {
    const signer = generateSigner();
    const seeded = new Ledger(new MemoryStore(), { authorizedSigners: [signer.publicKey] });
    await seeded.append(RECORD, signer);
    await seeded.append({ ...RECORD, subject: "decide" }, signer);
    const rows = await seeded.entries();
    rows[0] = { ...rows[0]!, payload: { summary: "Nothing was filed.", classification: "CUI" } };
    const verdict = await new Ledger(new ServedStore(rows), { authorizedSigners: [signer.publicKey] }).verify();
    assert.deepEqual(verdict, { ok: false, length: 2, brokenAt: 0, reason: "entry contents altered" });
  });

  it("detects a broken chain link", async () => {
    const signer = generateSigner();
    const seeded = new Ledger(new MemoryStore(), { authorizedSigners: [signer.publicKey] });
    await seeded.append(RECORD, signer);
    await seeded.append({ ...RECORD, subject: "decide" }, signer);
    const rows = await seeded.entries();
    rows[1] = { ...rows[1]!, prevHash: "1".repeat(64) };
    const verdict = await new Ledger(new ServedStore(rows), { authorizedSigners: [signer.publicKey] }).verify();
    assert.equal(verdict.ok, false);
    assert.equal(verdict.brokenAt, 1);
    assert.equal(verdict.reason, "chain link broken");
  });

  it("detects a sequence gap or reorder", async () => {
    const signer = generateSigner();
    const seeded = new Ledger(new MemoryStore(), { authorizedSigners: [signer.publicKey] });
    await seeded.append(RECORD, signer);
    await seeded.append({ ...RECORD, subject: "decide" }, signer);
    const rows = (await seeded.entries()).reverse();
    const verdict = await new Ledger(new ServedStore(rows), { authorizedSigners: [signer.publicKey] }).verify();
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, "sequence gap or reorder");
  });

  it("rejects a re-signed forgery made with a key that is not authorized", async () => {
    const owner = generateSigner();
    const attacker = generateSigner();
    const seeded = new Ledger(new MemoryStore(), { authorizedSigners: [owner.publicKey] });
    await seeded.append(RECORD, owner);
    const rows = await seeded.entries();
    const forged = forge(rows[0]!, { payload: { summary: "Forged.", classification: "CUI" } }, attacker);
    const verdict = await new Ledger(new ServedStore([forged]), { authorizedSigners: [owner.publicKey] }).verify();
    assert.deepEqual(verdict, { ok: false, length: 1, brokenAt: 0, reason: "unauthorized signer" });
  });

  it("rejects a signature made by one key and attributed to another", async () => {
    const owner = generateSigner();
    const other = generateSigner();
    const seeded = new Ledger(new MemoryStore(), { authorizedSigners: [owner.publicKey, other.publicKey] });
    await seeded.append(RECORD, owner);
    const rows = await seeded.entries();
    const spoofed = { ...rows[0]!, signer: other.publicKey };
    const verdict = await new Ledger(new ServedStore([spoofed]), {
      authorizedSigners: [owner.publicKey, other.publicKey],
    }).verify();
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, "entry contents altered");
  });
});

describe("Firmament ledger under concurrent writes", () => {
  /** A store whose reads and writes yield, the way a Worker isolate interleaves requests. */
  class YieldingStore implements LedgerStore {
    private readonly rows: Entry[] = [];
    async last() {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return this.rows[this.rows.length - 1];
    }
    async append(entry: Entry) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      this.rows.push(entry);
    }
    async all() {
      return this.rows.slice();
    }
  }

  it("keeps one unbroken chain when many writes arrive at once", async () => {
    const owner = generateSigner();
    const ledger = new Ledger(new YieldingStore(), { authorizedSigners: [owner.publicKey] });
    await Promise.all(Array.from({ length: 25 }, () => ledger.append(RECORD, owner)));
    assert.equal((await ledger.entries()).length, 25);
    assert.deepEqual(await ledger.verify(), { ok: true, length: 25 });
  });
});

describe("Firmament Merkle root", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const C = "c".repeat(64);

  it("does not give a list and the same list with its last entry repeated the same root", () => {
    assert.notEqual(merkleRoot([A, B, C]), merkleRoot([A, B, C, C]));
  });

  it("changes when any entry changes or is reordered", () => {
    const root = merkleRoot([A, B, C]);
    assert.notEqual(root, merkleRoot([A, C, B]));
    assert.notEqual(root, merkleRoot([A, B, "d".repeat(64)]));
  });
});

