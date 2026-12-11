import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateSigner } from "./keys.ts";
import { Ledger, type Entry, type RecordInput } from "./ledger.ts";
import { DurableLedgerStore, type KeyValueStorage } from "./durable-store.ts";

const RECORD: RecordInput = {
  type: "audit",
  product: "odin",
  actor: "CID-EX-ANALYST",
  subject: "ask",
  payload: { summary: "A sighting, filed.", classification: "SECRET" },
};

/** Storage whose reads yield, the way a Worker isolate interleaves requests. Each put is atomic. */
class YieldingStorage implements KeyValueStorage {
  readonly data = new Map<string, unknown>();
  puts = 0;
  async get<T>(key: string) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    return this.data.get(key) as T | undefined;
  }
  async put(entries: Record<string, unknown>) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    this.puts += 1;
    for (const [key, value] of Object.entries(entries)) this.data.set(key, value);
  }
}

const entryAt = (seq: number): Entry => ({
  ...RECORD,
  seq,
  prevHash: "0".repeat(64),
  timestamp: "2026-12-03T12:00:00.000Z",
  signer: "k",
  hash: String(seq).padStart(64, "0"),
  signature: "s",
});

describe("Firmament ledger in durable storage", () => {
  it("is empty to begin with, and reads back what was appended", async () => {
    const store = new DurableLedgerStore(new YieldingStorage());
    assert.equal(await store.length(), 0);
    assert.equal(await store.last(), undefined);
    assert.equal(await store.append(entryAt(0), 0), true);
    assert.equal(await store.length(), 1);
    assert.deepEqual((await store.last())?.seq, 0);
    assert.deepEqual((await store.all()).map((e) => e.seq), [0]);
  });

  it("refuses an append made against a stale length, and writes nothing", async () => {
    const storage = new YieldingStorage();
    const store = new DurableLedgerStore(storage);
    await store.append(entryAt(0), 0);
    const puts = storage.puts;
    assert.equal(await store.append(entryAt(0), 0), false);
    assert.equal(storage.puts, puts);
    assert.equal(await store.length(), 1);
  });

  it("refuses an entry whose seq does not match the length it is appended at", async () => {
    const store = new DurableLedgerStore(new YieldingStorage());
    await assert.rejects(store.append(entryAt(3), 0), /seq must equal/);
  });

  it("fails loudly when the length says a row exists and it does not", async () => {
    const storage = new YieldingStorage();
    const store = new DurableLedgerStore(storage);
    await store.append(entryAt(0), 0);
    storage.data.delete("ledger:entry:000000000000");
    await assert.rejects(store.all(), /ledger row 0 is missing/);
    await assert.rejects(store.last(), /ledger head is missing/);
  });

  it("keeps one unbroken chain when two ledgers share one durable store", async () => {
    const owner = generateSigner();
    const store = new DurableLedgerStore(new YieldingStorage());
    // One store per storage, as in a Durable Object: both ledgers write through it.
    const first = new Ledger(store, { authorizedSigners: [owner.publicKey] });
    const second = new Ledger(store, { authorizedSigners: [owner.publicKey] });
    const writes = Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second).append(RECORD, owner));
    const written = await Promise.all(writes);
    assert.deepEqual(written.map((e) => e.seq).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i));
    assert.deepEqual(await second.verify(), { ok: true, length: 20 });
  });

  it("survives a new ledger over the same storage: the chain verifies after a restart", async () => {
    const owner = generateSigner();
    const storage = new YieldingStorage();
    const before = new Ledger(new DurableLedgerStore(storage), { authorizedSigners: [owner.publicKey] });
    await before.append(RECORD, owner);
    await before.append(RECORD, owner);
    const after = new Ledger(new DurableLedgerStore(storage), { authorizedSigners: [owner.publicKey] });
    await after.append(RECORD, owner);
    assert.deepEqual(await after.verify(), { ok: true, length: 3 });
  });
});
