import { readCapped } from "./eon.ts";
import { ROLE_CLEARANCE, type Role } from "./types.ts";

/**
 * Cumulus ID sign-in for the ODIN° HTTP API.
 *
 * Cumulus ID is the only sign-in for ODIN° (MIL rule). It is an OpenID Connect
 * issuer that signs ES256 ID tokens. A request to a role-bearing route must carry
 * `Authorization: Bearer <token>`. The token is verified here: signature against the
 * issuer's JWKS, issuer, audience/client, expiry and not-before.
 *
 * The verified subject sets the highest exercise clearance it may use. A `role` in
 * the body or query is honoured only up to that grant; it never raises it.
 * A verified subject with no grant is an observer (CUI).
 */

export const CUMULUS_ID_ISSUER = "https://id.cumuluscloud.app/realms/cumulus";
const CLOCK_SKEW_MS = 30_000;
const JWKS_TTL_MS = 10 * 60_000;
const JWKS_REFRESH_FLOOR_MS = 30_000;
const JWKS_TIMEOUT_MS = 4000;
/** The issuer publishes two or three small keys. Anything larger is not a key set. */
const JWKS_MAX_BYTES = 64 * 1024;

export interface CumulusIdEnv {
  /** The OIDC client this service accepts tokens for (sent as `aud` or `azp`). Required. */
  CUMULUS_ID_CLIENT_ID?: string;
  /** Override for staging. Must be https. */
  CUMULUS_ID_ISSUER?: string;
  /** Comma-separated Cumulus ID subjects granted the analyst clearance. */
  ODIN_ANALYST_SUBS?: string;
  /** Comma-separated Cumulus ID subjects granted the commander clearance. */
  ODIN_COMMANDER_SUBS?: string;
}

export interface CumulusIdClaims {
  sub: string;
  username?: string;
  grant: Role;
}

export type SignInResult =
  | { ok: true; session: CumulusIdClaims }
  | { ok: false; status: 401 | 503; error: string };

interface Jwk {
  kty: string;
  crv?: string;
  x?: string;
  y?: string;
  kid?: string;
  use?: string;
  alg?: string;
  key_ops?: string[];
}

interface JwksCache {
  keys: Map<string, Jwk>;
  fetchedAt: number;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Per-isolate cache of the issuer's signing keys. */
const jwksCache = new Map<string, JwksCache>();

export class CumulusIdError extends Error {}

/** The issuer's keys could not be fetched or read. That is the service's problem, not the caller's: 503. */
export class CumulusIssuerError extends Error {}

function base64urlBytes(input: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(input) || input.length % 4 === 1) throw new CumulusIdError("malformed token");
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    // A token that is not base64 is the caller's fault: answer 401, never 503.
    throw new CumulusIdError("malformed token");
  }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function decodeJson(part: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(base64urlBytes(part)));
  } catch (error) {
    if (error instanceof CumulusIdError) throw error;
    throw new CumulusIdError("malformed token");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CumulusIdError("malformed token");
  return value as Record<string, unknown>;
}

function issuerOf(env: CumulusIdEnv): string {
  const issuer = (env.CUMULUS_ID_ISSUER || CUMULUS_ID_ISSUER).replace(/\/+$/, "");
  if (!issuer.startsWith("https://")) throw new CumulusIssuerError("Cumulus ID issuer must be https");
  return issuer;
}

async function loadKeys(jwksUrl: string, fetcher: FetchLike, now: number, force: boolean): Promise<Map<string, Jwk>> {
  const cached = jwksCache.get(jwksUrl);
  if (cached && !force && now - cached.fetchedAt < JWKS_TTL_MS) return cached.keys;
  if (cached && force && now - cached.fetchedAt < JWKS_REFRESH_FLOOR_MS) return cached.keys;
  const response = await fetcher(jwksUrl, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
  });
  if (!response.ok) throw new CumulusIssuerError(`Cumulus ID keys unavailable (${response.status})`);
  const raw = await readCapped(response, JWKS_MAX_BYTES);
  if (raw === null) throw new CumulusIssuerError("Cumulus ID keys too large");
  let body: { keys?: unknown };
  try {
    body = JSON.parse(raw) as { keys?: unknown };
  } catch {
    throw new CumulusIssuerError("Cumulus ID keys malformed");
  }
  if (!Array.isArray(body.keys)) throw new CumulusIssuerError("Cumulus ID keys malformed");
  const keys = new Map<string, Jwk>();
  for (const key of body.keys as Jwk[]) {
    if (key && typeof key.kid === "string") keys.set(key.kid, key);
  }
  jwksCache.set(jwksUrl, { keys, fetchedAt: now });
  return keys;
}

/**
 * A published key is used to verify ES256 signatures only. A key the issuer marks for
 * encryption, another algorithm, or without `verify` is not a signing key for this service.
 */
function usableForVerify(jwk: Jwk): boolean {
  if (jwk.use !== undefined && jwk.use !== "sig") return false;
  if (jwk.alg !== undefined && jwk.alg !== "ES256") return false;
  if (jwk.key_ops !== undefined && !(Array.isArray(jwk.key_ops) && jwk.key_ops.includes("verify"))) return false;
  return true;
}

