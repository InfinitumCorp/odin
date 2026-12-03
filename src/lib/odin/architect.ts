import { createHash, timingSafeEqual } from "node:crypto";
import { getOdin, type LedgerEnv } from "./store.server.ts";
import { PayloadTooLargeError, readBoundedJson } from "./body.ts";
import { respond } from "./respond.ts";

/**
 * The :\ARCHITECT\™ action contract, from InfinitumCorp/architect.
 * ODIN° can be played. It cannot approve a course, send a message, or release anything.
 *
 *   GET  /architect/v1/actions
 *   POST /architect/v1/actions/{name}   { runId, payload }
 *
 * /architct/v1 is still served as an alias for one release.
 */

/** Ledger attribution for actions taken through the product token. No person acted, so no Cumulus ID subject. */
export const ARCHITECT_ACTOR = "architect";

export interface ArchitectAction {
  name: string;
  description: string;
  risk: "read" | "write";
}

export const ARCHITECT_ACTIONS: ArchitectAction[] = [
  { name: "read_picture", description: "Read the exercise picture for a role.", risk: "read" },
  { name: "ask_picture", description: "Ask the exercise picture a question.", risk: "read" },
  { name: "list_courses", description: "List the courses visible to a role.", risk: "read" },
  { name: "file_note", description: "File a field note. It is not a course and it is not tasked.", risk: "write" },
  { name: "draft_courses", description: "Draft courses for the commander. Nothing is tasked.", risk: "write" },
];

/**
 * Architect is a product, not a person. It runs at analyst clearance at most:
 * a commander-only picture or course is never read or written through the product token.
 */
const ARCHITECT_ROLES = new Set(["observer", "analyst"]);
const RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** The same limits the ODIN° HTTP routes apply (see schemas.ts). */
const ASK_MAX = 400;
const NOTE_MAX = 500;

type ArchitectRole = "observer" | "analyst";

/** `null` means the role is not an exercise role at all (400). `"commander"` is named separately (403). */
function roleOf(payload: Record<string, unknown>): ArchitectRole | "commander" | null {
  const role = String(payload.role ?? "analyst");
  if (role === "commander") return "commander";
  return ARCHITECT_ROLES.has(role) ? (role as ArchitectRole) : null;
}

/** The contract's `runId` names one Architect run. It is required and echoed back. */
function runIdOf(body: Record<string, unknown>): string | null {
  const runId = body.runId;
  return typeof runId === "string" && RUN_ID.test(runId) ? runId : null;
}

export interface ArchitectEnv extends LedgerEnv {
  ARCHITECT_PRODUCT_TOKEN?: string;
  /** Previous name, still read for one release. */
  ARCHITCT_PRODUCT_TOKEN?: string;
}

/**
 * Worker bindings arrive as `env`, not `process.env`, so the token is read from
 * the env the caller passes in. `process.env` is only the fallback for Node callers.
 */
function productToken(env: ArchitectEnv | undefined): string | undefined {
  const source: ArchitectEnv = env ?? (typeof process !== "undefined" ? process.env : {});
  return source.ARCHITECT_PRODUCT_TOKEN || source.ARCHITCT_PRODUCT_TOKEN || undefined;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

/**
 * Compares digests, so the comparison takes the same time whatever the presented token's length.
 * The `Bearer` scheme is required (case-insensitive, RFC 7235). A bare token is refused.
 */
function authorized(request: Request, env: ArchitectEnv | undefined) {
  const token = productToken(env);
  if (!token) return false;
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return false;
  const presented = match[1]!;
  return timingSafeEqual(digest(presented), digest(token));
}

export async function handleArchitectRequest(
  request: Request,
  action: string,
  env?: ArchitectEnv,
): Promise<Response> {
  // No product token configured is an operator problem: 503, as Cumulus ID sign-in does. It is not the caller's bad token.
  if (!productToken(env)) {
    return respond({ error: "Architect is not configured for this exercise service." }, { status: 503 });
  }
  if (!authorized(request, env)) {
    return respond({ error: "invalid token" }, { status: 401 });
  }
  if (request.method === "GET" && !action) {
    return respond(ARCHITECT_ACTIONS);
  }
  if (request.method !== "POST" || !action) {
    return respond({ error: "method not allowed" }, { status: 405 });
  }
  const known = ARCHITECT_ACTIONS.find((item) => item.name === action);
  if (!known) {
    return respond({ error: `no action "${action}"` }, { status: 404 });
  }
  let body: { runId?: unknown; payload?: Record<string, unknown> };
  try {
    body = (await readBoundedJson(request)) as { runId?: unknown; payload?: Record<string, unknown> };
  } catch (error) {
    if (error instanceof PayloadTooLargeError) return respond({ ok: false, error: error.message }, { status: 413 });
    throw error;
  }
  const runId = runIdOf(body as Record<string, unknown>);
  if (!runId) {
    return respond({ ok: false, error: "A runId of 1 to 128 letters, digits, dots, colons, dashes or underscores is required." }, { status: 400 });
  }
  const payload = body.payload && typeof body.payload === "object" ? body.payload : {};
  const role = roleOf(payload);
  if (role === "commander") {
    return respond({ ok: false, runId, error: "Architect runs at analyst clearance at most. Commander is not available to it." }, { status: 403 });
  }
  if (!role) return respond({ ok: false, runId, error: "The role is not an exercise role." }, { status: 400 });

  const odin = await getOdin(env);
  if (action === "read_picture") {
    return respond({ ok: true, runId, result: await odin.picture(role) });
  }
  if (action === "ask_picture") {
    const question = String(payload.question ?? "").trim();
    if (!question) return respond({ ok: false, runId, error: "A question is required." }, { status: 400 });
    if (question.length > ASK_MAX) return respond({ ok: false, runId, error: `A question is at most ${ASK_MAX} characters.` }, { status: 400 });
    return respond({ ok: true, runId, result: await odin.ask(role, question, ARCHITECT_ACTOR) });
  }
  if (action === "list_courses") {
    const picture = await odin.picture(role);
    return respond({ ok: true, runId, result: picture.courses });
  }
  if (action === "file_note") {
    const note = String(payload.note ?? "").trim();
    if (!note) return respond({ ok: false, runId, error: "A note is required." }, { status: 400 });
    if (note.length > NOTE_MAX) return respond({ ok: false, runId, error: `A note is at most ${NOTE_MAX} characters.` }, { status: 400 });
    const result = await odin.observe(role, note, ARCHITECT_ACTOR);
    return respond({ ok: result.ok, runId, result }, { status: result.ok ? 200 : 400 });
  }
  const drafted = await odin.draft(role, ARCHITECT_ACTOR);
  return respond({ ok: drafted.ok, runId, result: drafted }, { status: drafted.ok ? 200 : 403 });
}
