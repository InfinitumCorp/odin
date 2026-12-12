/**
 * Idempotency keys for the ODIN° write routes. A client that retries a POST after a dropped
 * connection sends the same `Idempotency-Key` and gets the first answer back, so a field note,
 * decision or message is filed once, not twice.
 *
 * - The key is per caller and per route. The scope is a SHA-256 of the verified Cumulus ID subject,
 *   the route and the key, so no token or credential is ever stored, and a retry that carries a
 *   renewed session token still lands on the first answer instead of writing a second record.
 * - The same key with a different body is refused (422). It is not replayed.
 * - A second request with the same key while the first is still running is refused (409).
 * - Only answers below 500 are kept. A server error is not stored, so a retry runs again.
 *   A sign-in or rate-limit refusal never occupies a key at all: the route answers those before
 *   the key is read, so a retry that waits out `retry-after` or signs in properly runs the write.
 * - Kept for 15 minutes, at most 500 keys per isolate. Memory only: a restart forgets them.
 */
import { PayloadTooLargeError, readBoundedJson } from "./body.ts";

export const IDEMPOTENCY_HEADER = "idempotency-key";
export const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
export const IDEMPOTENCY_MAX_KEYS = 500;
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export type IdempotencyKeyRead = { ok: true; key: string | null } | { ok: false; error: string };

/** Reads the header. Absent is fine (no replay protection). Present but malformed is refused. */
export function readIdempotencyKey(request: Request): IdempotencyKeyRead {
  const raw = request.headers.get(IDEMPOTENCY_HEADER);
  if (raw === null) return { ok: true, key: null };
  if (!KEY_PATTERN.test(raw)) {
    return { ok: false, error: "Idempotency-Key must be 8 to 128 letters, digits, dots, colons, dashes or underscores." };
  }
  return { ok: true, key: raw };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface Replay {
  fingerprint: string;
  status: number;
  headers: [string, string][];
  body: string;
  storedAt: number;
}

export class IdempotencyStore {
  private readonly replays = new Map<string, Replay>();
  private readonly running = new Set<string>();

  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  /** Test seam and operator reset: forgets every stored answer. */
  clear(): void {
    this.replays.clear();
    this.running.clear();
  }

  get size(): number {
    return this.replays.size;
  }

  private prune(): void {
    const cutoff = this.now() - IDEMPOTENCY_TTL_MS;
    for (const [id, replay] of this.replays) {
      if (replay.storedAt < cutoff) this.replays.delete(id);
    }
    // Map keeps insertion order, so the oldest keys go first when the cap is reached.
    while (this.replays.size >= IDEMPOTENCY_MAX_KEYS) {
      const oldest = this.replays.keys().next().value;
      if (oldest === undefined) break;
      this.replays.delete(oldest);
    }
  }

  /**
   * Runs `work` once per (scope, key). `fingerprint` identifies the request body. Returns the
   * stored answer when the same request was already answered.
   */
  async run(scope: string, fingerprint: string, work: () => Promise<Response>): Promise<Response> {
    this.prune();
    const seen = this.replays.get(scope);
    if (seen) {
      if (seen.fingerprint !== fingerprint) {
        return Response.json(
          { ok: false, error: "This Idempotency-Key was already used for a different request." },
          { status: 422, headers: { "cache-control": "no-store" } },
        );
      }
      return new Response(seen.body, { status: seen.status, headers: [...seen.headers, ["idempotent-replayed", "true"]] });
    }
    if (this.running.has(scope)) {
      return Response.json(
        { ok: false, error: "A request with this Idempotency-Key is still in progress." },
        { status: 409, headers: { "cache-control": "no-store" } },
      );
    }
    this.running.add(scope);
    try {
      const response = await work();
      // Kept: anything below 500 except a rate-limit refusal. A 429 means the route never
      // ran, so a retry that waits out `retry-after` must reach the limiter again, not get
      // the stale refusal replayed for the rest of the TTL.
      if (response.status < 500 && response.status !== 429) {
        const body = await response.clone().text();
        const headers: [string, string][] = [];
        response.headers.forEach((value, key) => headers.push([key, value]));
        this.replays.set(scope, { fingerprint, status: response.status, headers, body, storedAt: this.now() });
      }
      return response;
    } finally {
      this.running.delete(scope);
    }
  }
}

/** The process-wide store for the isolate. */
export const idempotency = new IdempotencyStore();

/**
 * Wraps one write. With no key the request runs as it always did. A body too large to read is not
 * wrapped either, so the route's own 413 answers it.
 *
 * `caller` is the verified subject (for example the Cumulus ID `sub`), not a bearer token: bearer
 * tokens are short-lived, so scoping on one would give a renewed session a fresh scope and let the
 * same retry file its record twice. The subject is stable across that caller's sessions. Call this
 * only after sign-in has answered, so a refusal never occupies or replays a key.
 */
export async function withIdempotency(
  request: Request,
  path: string,
  caller: string,
  work: () => Promise<Response>,
  store: IdempotencyStore = idempotency,
): Promise<Response> {
  const read = readIdempotencyKey(request);
  if (!read.ok) return Response.json({ ok: false, error: read.error }, { status: 400, headers: { "cache-control": "no-store" } });
  if (read.key === null) return work();
  let parsed: unknown;
  try {
    parsed = await readBoundedJson(request.clone());
  } catch (error) {
    if (error instanceof PayloadTooLargeError) return work();
    throw error;
  }
  const scope = await sha256Hex(`${caller}\n${path}\n${read.key}`);
  return store.run(scope, JSON.stringify(parsed), work);
}
