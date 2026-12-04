import type { Entry } from "./ledger.ts";
import type { LedgerStore } from "./store.ts";

/**
 * The part of single-writer key-value storage this store needs. A Durable Object's `storage`
 * has this shape, so the store can sit behind a Durable Object with no change to the ledger.
 */
export interface KeyValueStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  /** Writes every entry in one call. Durable Object storage applies one `put` atomically. */
  put(entries: Record<string, unknown>): Promise<void>;
}

const LENGTH_KEY = "ledger:length";
const entryKey = (seq: number) => `ledger:entry:${String(seq).padStart(12, "0")}`;

/**
 * Firmament ledger rows in a single-writer store. Each append writes the entry and the new
 * length in one `put`, so a crash cannot leave a row without its length or the reverse.
 *
 * One instance per storage. A Durable Object has one, and its input gates keep storage calls
 * in order. The check and the write in `append` run one at a time inside this instance, so two
 * ledgers that share this store cannot both take the same length. Two instances over one
 * storage are not safe: each has its own queue, and the check and the write can interleave.
 *
 * Not wired in yet: the Worker still uses MemoryStore. Wiring it needs a Durable Object
 * binding and a migration in wrangler.toml, and a decision on how the exercise world is kept
 * (see docs/PROGRESS.md, "Open").
 */
export class DurableLedgerStore implements LedgerStore {
  private readonly storage: KeyValueStorage;
  /** Appends run one at a time on this instance, so the length check and the write cannot interleave. */
  private writing: Promise<unknown> = Promise.resolve();

  constructor(storage: KeyValueStorage) {
    this.storage = storage;
  }

  async length(): Promise<number> {
    return (await this.storage.get<number>(LENGTH_KEY)) ?? 0;
  }

  async last(): Promise<Entry | undefined> {
    const length = await this.length();
    if (length === 0) return undefined;
    const row = await this.storage.get<Entry>(entryKey(length - 1));
    // A length with no row behind it is a broken store, not an empty ledger.
    if (!row) throw new Error("Firmament: the ledger head is missing from storage");
    return row;
  }

  append(entry: Entry, expectedLength: number): Promise<boolean> {
    if (entry.seq !== expectedLength) {
      return Promise.reject(new Error("Firmament: an entry's seq must equal the length it is appended at"));
    }
    const write = this.writing.then(async () => {
      if ((await this.length()) !== expectedLength) return false;
      await this.storage.put({ [entryKey(expectedLength)]: entry, [LENGTH_KEY]: expectedLength + 1 });
      return true;
    });
    // A failed write must not block the writes queued behind it.
    this.writing = write.catch(() => undefined);
    return write;
  }

  async all(): Promise<Entry[]> {
    const length = await this.length();
    const rows: Entry[] = [];
    for (let seq = 0; seq < length; seq++) {
      const row = await this.storage.get<Entry>(entryKey(seq));
      // Verification reads every row. A missing one must fail loudly, not shorten the chain.
      if (!row) throw new Error(`Firmament: ledger row ${seq} is missing from storage`);
      rows.push(row);
    }
    return rows;
  }
}
