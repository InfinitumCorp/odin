import { ZodError } from "zod";
import { askSchema, decideSchema, draftSchema, observationSchema, roleSchema, taskSchema, trafficSchema } from "./schemas.ts";
import { projectFeeds } from "./feeds.ts";
import { getEon, getOdin, type LedgerEnv } from "./store.server.ts";
import { LedgerConfigError } from "./firmament/keys.ts";
import { withEon, type EonEnv, type EonSource } from "./eon.ts";
import { grantsRole, signIn, type CumulusIdClaims, type CumulusIdEnv } from "./cumulus-id.ts";
import { PayloadTooLargeError, readBoundedJson } from "./body.ts";
import { respond } from "./respond.ts";
import type { Role } from "./types.ts";
import { consumeRate, RULES, type RateLimitEnv, type RateStore } from "./ratelimit.ts";
import { API_VERSION, metricsSnapshot, recordResponse } from "./telemetry.ts";
import { IDEMPOTENCY_HEADER, withIdempotency } from "./idempotency.ts";

export type OdinHttpEnv = EonEnv & CumulusIdEnv & LedgerEnv & RateLimitEnv;

export interface OdinHttpOptions {
  env?: OdinHttpEnv;
  eon?: EonSource;
  /** Test seam for the Cumulus ID key fetch and clock. */
  cid?: { fetch?: typeof fetch; now?: () => number };
  /** Test seam for the per-subject rate limits. Defaults to the isolate's store. */
  rates?: RateStore;
}

const LEDGER_PAGE_MAX = 500;

/**
 * Optional paging for the ledger view: `after` is the last seq the caller has (default: none),
 * `limit` is how many entries to return (1 to 500). With no `limit`, every entry is returned, as before.
 */
function ledgerPage(params: URLSearchParams): { after: number; limit: number | null } {
  const rawAfter = params.get("after");
  const rawLimit = params.get("limit");
  // Digits only. Number("") is 0, which would silently skip seq 0 (the opening entry).
  if (rawAfter !== null && !/^\d+$/.test(rawAfter)) throw new BadPageError("after must be a ledger seq, 0 or more.");
  const after = rawAfter === null ? -1 : Number(rawAfter);
  if (rawLimit === null) return { after, limit: null };
  if (!/^\d+$/.test(rawLimit)) throw new BadPageError(`limit must be from 1 to ${LEDGER_PAGE_MAX}.`);
  const limit = Number(rawLimit);
  if (limit < 1 || limit > LEDGER_PAGE_MAX) {
    throw new BadPageError(`limit must be from 1 to ${LEDGER_PAGE_MAX}.`);
  }
  return { after, limit };
}

class BadPageError extends Error {}

const GET_PATHS = new Set(["session", "picture", "feeds", "ledger", "metrics"]);
const POST_PATHS = new Set(["ask", "courses", "decisions", "tasks", "traffic", "observations"]);

/** A known route with the wrong method is 405 with an Allow header. An unknown route is 404. */
function methodOrNotFound(path: string, allowed: "GET" | "POST") {
  const known = allowed === "GET" ? GET_PATHS.has(path) : POST_PATHS.has(path);
  if (known) {
    return json({ ok: false, error: "Method not allowed." }, 405, { allow: allowed });
  }
  // Route on the other method's table as well, so a GET to a POST route is 405, not 404.
  if ((allowed === "GET" ? POST_PATHS : GET_PATHS).has(path)) {
    return json({ ok: false, error: "Method not allowed." }, 405, { allow: allowed === "GET" ? "POST" : "GET" });
  }
  return json({ ok: false, error: "Not found." }, 404);
}

function tooMany(retryAfter: number) {
  return json({ ok: false, error: "Too many requests. Try again later." }, 429, { "retry-after": String(retryAfter) });
}

/** The role a request asks for is above what its Cumulus ID session is granted. */
class ClearanceError extends Error {}

function json(body: unknown, status = 200, headers?: HeadersInit) {
  // Every ODIN° answer names the contract version it was written against.
  return respond(body, { status, headers: { "x-odin-api-version": String(API_VERSION), ...(headers as Record<string, string>) } });
}