async function signingKey(issuer: string, kid: string, fetcher: FetchLike, now: number): Promise<CryptoKey> {
  const jwksUrl = `${issuer}/protocol/openid-connect/certs`;
  let jwk = (await loadKeys(jwksUrl, fetcher, now, false)).get(kid);
  if (!jwk) jwk = (await loadKeys(jwksUrl, fetcher, now, true)).get(kid);
  if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y || !usableForVerify(jwk)) {
    throw new CumulusIdError("unknown signing key");
  }
  return crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

/** Comma-separated subject list from env. Empty entries are ignored. */
export function subjectList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

/** The clearance a verified subject is granted. Default is observer. */
export function grantFor(sub: string, env: CumulusIdEnv): Role {
  if (subjectList(env.ODIN_COMMANDER_SUBS).includes(sub)) return "commander";
  if (subjectList(env.ODIN_ANALYST_SUBS).includes(sub)) return "analyst";
  return "observer";
}

/** Verifies a Cumulus ID ES256 ID token. Throws CumulusIdError when it is not valid. */
export async function verifyCumulusIdToken(
  token: string,
  env: CumulusIdEnv,
  options: { fetch?: FetchLike; now?: () => number } = {},
): Promise<CumulusIdClaims> {
  const clientId = env.CUMULUS_ID_CLIENT_ID;
  if (!clientId) throw new CumulusIdError("Cumulus ID client is not configured");
  const issuer = issuerOf(env);
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) throw new CumulusIdError("malformed token");
  const header = decodeJson(parts[0]);
  if (header.alg !== "ES256") throw new CumulusIdError("unsupported signing algorithm");
  if (typeof header.kid !== "string") throw new CumulusIdError("token has no key id");
  const payload = decodeJson(parts[1]);
  const now = (options.now ?? Date.now)();

  const signature = base64urlBytes(parts[2]);
  if (signature.length !== 64) throw new CumulusIdError("bad signature");
  const key = await signingKey(issuer, header.kid, options.fetch ?? fetch, now);
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    signature,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) throw new CumulusIdError("bad signature");

  if (payload.iss !== issuer) throw new CumulusIdError("wrong issuer");
  // Only an ID token signs this service in. An access token from the same issuer is refused even if its audience
  // names this client. Keycloak-style issuers mark the type in the payload (`typ`: "ID" or "Bearer").
  if (payload.typ !== undefined && payload.typ !== "ID") throw new CumulusIdError("not an ID token");
  // `aud` must name this client. `azp` alone counts only when the token has no `aud`;
  // a token addressed to another audience is refused even if it was issued to this client.
  const audiences: unknown[] = Array.isArray(payload.aud) ? payload.aud : payload.aud === undefined ? [] : [payload.aud];
  const audienceOk = audiences.length > 0 ? audiences.includes(clientId) : payload.azp === clientId;
  if (!audienceOk) throw new CumulusIdError("wrong audience");
  if (typeof payload.exp !== "number" || now >= payload.exp * 1000 + CLOCK_SKEW_MS) {
    throw new CumulusIdError("token expired");
  }
  if (typeof payload.nbf === "number" && now + CLOCK_SKEW_MS < payload.nbf * 1000) {
    throw new CumulusIdError("token not yet valid");
  }
  if (typeof payload.iat === "number" && payload.iat * 1000 > now + CLOCK_SKEW_MS) {
    throw new CumulusIdError("token issued in the future");
  }
  if (typeof payload.sub !== "string" || !payload.sub) throw new CumulusIdError("token has no subject");
  const username = typeof payload.preferred_username === "string" ? payload.preferred_username : undefined;
  return { sub: payload.sub, username, grant: grantFor(payload.sub, env) };
}

/** Reads the bearer token and verifies it. Never returns a session it has not verified. */
export async function signIn(
  request: Request,
  env: CumulusIdEnv,
  options: { fetch?: FetchLike; now?: () => number } = {},
): Promise<SignInResult> {
  if (!env.CUMULUS_ID_CLIENT_ID) {
    return { ok: false, status: 503, error: "Cumulus ID sign-in is not configured for this exercise service." };
  }
  const header = request.headers.get("authorization") ?? "";
  // The auth scheme is case-insensitive (RFC 7235), so `bearer` is accepted too.
  const match = /^Bearer\s+(\S{1,4096})$/i.exec(header);
  if (!match) {
    return { ok: false, status: 401, error: "Sign in with Cumulus ID to use the exercise API." };
  }
  try {
    const session = await verifyCumulusIdToken(match[1]!, env, options);
    return { ok: true, session };
  } catch (error) {
    if (error instanceof CumulusIssuerError) {
      return { ok: false, status: 503, error: "Cumulus ID could not be reached. Try again shortly." };
    }
    if (error instanceof CumulusIdError) {
      return { ok: false, status: 401, error: "Your Cumulus ID session is not valid. Sign in again." };
    }
    return { ok: false, status: 503, error: "Cumulus ID could not be reached. Try again shortly." };
  }
}

/** True when `requested` is at or below the clearance the session is granted. */
export function grantsRole(session: CumulusIdClaims, requested: Role): boolean {
  return ROLE_CLEARANCE[requested] <= ROLE_CLEARANCE[session.grant];
}

/** Test helper: drops cached signing keys. */
export function clearCumulusIdKeyCache() {
  jwksCache.clear();
}
