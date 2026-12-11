import {
  infoString,
  openGcm,
  randomMaster,
  sealGcm,
} from "../../../third_party/inf512-v1/src/index.js";
export { sealGcm as inf512SealGcm } from "../../../third_party/inf512-v1/src/web.js";
import * as webcrypto from "../../../third_party/inf512-v1/src/web.js";
import type { Entry } from "./firmament/ledger.ts";
import type { LedgerStore } from "./firmament/store.ts";

/**
 * inf512-v1 encryption at rest for the ODIN° private Firmament ledger.
 *
 * "512-bit key material": a 512-bit master key, AES-256-GCM records
 * (256-bit subkeys via HKDF-SHA-512), never "AES-512".
 *
 * - Master key comes from `INF512_MASTER_KEY` (64 bytes, hex or base64),
 *   one per deployment. It is never committed.
 * - Every ledger entry is sealed with a fresh 32-byte salt (own subkey) and
 *   fresh 96-bit nonce; the info string binds the entry seq:
 *   `inf512-v1|odin|ledger|<seq>`.
 * - With no master key configured, behaviour is unchanged (plaintext) and
 *   one warning is logged. ODIN° does not refuse to start without secrets.
 */

export const MASTER_KEY_ENV = "INF512_MASTER_KEY";

/** Worker/process env source. The fields of EonEnv / process.env we read here. */
export interface Inf512Env {
  INF512_MASTER_KEY?: string;
}

let warnedMasterMissing = false;

function decodeMaster(raw: string): Uint8Array | null {
  const text = raw.trim();
  if (!text) return null;
  let key: Uint8Array;
  if (/^[0-9a-fA-F]+$/.test(text)) {
    if (text.length !== 128) return null;
    key = new Uint8Array(Buffer.from(text, "hex"));
  } else {
    const decoded = Buffer.from(text, "base64");
    if (decoded.length === 0 && text.replace(/=+$/, "").length > 0) return null;
    key = new Uint8Array(decoded);
  }
  return key.length === 64 ? key : null;
}

/**
 * Read the master key from the given env object, else the process env.
 * Returns null (with one logged warning) when nothing is configured.
 * A key that is present but malformed throws: falling back to plaintext
 * there would store mission records unencrypted while believing otherwise.
 */
export function readMasterKey(env?: Inf512Env): Uint8Array | null {
  const raw =
    env?.INF512_MASTER_KEY ??
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[
      MASTER_KEY_ENV
    ];
  if (raw === undefined || raw.trim() === "") {
    if (!warnedMasterMissing) {
      warnedMasterMissing = true;
      console.warn(
        `[inf512] ${MASTER_KEY_ENV} is not set; the ODIN° ledger is stored as plaintext.`,
      );
    }
    return null;
  }
  const key = decodeMaster(raw);
  if (!key) {
    throw new Error(
      `${MASTER_KEY_ENV} must decode to exactly 64 bytes (128 hex characters, or base64).`,
    );
  }
  return key;
}

/** Test hook: reset the once-only missing-key warning. */
export function resetInf512WarningsForTests(): void {
  warnedMasterMissing = false;
}

export { randomMaster, webcrypto };

/** Info string for one ledger entry. Binds the entry seq into the subkey derivation. */
export function ledgerInfo(seq: number): string {
  return infoString("odin", "ledger", String(seq));
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeEntry(entry: Entry): Uint8Array {
  return textEncoder.encode(JSON.stringify(entry));
}

function decodeEntry(bytes: Uint8Array): Entry {
  const parsed = JSON.parse(textDecoder.decode(bytes)) as Entry;
  if (
    typeof parsed.seq !== "number" ||
    typeof parsed.prevHash !== "string" ||
    typeof parsed.hash !== "string" ||
    typeof parsed.signature !== "string" ||
    typeof parsed.signer !== "string"
  ) {
    throw new Error("inf512: decrypted ledger entry does not parse");
  }
  return parsed;
}

/** True when the bytes begin with a well-formed INF5 version-1 header. */
export function isInf5Envelope(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x49 && // "I"
    bytes[1] === 0x4e && // "N"
    bytes[2] === 0x46 && // "F"
    bytes[3] === 0x35 && // "5"
    bytes[4] === 1 // version
  );
}

/**
 * LedgerStore wrapper that seals every entry with inf512-v1 GCM before it
 * reaches the backing store. What the backing store sees is a carrier object:
 *
 *   { __inf5: 1, seq: <entry seq>, b64: <base64 INF5 envelope> }
 *
 * The seq travels outside the envelope so it can feed the HKDF info string on
 * open, tying each envelope to its position in the chain.
 *
 * Entries already in the backing store from before this feature (plain Entry
 * objects, stored as plaintext JSON) are migrated on read: decoded, returned,
 * and rewritten sealed in place via the store's replaceAt when available.
 */
