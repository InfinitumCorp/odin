/**
 * Request rate limits for the ODIN° exercise API.
 *
 * Two layers, both fixed-window:
 *   - per client address, on every request to the Worker (before any sign-in work), and
 *   - per verified Cumulus ID subject, on every signed route (after sign-in, so a shared address
 *     does not share one person's budget).
 *
 * Each rule has its own Workers rate-limit binding, because a binding's limit is fixed in
 * wrangler.toml (`[[ratelimits]]`) and cannot be passed per call:
 *   ODIN_RATE_ADDRESS (300 a minute), ODIN_RATE_READ (240), ODIN_RATE_WRITE (60).
 * A binding that is declared decides for its rule. A rule with no binding counts in the isolate,
 * which is a floor, not a global limit. A refusal is 429 with `retry-after`. Refused requests do
 * no ledger or picture work.
 */

/** The shape of a Workers rate-limit binding: `limit({ key })` answers whether the key may proceed. */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Binding names as declared in wrangler.toml. Each matches the limit in its `[[ratelimits]]` entry. */
export type RateBindingName = "ODIN_RATE_ADDRESS" | "ODIN_RATE_READ" | "ODIN_RATE_WRITE";

export interface RateLimitEnv {
  ODIN_RATE_ADDRESS?: RateLimitBinding;
  ODIN_RATE_READ?: RateLimitBinding;
  ODIN_RATE_WRITE?: RateLimitBinding;
}

export interface RateRule {
  name: string;
  max: number;
  windowMs: number;
  binding: RateBindingName;
}

export const RULES = {
  /** Every request from one client address, any route. */
  address: { name: "address", max: 300, windowMs: 60_000, binding: "ODIN_RATE_ADDRESS" },
  /** Signed picture, feed, ledger and session reads, per subject. */
  read: { name: "read", max: 240, windowMs: 60_000, binding: "ODIN_RATE_READ" },
  /** Signed writes (ask, decisions, tasks, traffic, observations, courses), per subject. */
  write: { name: "write", max: 60, windowMs: 60_000, binding: "ODIN_RATE_WRITE" },
} as const satisfies Record<string, RateRule>;

export type RateDecision = { ok: true } | { ok: false; retryAfter: number };

interface Window {
  start: number;
  count: number;
}

const MAX_KEYS = 10_000;

/** Counts requests per key in fixed windows. Bounded: at most MAX_KEYS keys are kept. */
export class RateStore {
  private readonly windows = new Map<string, Window>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Counts one request for `key` under `rule`. The store alone, without any binding. */
  consume(rule: RateRule, key: string): RateDecision {
    const now = this.now();
    const id = `${rule.name}\u0000${key}`;
    let window = this.windows.get(id);
    if (!window || now - window.start >= rule.windowMs) {
      window = { start: now, count: 0 };
      this.windows.set(id, window);
      this.trim(now);
    }
    window.count += 1;
    if (window.count <= rule.max) return { ok: true };
    const retryAfter = Math.max(1, Math.ceil((window.start + rule.windowMs - now) / 1000));
    return { ok: false, retryAfter };
  }

  /** Keeps the map bounded: expired windows go first, then the oldest keys. */
  private trim(now: number) {
    if (this.windows.size <= MAX_KEYS) return;
    for (const [id, window] of this.windows) {
      if (this.windows.size <= MAX_KEYS) break;
      if (now - window.start >= 60_000) this.windows.delete(id);
    }
    for (const id of this.windows.keys()) {
      if (this.windows.size <= MAX_KEYS) break;
      this.windows.delete(id);
    }
  }
}

/** The per-isolate store used when a request does not bring its own (the Worker's default). */
export const defaultRates = new RateStore();

/**
 * Counts one request under `rule` for `key`. The rule's binding decides when it is configured,
 * otherwise the store does. A binding that fails is treated as a refusal (fail closed).
 */
export async function consumeRate(
  rule: RateRule,
  key: string,
  env: RateLimitEnv = {},
  store: RateStore = defaultRates,
): Promise<RateDecision> {
  const binding = env[rule.binding];
  if (binding) {
    try {
      const { success } = await binding.limit({ key: `${rule.name}:${key}` });
      return success ? { ok: true } : { ok: false, retryAfter: Math.ceil(rule.windowMs / 1000) };
    } catch {
      console.error("ODIN° rate limiter binding failed");
      return { ok: false, retryAfter: 1 };
    }
  }
  return store.consume(rule, key);
}

/** The client address Cloudflare saw. Requests without one share the "unknown" bucket. */
export function clientAddress(request: Request): string {
  return request.headers.get("cf-connecting-ip")?.trim() || "unknown";
}
