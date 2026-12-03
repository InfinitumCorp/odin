import { grantsRole, signIn, type CumulusIdClaims, type CumulusIdEnv } from "./cumulus-id.ts";
import type { Role } from "./types.ts";

/**
 * Cumulus ID gate for the console's server functions (`api.ts`).
 *
 * The Worker's HTTP API already checks a Cumulus ID token on every role-bearing route. The console
 * server functions used to take `role` straight from the client, so anyone who could reach them could
 * act as commander. Each server function now passes its request through this module first: a missing,
 * bad or unconfigured Cumulus ID is refused, and the requested role is capped at the caller's grant.
 */

export type ConsoleSignIn =
  | { ok: true; session: CumulusIdClaims }
  | { ok: false; status: number; error: string };

export class ConsoleClearanceError extends Error {}

export async function consoleSignIn(
  request: Request,
  env: CumulusIdEnv,
  options: { fetch?: typeof fetch; now?: () => number } = {},
): Promise<ConsoleSignIn> {
  const result = await signIn(request, env, options);
  if (result.ok) return { ok: true, session: result.session };
  return { ok: false, status: result.status, error: result.error };
}

/**
 * The role a console call acts as: the requested role, but never above the session's grant.
 * Throws rather than silently lowering it, so a request for more clearance is visible to the caller.
 */
export function consoleRole(session: CumulusIdClaims, requested: Role): Role {
  if (!grantsRole(session, requested)) {
    throw new ConsoleClearanceError(
      `Your Cumulus ID is granted ${session.grant} clearance. ${requested} is not available to it.`,
    );
  }
  return requested;
}
