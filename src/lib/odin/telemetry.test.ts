import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { API_VERSION, metricRoute, metricsSnapshot, recordResponse, refusalReason, resetMetrics } from "./telemetry.ts";

describe("ODIN° telemetry", () => {
  beforeEach(() => resetMetrics());
  afterEach(() => mock.restoreAll());

  it("keeps the route keys to the fixed list, so a caller cannot grow the counters", () => {
    assert.equal(metricRoute("picture"), "picture");
    assert.equal(metricRoute("../../secret"), "other");
    assert.equal(metricRoute("x".repeat(500)), "other");
    recordResponse("random-path-1", 404);
    recordResponse("random-path-2", 404);
    const snap = metricsSnapshot();
    assert.equal(snap.byRoute.other, 2);
    assert.equal(Object.keys(snap.byRoute).length, 13);
  });

  it("counts answers by class and refusals by reason", () => {
    recordResponse("picture", 200);
    recordResponse("picture", 403);
    recordResponse("ask", 429);
    recordResponse("ledger", 500);
    const snap = metricsSnapshot();
    assert.equal(snap.requests, 4);
    assert.deepEqual(snap.byClass, { "2xx": 1, "4xx": 2, "5xx": 1 });
    assert.equal(snap.refusals.clearance, 1);
    assert.equal(snap.refusals["rate-limit"], 1);
    assert.equal(snap.refusals.server, 1);
  });

  it("maps statuses to refusal reasons, and a success to none", () => {
    assert.equal(refusalReason(200), null);
    assert.equal(refusalReason(401), "sign-in");
    assert.equal(refusalReason(405), "method");
    assert.equal(refusalReason(413), "request");
    assert.equal(refusalReason(503), "server");
    // A reused Idempotency-Key with a different body (422) is the caller's fault, not the service's.
    assert.equal(refusalReason(422), "request");
  });

  it("writes one JSON log line per refusal and none for a success, with no detail beyond route, status and reason", () => {
    const lines: string[] = [];
    mock.method(console, "log", (line: string) => lines.push(line));
    recordResponse("picture", 200);
    recordResponse("picture", 403);
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(entry.event, "odin.refused");
    assert.equal(entry.route, "picture");
    assert.equal(entry.status, 403);
    assert.equal(entry.reason, "clearance");
    assert.equal(entry.apiVersion, API_VERSION);
    assert.deepEqual(Object.keys(entry).sort(), ["apiVersion", "event", "reason", "route", "status", "ts"]);
  });

  it("starts at version 1 of the HTTP contract", () => {
    assert.equal(API_VERSION, 1);
    assert.equal(metricsSnapshot().apiVersion, 1);
  });
});