function fail(error: unknown) {
  if (error instanceof ZodError) {
    return json({ ok: false, error: "The request is missing a role or a required field." }, 400);
  }
  if (error instanceof ClearanceError) {
    return json({ ok: false, error: error.message }, 403);
  }
  if (error instanceof BadPageError) {
    return json({ ok: false, error: error.message }, 400);
  }
  if (error instanceof PayloadTooLargeError) {
    return json({ ok: false, error: error.message }, 413);
  }
  if (error instanceof LedgerConfigError) {
    // A configuration problem for the operator, not a caller error. Names no secret.
    return json({ ok: false, error: error.message }, 503);
  }
  // Internal messages stay in the Worker log. The caller gets a fixed line.
  console.error("ODIN° request failed:", error instanceof Error ? error.name : "non-error");
  return json({ ok: false, error: "The exercise backend failed." }, 500);
}

/** Caps a requested role at the session's grant. A request never raises its own clearance. */
function clearedRole(session: CumulusIdClaims, requested: Role): Role {
  if (!grantsRole(session, requested)) {
    throw new ClearanceError(
      `Your Cumulus ID is granted ${session.grant} clearance. ${requested} is not available to it.`,
    );
  }
  return requested;
}

/**
 * HTTP contract for the ODIN° exercise backend.
 * GET  /api/odin/health                      public: ledger state and root, E(O)N™ state
 * GET  /api/odin/session                     Cumulus ID session and granted clearance
 * GET  /api/odin/picture?role=               role at or below the granted clearance
 * GET  /api/odin/feeds?role=
 * GET  /api/odin/ledger?role=
 * POST /api/odin/ask        { role, question }
 * POST /api/odin/courses    { role }
 * POST /api/odin/decisions  { role, courseId, decision, note? }
 * POST /api/odin/tasks      { role, taskId, status }
 * POST /api/odin/traffic    { role, to, body }
 * POST /api/odin/observations { role, note }
 *
 * Everything except health needs `Authorization: Bearer <Cumulus ID token>`.
 * Every picture carries the read-only E(O)N™ MIL feed status in `eon`.
 */
export async function handleOdinRequest(
  request: Request,
  splat: string,
  options: OdinHttpOptions = {},
): Promise<Response> {
  const path = splat.replace(/^\/+|\/+$/g, "");
  // Counts the answer by route and class, and logs a refusal. Nothing about the caller is recorded.
  const response = await handleOdinRoute(request, splat, options);
  recordResponse(path, response.status);
  return response;
}