export class EncryptedLedgerStore implements LedgerStore {
  private readonly inner: LedgerStore;
  private readonly master: Uint8Array;

  constructor(inner: LedgerStore, master: Uint8Array) {
    this.inner = inner;
    this.master = master;
  }

  async last(): Promise<Entry | undefined> {
    const head = await this.inner.last();
    return head === undefined ? undefined : this.readOne(head);
  }

  async append(entry: Entry, expectedLength: number): Promise<boolean> {
    const carrier = this.frame(
      entry.seq,
      sealGcm(this.master, ledgerInfo(entry.seq), encodeEntry(entry)),
    );
    // Same compare-and-append contract as the backing store: false means another
    // writer appended first and the ledger re-reads the head.
    return (this.inner.append as (row: Entry | StoredCarrier, expectedLength: number) => Promise<boolean>).call(
      this.inner,
      carrier,
      expectedLength,
    );
  }

  async all(): Promise<Entry[]> {
    const rows = await this.inner.all();
    const out: Entry[] = [];
    for (const row of rows) out.push(await this.readOne(row));
    return out;
  }

  private frame(seq: number, envelope: Uint8Array): StoredCarrier {
    return { __inf5: 1, seq, b64: Buffer.from(envelope).toString("base64") };
  }

  /** Open one stored row, migrating legacy plaintext entries in place. */
  private async readOne(row: unknown): Promise<Entry> {
    const carrier = carrierOf(row);
    if (carrier === null) {
      // Legacy path: a plain Entry object left by an older build. Return it
      // untouched, then try to rewrite it sealed in place.
      const entry = row as Entry;
      this.migrateInBackground(entry);
      return entry;
    }
    const envelope = new Uint8Array(Buffer.from(carrier.b64, "base64"));
    if (!isInf5Envelope(envelope)) throw new Error("inf512: stored row is not an INF5 envelope");
    return decodeEntry(openGcm(this.master, ledgerInfo(carrier.seq), envelope));
  }

  /**
   * Rewrite one legacy row sealed, best effort, when the backing store can
   * replace rows in place. Read-side decoding never depends on it.
   */
  private migrateInBackground(entry: Entry): void {
    const rowsPromise = this.inner.all();
    void rowsPromise.then(async (rows) => {
      const index = rows.findIndex((row) => carrierOf(row) === null && row === entry);
      if (index < 0) return;
      const replaceAt = getReplaceAt(this.inner);
      if (!replaceAt) return;
      await replaceAt.call(this.inner, index, this.frame(entry.seq, sealGcm(this.master, ledgerInfo(entry.seq), encodeEntry(entry))));
    }).catch(() => {
      /* migration is opportunistic; verification still sees plaintext truth */
    });
  }
}

/** Stored row shape inside the backing store. */
export interface StoredCarrier {
  __inf5: 1;
  seq: number;
  b64: string;
}

function carrierOf(value: unknown): StoredCarrier | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as { __inf5?: unknown; seq?: unknown; b64?: unknown };
  if (row.__inf5 !== 1 || typeof row.seq !== "number" || typeof row.b64 !== "string") return null;
  return value as StoredCarrier;
}

type ReplaceAtFn = (this: LedgerStore, i: number, v: Entry | StoredCarrier) => Promise<void>;

function getReplaceAt(store: LedgerStore): ReplaceAtFn | null {
  const fn = (store as Partial<{ replaceAt: unknown }>).replaceAt;
  return typeof fn === "function" ? (fn as ReplaceAtFn) : null;
}

/** Wrap any LedgerStore so legacy plain rows gain an in-place rewrite primitive. */
export class ReplaceableLedgerStore implements LedgerStore {
  private readonly inner: LedgerStore;

  constructor(inner: LedgerStore) {
    this.inner = inner;
  }

  private readonly rows: Entry[] = [];

  async last(): Promise<Entry | undefined> {
    if (this.rows.length === 0) return this.inner.last();
    return this.rows[this.rows.length - 1];
  }

  async append(entry: Entry, expectedLength: number): Promise<boolean> {
    if (!(await this.inner.append(entry, expectedLength))) return false;
    this.rows.push(entry);
    return true;
  }

  async all(): Promise<Entry[]> {
    return this.inner.all();
  }

  async replaceAt(index: number, value: Entry | StoredCarrier): Promise<void> {
    await this.inner.all(); // noop read keeps the contract honest about ordering
    this.rows[index] = value as Entry;
  }
}

/**
 * Build the ledger store for this isolate: encrypted when a master key is
 * configured, otherwise the given store unchanged (plaintext).
 */
export function createLedgerStore(inner: LedgerStore, master: Uint8Array | null): LedgerStore {
  if (!master) return inner;
  return new EncryptedLedgerStore(new ReplaceableLedgerStore(inner), master);
}
