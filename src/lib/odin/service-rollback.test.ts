import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Entry } from "./firmament/ledger.ts";
import type { LedgerStore } from "./firmament/store.ts";
import { createOdin } from "./service.ts";

/** A ledger store that can be told to fail its next write, the way durable storage can. */
class FlakyStore implements LedgerStore {
  rows: Entry[] = [];
  failNext = false;
  async last() {
    return this.rows[this.rows.length - 1];
  }
  async append(entry: Entry, expectedLength: number) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("storage unavailable");
    }
    if (this.rows.length !== expectedLength) return false;
    this.rows.push(entry);
    return true;
  }
  async all() {
    return this.rows.slice();
  }
}

// A fixed clock: no simulated time passes, so the picture is the same from one call to the next.
const FIXED = () => new Date("2026-12-03T09:00:00Z");

describe("ODIN° a failed ledger write leaves the picture as it was", () => {
  it("rolls back a FABRIC™ message the ledger could not record, and the chain still verifies", async () => {
    const store = new FlakyStore();
    const odin = await createOdin({ now: FIXED, store });
    const before = JSON.stringify(await odin.picture("commander", false));
    const rowsBefore = store.rows.length;

    store.failNext = true;
    await assert.rejects(odin.sendTraffic("analyst", "Harbor Civil", "Test message that must not appear."), /storage unavailable/);

    assert.equal(JSON.stringify(await odin.picture("commander", false)), before);
    assert.equal(store.rows.length, rowsBefore);
    assert.equal((await odin.verify()).ok, true);
  });

  it("does not let one failed change undo a change that ran alongside it", async () => {
    const store = new FlakyStore();
    const odin = await createOdin({ now: FIXED, store });

    // Two requests overlap in one isolate. The first write fails; the second must still land.
    store.failNext = true;
    const [first, second] = await Promise.allSettled([
      odin.observe("analyst", "First note, whose write fails."),
      odin.observe("analyst", "Second note, written after."),
    ]);
    assert.equal(first!.status, "rejected");
    assert.equal(second!.status, "fulfilled");

    const picture = await odin.picture("analyst", false);
    const texts = picture.observations.map((o) => ("note" in o ? o.note : ""));
    assert.ok(texts.includes("Second note, written after."), "the second note is on the picture");
    assert.ok(!texts.includes("First note, whose write fails."), "the failed note is not");
    assert.ok(store.rows.some((r) => String(r.payload.summary).includes("Second note, written after.")));
    assert.equal((await odin.verify()).ok, true);
  });

  it("rolls back a field note the same way, and the service carries on after the failure", async () => {
    const store = new FlakyStore();
    const odin = await createOdin({ now: FIXED, store });
    const before = await odin.picture("analyst", false);

    store.failNext = true;
    await assert.rejects(odin.observe("analyst", "A note the ledger never took."), /storage unavailable/);
    const after = await odin.picture("analyst", false);
    assert.equal(after.observations.length, before.observations.length);

    const filed = await odin.observe("analyst", "A note filed after the failure.");
    assert.equal(filed.ok, true);
    assert.equal((await odin.verify()).ok, true);
    assert.equal(store.rows.length > 0, true);
  });
});
