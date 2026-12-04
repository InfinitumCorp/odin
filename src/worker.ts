import { noteGeoEnv } from "./lib/geo/settings.ts";
import { proxyLabyrinthRequest } from "./labyrinth/index.ts";
import { handleArchitectRequest, type ArchitectEnv } from "./lib/odin/architect.ts";
import { handleOdinRequest } from "./lib/odin/http.ts";
import type { EonEnv } from "./lib/odin/eon.ts";
import type { CumulusIdEnv } from "./lib/odin/cumulus-id.ts";
import { clientAddress, consumeRate, RULES, type RateLimitEnv } from "./lib/odin/ratelimit.ts";
import { recordResponse } from "./lib/odin/telemetry.ts";

export type WorkerEnv = EonEnv & ArchitectEnv & CumulusIdEnv & RateLimitEnv;

/**
 * Cloudflare Worker entry for the ODIN° exercise API.
 * The same handler serves /api/odin/* inside the console.
 * E(O)N™ Access credentials come from Worker secrets in `env`.
 */
export default {
  fetch(request: Request, env: WorkerEnv = {}): Promise<Response> {
    return guarded(request, env);
  },
};

/**
 * Last line of defence: a failure that escapes a route (a rate-limit binding, a relay) becomes a fixed
 * 500 with no detail. The error name goes to the Worker log only; the caller never sees a message or stack.
 */
async function guarded(request: Request, env: WorkerEnv): Promise<Response> {
  try {
    return await route(request, env);
  } catch (error) {
    console.error("ODIN° worker failed:", error instanceof Error ? error.name : "non-error");
    return Response.json(
      { ok: false, error: "The exercise backend failed." },
      {
        status: 500,
        headers: {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        },
      },
    );
  }
}

async function route(request: Request, env: WorkerEnv): Promise<Response> {
  noteGeoEnv(env.INFINITUM_GEO_ENABLED);
  // Every request, on every route, counts against its client address before any work is done.
  const address = await consumeRate(RULES.address, clientAddress(request), env);
  if (!address.ok) {
    recordResponse(new URL(request.url).pathname.replace(/^\/api\/odin\/?/, ""), 429);
    return new Response("Too many requests. Try again later.", {
      status: 429,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "retry-after": String(address.retryAfter),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  }
  const url = new URL(request.url);
  if (url.pathname === "/api/labyrinth") return proxyLabyrinthRequest(request, env.LBRNTH_ENDPOINT, "odin");
  const prefix = "/api/odin";
  if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
    const splat = url.pathname.slice(prefix.length).replace(/^\//, "");
    return handleOdinRequest(request, splat, { env });
  }
  const actions = "/architect/v1/actions";
  if (url.pathname === actions || url.pathname.startsWith(`${actions}/`)) {
    const action = url.pathname.slice(actions.length).replace(/^\//, "");
    return handleArchitectRequest(request, action, env);
  }
  if (url.pathname === "/health") {
    return handleOdinRequest(request, "health", { env });
  }
  return new Response("ODIN° exercise API. GET /api/odin/health", {
    status: url.pathname === "/" ? 200 : 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}
