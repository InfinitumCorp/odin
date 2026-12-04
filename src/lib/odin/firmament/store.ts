import type { Entry } from "./ledger.ts";

export interface LedgerStore {
  last(): Promise<Entry | undefined>;
  /**
   * Stores the entry only if the ledger still holds exactly `expectedLength` entries.
   * `false` means another writer appended first; the caller re-reads the head and tries again.
   */
  append(entry: Entry, expectedLength: number): Promise<boolean>;
  all(): Promise<Entry[]>;
}

/** Process-local store. The ODIN° private ledger is not the public nexus. */
export class MemoryStore implements LedgerStore {
  private rows: Entry[] = [];

  async last() {
    return this.rows[this.rows.length - 1];
  }

  async append(entry: Entry, expectedLength: number) {
    if (this.rows.length !== expectedLength) return false;
    this.rows.push(entry);
    return true;
  }

  async all() {
    return this.rows.slice();
  }
}
