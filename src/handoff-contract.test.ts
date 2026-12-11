import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.ts";

/**
 * The README route table and the handoff files are read by other people and models.
 * They must name exactly the routes the Worker serves: every documented route must answer,
 * and every handoff file must list it.
 */

const readText = (relative: string) => readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

interface DocumentedRoute {
  method: "GET" | "POST";
  path: string;
}

/** Rows of the README HTTP table: `| GET | `/api/odin/health` | ... |`. `{name}` is a literal placeholder. */
function documentedRoutes(): DocumentedRoute[] {
  const routes: DocumentedRoute[] = [];
  for (const line of readText("README.md").split("\n")) {
    const match = /^\| (GET|POST) \| `(\/[^`]+)` \|/.exec(line);
    if (match) routes.push({ method: match[1] as "GET" | "POST", path: match[2]! });
  }
  return routes;
}

const HANDOFF_FILES = ["handoff/odin_work.ts", "handoff/odin_work.js", "handoff/odin_work.py"];

describe("ODIN° documented routes", () => {
  const routes = documentedRoutes();

  it("the README table documents the ODIN° API and Architect routes", () => {
    const paths = routes.map((route) => `${route.method} ${route.path}`);
    assert.ok(paths.includes("GET /api/odin/health"));
    assert.ok(paths.includes("POST /api/odin/observations"));
    assert.ok(paths.includes("GET /architect/v1/actions"));
    assert.ok(paths.includes("POST /architect/v1/actions/{name}"));
  });

  it("every documented route is served by the Worker, not 404 or 405", async () => {
    for (const route of routes) {
      const path = route.path.replace("{name}", "read_picture");
      // No Cumulus ID client and no Architect token configured: signed routes answer 503, the public health answer 200.
      const response = await worker.fetch(
        new Request(`https://odin.test${path}`, { method: route.method, body: route.method === "POST" ? "{}" : undefined, headers: { "content-type": "application/json" } }),
        {},
      );
      assert.notEqual(response.status, 404, `${route.method} ${route.path} is not served`);
      assert.notEqual(response.status, 405, `${route.method} ${route.path} is served with the wrong method`);
      const expected = route.path === "/api/odin/health" ? 200 : 503;
      assert.equal(response.status, expected, `${route.method} ${route.path}`);
    }
  });

  for (const file of HANDOFF_FILES) {
    it(`${file} lists every documented route`, () => {
      const text = readText(file);
      for (const route of routes) {
        assert.ok(text.includes(route.path), `${file} does not mention ${route.path}`);
      }
    });
  }
});
