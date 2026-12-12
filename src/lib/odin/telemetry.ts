/**
 * Operational telemetry for the ODIN° exercise API: a schema version, bounded request counters and
 * structured event lines for refused requests.
 *
 * What is recorded is deliberately small. Route names are a fixed list, so the counters cannot grow
 * with caller input. No picture, question, note, subject, token or address is ever written here.
 * Event lines go to the Worker log only.
 */

/** The version of the ODIN° HTTP contract. Bumped only for a breaking change to a route or a body. */
export const API_VERSION = 1;

/** Every route the HTTP API knows, plus `other` for anything else. A caller cannot add a key. */
export const METRIC_ROUTES = [
  "health",
  "session",
  "picture",
  "feeds",
  "ledger",
  "metrics",
  "ask",
  "courses",
  "decisions",
  "tasks",
  "traffic",
  "observations",
  "other",
] as const;

export type MetricRoute = (typeof METRIC_ROUTES)[number];

export type RefusalReason = "sign-in" | "rate-limit" | "clearance" | "request" | "method" | "not-found" | "server";

export interface MetricsSnapshot {
  apiVersion: number;
  since: string;
  requests: number;
  byClass: { "2xx": number; "4xx": number; "5xx": number };
  byRoute: Record<MetricRoute, number>;
  refusals: Record<RefusalReason, number>;
}

function emptyRoutes(): Record<MetricRoute, number> {
  return Object.fromEntries(METRIC_ROUTES.map((route) => [route, 0])) as Record<MetricRoute, number>;
}

function emptyRefusals(): Record<RefusalReason, number> {
  return {
    "sign-in": 0,
    "rate-limit": 0,
    clearance: 0,
    request: 0,
    method: 0,
    "not-found": 0,
    server: 0,
  };
}

let started = new Date().toISOString();
let requests = 0;
let byClass = { "2xx": 0, "4xx": 0, "5xx": 0 };
let byRoute = emptyRoutes();
let refusals = emptyRefusals();

/** The route name for a metrics key. Anything not on the fixed list is `other`. */
export function metricRoute(path: string): MetricRoute {
  return (METRIC_ROUTES as readonly string[]).includes(path) ? (path as MetricRoute) : "other";
}

/** Why a response was refused, from its status. Null for a success. */
export function refusalReason(status: number): RefusalReason | null {
  if (status < 400) return null;
  if (status === 401) return "sign-in";
  if (status === 429) return "rate-limit";
  if (status === 403) return "clearance";
  if (status === 405) return "method";
  if (status === 404) return "not-found";
  // 422 is a reused Idempotency-Key with a different body: the caller's fault, not the service's.
  if (status === 413 || status === 400 || status === 422) return "request";
  return "server";
}

/**
 * Counts one answered request. A refusal (4xx or 5xx) is also written to the Worker log as one JSON
 * line, with its route, status and reason only.
 */
export function recordResponse(path: string, status: number): void {
  requests += 1;
  const route = metricRoute(path);
  byRoute[route] += 1;
  if (status >= 500) byClass["5xx"] += 1;
  else if (status >= 400) byClass["4xx"] += 1;
  else byClass["2xx"] += 1;
  const reason = refusalReason(status);
  if (reason) {
    refusals[reason] += 1;
    auditEvent("odin.refused", { route, status, reason });
  }
}

/** One structured log line. Fields are plain strings, numbers or booleans. Never pass secrets or content. */
export function auditEvent(event: string, fields: Record<string, string | number | boolean>): void {
  try {
    console.log(JSON.stringify({ ts: new Date().toISOString(), event, apiVersion: API_VERSION, ...fields }));
  } catch {
    // A log line that cannot be written must never fail the request.
  }
}

/** A copy of the counters, safe to return to a commander. */
export function metricsSnapshot(): MetricsSnapshot {
  return {
    apiVersion: API_VERSION,
    since: started,
    requests,
    byClass: { ...byClass },
    byRoute: { ...byRoute },
    refusals: { ...refusals },
  };
}

/** Test seam: clears every counter and restarts the clock. */
export function resetMetrics(): void {
  started = new Date().toISOString();
  requests = 0;
  byClass = { "2xx": 0, "4xx": 0, "5xx": 0 };
  byRoute = emptyRoutes();
  refusals = emptyRefusals();
}
