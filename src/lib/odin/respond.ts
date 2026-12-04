/**
 * JSON responses for the ODIN° exercise API. Picture, ledger and feed answers carry
 * non-public exercise content, so no cache or browser may keep them and no type sniffing is allowed.
 */
const SAFE_HEADERS: HeadersInit = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export function respond(body: unknown, init: number | { status?: number; headers?: HeadersInit } = 200): Response {
  const { status = 200, headers } = typeof init === "number" ? { status: init } : init;
  const merged = new Headers(SAFE_HEADERS);
  if (headers) new Headers(headers).forEach((value, key) => merged.set(key, value));
  return Response.json(body, { status, headers: merged });
}
