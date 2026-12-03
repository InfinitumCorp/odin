import { canonicalize, sha256Hex } from "./canonical.ts";
import { type Signer, verifySignature } from "./keys.ts";
import { merkleRoot } from "./merkle.ts";
import { type LedgerStore, MemoryStore } from "./store.ts";

/**
 * Private ODIN° instance of the Firmament ledger.
 * Mission records stay here. They are not written to the public nexus.
 */
export type RecordType =
  | "identity"
  | "grant"
  | "revoke"
  | "provenance"
  | "license"
  | "payment"
  | "audit"
  | "attestation";

export interface RecordInput {
  type: RecordType;
  product: string;
  actor: string;
  subject: string;
  payload: Record<string, unknown>;
}

export interface Entry extends RecordInput {
  seq: number;
  prevHash: string;
  timestamp: string;
  signer: string;
  hash: string;
  signature: string;
}

export interface VerifyResult {
  ok: boolean;
  length: number;
  brokenAt?: number;
  reason?: string;
}

export const GENESIS = "0".repeat(64);

const MAX_APPEND_ATTEMPTS = 16;

function entryBody(e: Omit<Entry, "hash" | "signature">) {
  const { seq, prevHash, timestamp, signer, type, product, actor, subject, payload } = e;
  return canonicalize({ seq, prevHash, timestamp, signer, type, product, actor, subject, payload });
}

const ENTRY_FIELDS = [
  "seq",
  "prevHash",
  "timestamp",
  "signer",
  "type",
  "product",
  "actor",
  "subject",
  "payload",
  "hash",
  "signature",
] as const;

/** True when the stored row has exactly the entry's fields, no more and no fewer. */
function hasExactlyEntryFields(entry: Entry): boolean {
  const keys = Object.keys(entry);
  return keys.length === ENTRY_FIELDS.length && ENTRY_FIELDS.every((field) => Object.hasOwn(entry, field));
}

export class Ledger {
  private readonly authorized: Set<string>;
  private readonly store: LedgerStore;
  private readonly clock: () => Date;
  /** Appends run one at a time. Each reads the head, so two overlapping writes would fork the chain. */
  private writing: Promise<unknown> = Promise.resolve();

  /**
   * Fails closed: a ledger with no authorized signer accepts no writes and verifies as broken.
   * There is no open mode.
   */
  constructor(
    store: LedgerStore = new MemoryStore(),
    options: { authorizedSigners: string[]; clock?: () => Date },
  ) {
    this.store = store;
    this.authorized = new Set(options.authorizedSigners);
    this.clock = options.clock ?? (() => new Date());
  }

  authorize(publicKey: string) {
    this.authorized.add(publicKey);
  }

  append(input: RecordInput, signer: Signer): Promise<Entry> {
    if (!this.authorized.has(signer.publicKey)) {
      return Promise.reject(new Error("Firmament: signer is not authorized to write to this ledger"));
    }
    const write = this.writing.then(async () => {
      // The store may be shared with another writer (another isolate). A conditional append
      // that loses the race is retried on the new head, so the chain never forks.
      for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt++) {
        const head = await this.store.last();
        const length = head ? head.seq + 1 : 0;
        const unsigned = {
          ...input,
          seq: length,
          prevHash: head ? head.hash : GENESIS,
          timestamp: this.clock().toISOString(),
          signer: signer.publicKey,
        };
        const body = entryBody(unsigned);
        const hash = sha256Hex(body);
        const entry: Entry = { ...unsigned, hash, signature: signer.sign(hash) };
        if (await this.store.append(entry, length)) return entry;
      }
      throw new Error("Firmament: the ledger head kept moving; the record was not written");
    });
    // A failed write must not block the writes queued behind it.
    this.writing = write.catch(() => undefined);
    return write;
  }

  async entries(): Promise<Entry[]> {
    return this.store.all();
  }

  async query(filter: Partial<Pick<Entry, "type" | "product" | "actor" | "subject">>): Promise<Entry[]> {
    return (await this.store.all()).filter((e) =>
      (Object.keys(filter) as (keyof typeof filter)[]).every((k) => e[k] === filter[k]),
    );
  }

  async verify(): Promise<VerifyResult> {
    const all = await this.store.all();
    if (this.authorized.size === 0) return { ok: false, length: all.length, reason: "no authorized signer" };
    let prev = GENESIS;
    for (let i = 0; i < all.length; i++) {
      const e = all[i]!;
      const fail = (reason: string): VerifyResult => ({ ok: false, length: all.length, brokenAt: i, reason });
      if (e.seq !== i) return fail("sequence gap or reorder");
      if (e.prevHash !== prev) return fail("chain link broken");
      // Only the fields the chain names may appear on a stored entry. An extra field is not covered
      // by the hash, so it would be an unverified change to what a reader sees.
      if (!hasExactlyEntryFields(e)) return fail("entry fields altered");
      const { hash, signature, ...rest } = e;
      if (sha256Hex(entryBody(rest)) !== hash) return fail("entry contents altered");
      if (!verifySignature(e.signer, hash, signature)) return fail("invalid signature");
      if (!this.authorized.has(e.signer)) return fail("unauthorized signer");
      prev = hash;
    }
    return { ok: true, length: all.length };
  }

  async root(): Promise<string> {
    return merkleRoot((await this.store.all()).map((e) => e.hash));
  }
}