async function handleOdinRoute(
  request: Request,
  splat: string,
  options: OdinHttpOptions = {},
): Promise<Response> {
  const path = splat.replace(/^\/+|\/+$/g, "");
  const url = new URL(request.url);
  try {
    const env = options.env ?? {};
    if (request.method === "GET" && (path === "health" || path === "")) {
      const odin = await getOdin(env);
      const verify = await odin.verify();
      return json({
        ok: verify.ok,
        product: "ODIN°",
        exercise: "NORTHLANTERN",
        ledger: { ...verify, root: await odin.root() },
        // "configured" when the signers come from the ledger seed; "ephemeral" when they were generated for this isolate.
        signer: odin.signerMode,
        api: { version: API_VERSION },
        eon: (await (options.eon ?? getEon(env)).get()).status,
        auth: "Cumulus ID",
        note: "Simulated exercise. Not for operational use. Private ledger. No data sale.",
      });
    }

    // Health is public and GET-only. Another method is 405, not a sign-in challenge.
    if (path === "health" && request.method !== "GET") {
      return json({ ok: false, error: "Method not allowed." }, 405, { allow: "GET" });
    }

    // An unknown route is 404 whoever asks, so it is not worth a Cumulus ID check. Known routes still need a session.
    if (!GET_PATHS.has(path) && !POST_PATHS.has(path)) return json({ ok: false, error: "Not found." }, 404);

    const signed = await signIn(request, env, options.cid);
    if (!signed.ok) {
      const headers = signed.status === 401 ? { "www-authenticate": "Bearer" } : undefined;
      return json({ ok: false, error: signed.error }, signed.status, headers);
    }
    const session = signed.session;
    // A write that names an Idempotency-Key is answered once per key; a retry gets the first answer
    // back. Sign-in has already answered here, so a refusal never occupies or replays a key, and the
    // scope carries the verified subject rather than a bearer token that rotates between retries.
    // Per subject afterwards, so one person's bursts do not use up another person's budget on a shared address.
    const gate = await consumeRate(request.method === "GET" ? RULES.read : RULES.write, session.sub, env, options.rates);
    if (!gate.ok) return tooMany(gate.retryAfter);
    const odin = await getOdin(env);
    const eon = options.eon ?? getEon(env);

    if (request.method === "POST" && POST_PATHS.has(path) && request.headers.has(IDEMPOTENCY_HEADER)) {
      return withIdempotency(request, path, session.sub, () => handleOdinWrite(request, path, { session, odin, eon }));
    }
    return handleOdinWrite(request, path, { session, odin, eon });
  } catch (error) {
    return fail(error);
  }
}

    if (request.method === "GET" && path === "session") {
      return json({ ok: true, username: session.username ?? null, grant: session.grant });
    }
    if (request.method !== "GET" && GET_PATHS.has(path)) return methodOrNotFound(path, "GET");
    if (request.method === "GET" && path === "picture") {
      const role = clearedRole(session, roleSchema.parse(url.searchParams.get("role")));
      return json(await withEon(eon, await odin.picture(role)));
    }
    if (request.method === "GET" && path === "feeds") {
      const role = clearedRole(session, roleSchema.parse(url.searchParams.get("role")));
      return json(projectFeeds(await withEon(eon, await odin.picture(role))));
    }
    if (request.method === "GET" && path === "metrics") {
      // Operational counters, not exercise content. Commander only, like every other commander view.
      clearedRole(session, "commander");
      return json(metricsSnapshot());
    }
    if (request.method === "GET" && path === "ledger") {
      const role = clearedRole(session, roleSchema.parse(url.searchParams.get("role")));
      const picture = await odin.picture(role);
      const page = ledgerPage(url.searchParams);
      const entries = picture.ledger.filter((entry) => entry.seq > page.after);
      const slice = page.limit === null ? entries : entries.slice(0, page.limit);
      // `next` is set only when an entry follows this page, so a page that ends exactly at the
      // ledger's end reads as the last page (null), not as a page followed by an empty one.
      const more = page.limit !== null && entries.length > page.limit;
      return json({
        ok: picture.ledgerOk,
        head: picture.ledgerHead,
        length: picture.ledgerLength,
        root: await odin.root(),
        entries: slice,
        // Present only when the caller asked for a page. The last seq on this page, to ask for the next one.
        ...(page.limit === null ? {} : { next: more ? slice[slice.length - 1]!.seq : null }),
      });
    }
    if (request.method !== "POST") return methodOrNotFound(path, "POST");
    return handleOdinWrite(request, path, { session, odin, eon });
  } catch (error) {
    return fail(error);
  }
}

/** One signed call past sign-in and the subject rate limit. `request.body` is still unread here. */
async function handleOdinWrite(
  request: Request,
  path: string,
  ctx: { session: CumulusIdClaims; odin: Awaited<ReturnType<typeof getOdin>>; eon: EonSource },
): Promise<Response> {
  try {
    const { session, odin, eon } = ctx;
    const url = new URL(request.url);

    const body: unknown = await readBoundedJson(request);
    if (path === "ask") {
      const data = askSchema.parse(body);
      const role = clearedRole(session, data.role);
      return json(await withEon(eon, await odin.ask(role, data.question, session.sub)));
    }
    if (path === "courses") {
      const data = draftSchema.parse(body);
      const result = await withEon(eon, await odin.draft(clearedRole(session, data.role), session.sub));
      return json(result, result.ok ? 200 : 403);
    }
    if (path === "decisions") {
      const data = decideSchema.parse(body);
      const role = clearedRole(session, data.role);
      const result = await withEon(eon, await odin.decide(role, data.courseId, data.decision, data.note, session.sub));
      return json(result, result.ok ? 200 : 403);
    }
    if (path === "tasks") {
      const data = taskSchema.parse(body);
      const role = clearedRole(session, data.role);
      const result = await withEon(eon, await odin.advanceTask(role, data.taskId, data.status, session.sub));
      return json(result, result.ok ? 200 : 403);
    }
    if (path === "traffic") {
      const data = trafficSchema.parse(body);
      const role = clearedRole(session, data.role);
      const result = await withEon(eon, await odin.sendTraffic(role, data.to, data.body, session.sub));
      return json(result, result.ok ? 200 : 403);
    }
    if (path === "observations") {
      const data = observationSchema.parse(body);
      const role = clearedRole(session, data.role);
      return json(await withEon(eon, await odin.observe(role, data.note, session.sub)));
    }
    return json({ ok: false, error: "Not found." }, 404);
  } catch (error) {
    return fail(error);
  }
}
