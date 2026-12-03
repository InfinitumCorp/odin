import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeGeoIpList, encodeGeoSiteList, loadGeoCatalog } from "../geo/dat.ts";
import { classifyText } from "../geo/policy.ts";
import type { GeoRouter } from "../geo/router.ts";
import { createOdin, ledgerLevel } from "./service.ts";
import { projectFeeds } from "./feeds.ts";
import { ARCHITECT_ACTIONS, handleArchitectRequest } from "./architect.ts";
import { isRedacted } from "./types.ts";

describe("ODIN° ledger labels", () => {
  it("files an entry at the level it is labelled, and an unknown or missing label at TS", () => {
    assert.equal(ledgerLevel("CUI"), 1);
    assert.equal(ledgerLevel("SECRET"), 2);
    assert.equal(ledgerLevel("TS"), 3);
    assert.equal(ledgerLevel(undefined), 3);
    assert.equal(ledgerLevel(""), 3);
    assert.equal(ledgerLevel("UNCLASSIFIED"), 3);
    assert.equal(ledgerLevel("cui"), 3);
  });
});

describe("ODIN° exercise backend", () => {
  it("withholds secret tracks from an observer and keeps the ledger intact", async () => {
    const odin = await createOdin({ now: () => new Date("2026-11-05T00:00:00Z") });
    const picture = await odin.picture("observer");
    const depot = picture.tracks.find((track) => track.id === "trk-depot");
    assert.ok(depot);
    assert.equal(isRedacted(depot), true);
    assert.equal(picture.ledgerOk, true);
    assert.ok(picture.ledgerLength >= 3);
    const truck = picture.tracks.find((track) => track.id === "trk-truck");
    assert.ok(truck && !isRedacted(truck));
    assert.match(truck.note, /roster/);
  });

  it("refuses analyst approval, then lets the commander task a course", async () => {
    let now = new Date("2026-11-05T00:00:00Z");
    const odin = await createOdin({ now: () => now });
    now = new Date("2026-11-05T00:00:20Z");
    const before = await odin.picture("commander");
    assert.ok(before.alerts.some((alert) => !isRedacted(alert) && alert.id === "alt-depot"));

    const denied = await odin.decide("analyst", "missing", "approve");
    assert.equal(denied.ok, false);

    const drafted = await odin.draft("analyst");
    assert.equal(drafted.ok, true);
    assert.ok(drafted.drafted >= 1);
    const course = drafted.picture.courses.find((item) => !isRedacted(item) && item.status === "draft");
    assert.ok(course);

    const blocked = await odin.decide("analyst", course.id, "approve");
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /commander/);

    const approved = await odin.decide("commander", course.id, "approve", "Approved for the exercise.");
    assert.equal(approved.ok, true);
    assert.ok(approved.picture.tasks.some((task) => !isRedacted(task)));
    const verify = await odin.verify();
    assert.equal(verify.ok, true);

    const observer = await odin.picture("observer");
    assert.ok(observer.courses.some((item) => isRedacted(item)));
  });

  it("keeps a finished task finished, and a settled course cannot be reopened task by task", async () => {
    const odin = await createOdin();
    const drafted = await odin.draft("analyst");
    if (!drafted.ok) throw new Error("draft failed");
    const course = drafted.picture.courses.find((item) => !isRedacted(item) && item.title.includes("Harbor"));
    if (!course || isRedacted(course)) throw new Error("course missing");
    const approved = await odin.decide("commander", course.id, "approve");
    if (!approved.ok) throw new Error("approve failed");
    const tasks = approved.picture.tasks.filter((item) => !isRedacted(item) && item.courseId === course.id);
    assert.ok(tasks.length >= 2);
    const [first, ...rest] = tasks;
    const started = await odin.advanceTask("analyst", first!.id, "in-progress");
    assert.equal(started.ok, true);
    const done = await odin.advanceTask("analyst", first!.id, "done");
    assert.equal(done.ok, true);
    const lengthAfterDone = (await odin.verify()).length;

    const reopened = await odin.advanceTask("analyst", first!.id, "in-progress");
    assert.equal(reopened.ok, false);
    if (!reopened.ok) assert.match(reopened.error, /already done/);

    const again = await odin.advanceTask("analyst", first!.id, "done");
    assert.equal(again.ok, true);
    assert.equal((await odin.verify()).length, lengthAfterDone, "repeating the same status writes nothing");

    for (const task of rest) {
      const step = await odin.advanceTask("analyst", task.id, "done");
      assert.equal(step.ok, true);
    }
    const lastOne = rest[rest.length - 1]!;
    const late = await odin.advanceTask("analyst", lastOne.id, "in-progress");
    assert.equal(late.ok, false);
    if (!late.ok) assert.match(late.error, /already done|not being tasked/);
    const picture = await odin.picture("commander");
    const settled = picture.courses.find((item) => item.id === course.id);
    if (!settled || isRedacted(settled)) throw new Error("settled course missing");
    assert.equal(settled.status, "complete");
    assert.equal((await odin.verify()).ok, true);
  });

  it("updates the picture when an approved course is finished", async () => {
    const odin = await createOdin();
    const drafted = await odin.draft("analyst");
    assert.equal(drafted.ok, true);
    const course = drafted.picture.courses.find((item) => !isRedacted(item) && item.title.includes("Harbor"));
    if (!course || isRedacted(course)) throw new Error("course missing");
    const approved = await odin.decide("commander", course.id, "approve");
    assert.equal(approved.ok, true);
    if (!approved.ok) return;
    let picture = approved.picture;
    const tasks = picture.tasks.filter((item) => !isRedacted(item) && item.courseId === course.id);
    assert.ok(tasks.length >= 1);
    for (const task of tasks) {
      const step = await odin.advanceTask("analyst", task.id, "done");
      assert.equal(step.ok, true);
      if (step.ok) picture = step.picture;
    }
    const settled = picture.courses.find((item) => item.id === course.id);
    if (!settled || isRedacted(settled)) throw new Error("settled course missing");
    assert.equal(settled.status, "complete");
    const harbor = picture.partners.find((item) => !isRedacted(item) && item.name === "Harbor Civil");
    if (!harbor || isRedacted(harbor)) throw new Error("harbor missing");
    assert.equal(harbor.status, "Current");
    assert.ok(picture.traffic.some((item) => !isRedacted(item) && item.body.includes("On the net")));
    assert.equal((await odin.verify()).ok, true);
  });

  it("holds a message until the east relay is restored", async () => {
    const odin = await createOdin();
    const sent = await odin.sendTraffic("analyst", "LANTERN-3", "Status check only.");
    assert.equal(sent.ok, true);
    if (!sent.ok) return;
    const held = sent.picture.traffic.find((item) => !isRedacted(item) && item.body.includes("Status check"));
    if (!held || isRedacted(held)) throw new Error("message missing");
    assert.equal(held.held, true);

    const drafted = await odin.draft("analyst");
    assert.equal(drafted.ok, true);
    const course = drafted.picture.courses.find((item) => !isRedacted(item) && item.title.includes("east relay"));
    if (!course || isRedacted(course)) throw new Error("relay course missing");
    const approved = await odin.decide("commander", course.id, "approve");
    assert.equal(approved.ok, true);
    if (!approved.ok) return;
    let picture = approved.picture;
    const tasks = picture.tasks.filter((item) => !isRedacted(item) && item.courseId === course.id);
    for (const task of tasks) {
      const step = await odin.advanceTask("analyst", task.id, "done");
      assert.equal(step.ok, true);
      if (step.ok) picture = step.picture;
    }
    const released = picture.traffic.find((item) => item.id === held.id);
    if (!released || isRedacted(released)) throw new Error("released message missing");
    assert.equal(released.held, false);
    assert.equal(picture.systems.find((item) => item.id === "aether")?.state, "nominal");
    const again = await odin.sendTraffic("analyst", "LANTERN-3", "Second check.");
    assert.equal(again.ok, true);
    if (!again.ok) return;
    const next = again.picture.traffic.find((item) => !isRedacted(item) && item.body === "Second check.");
    if (!next || isRedacted(next)) throw new Error("second message missing");
    assert.equal(next.held, false);
  });

  it("reopens a situation after the commander rejects the course", async () => {
    const odin = await createOdin();
    const drafted = await odin.draft("analyst");
    assert.equal(drafted.ok, true);
    const course = drafted.picture.courses.find((item) => !isRedacted(item) && item.title.includes("east relay"));
    if (!course || isRedacted(course)) throw new Error("course missing");
    const rejected = await odin.decide("commander", course.id, "reject", "Use the north relay instead.");
    assert.equal(rejected.ok, true);
    if (!rejected.ok) return;
    const kept = rejected.picture.courses.find((item) => item.id === course.id);
    if (!kept || isRedacted(kept)) throw new Error("rejected course missing");
    assert.equal(kept.status, "rejected");
    assert.match(kept.refusal ?? "", /north relay/);
    const open = rejected.picture.alerts.find((item) => item.id === "alt-mesh");
    if (!open || isRedacted(open)) throw new Error("alert missing");
    assert.equal(open.needsDecision, true);
    const again = await odin.draft("analyst");
    assert.equal(again.ok, true);
    if (!again.ok) return;
    const fresh = again.picture.courses.filter(
      (item) => !isRedacted(item) && item.status === "draft" && item.title.includes("east relay"),
    );
    assert.equal(fresh.length, 1);
    const next = fresh[0];
    if (!next || isRedacted(next)) throw new Error("second draft missing");
    assert.notEqual(next.id, course.id);
    assert.equal((await odin.verify()).ok, true);
  });

  it("projects the picture into the three public shapes", async () => {
    const odin = await createOdin();
    const feeds = projectFeeds(await odin.picture("observer"));
    assert.equal(feeds.sources.length, 3);
    const depot = feeds.entities.find((item) => ("entityId" in item ? item.entityId : item.id) === "trk-depot");
    assert.ok(depot && isRedacted(depot));
    const launch = feeds.launches[0];
    assert.equal(launch?.rocket, "POLLEN™");
    assert.match(launch?.details ?? "", /not a SpaceX/i);
    assert.equal(launch?.success, null);
  });

  it("composes a rehearsal score and does not let Architect approve", async () => {
    const odin = await createOdin();
    const drafted = await odin.draft("analyst");
    assert.equal(drafted.ok, true);
    if (!drafted.ok) return;
    const course = drafted.picture.courses.find((item) => !isRedacted(item) && item.status === "draft");
    if (!course || isRedacted(course)) throw new Error("course missing");
    const approved = await odin.decide("commander", course.id, "approve");
    assert.equal(approved.ok, true);
    if (!approved.ok) return;
    const tasked = approved.picture.courses.find((item) => item.id === course.id);
    if (!tasked || isRedacted(tasked)) throw new Error("tasked course missing");
    assert.equal(tasked.score?.autonomy, "rehearsal");
    assert.equal(tasked.score?.permissions[0], "ecosystem");
    const names = ARCHITECT_ACTIONS.map((item) => item.name);
    assert.equal(names.includes("decide"), false);
    const previous = process.env.ARCHITECT_PRODUCT_TOKEN;
    const legacy = process.env.ARCHITCT_PRODUCT_TOKEN;
    process.env.ARCHITECT_PRODUCT_TOKEN = "product-token";
    delete process.env.ARCHITCT_PRODUCT_TOKEN;
    try {
      const missing = await handleArchitectRequest(new Request("http://local/architect/v1/actions/decide", {
        method: "POST",
        headers: { authorization: "Bearer product-token" },
        body: "{}",
      }), "decide");
      assert.equal(missing.status, 404);
    } finally {
      if (previous === undefined) delete process.env.ARCHITECT_PRODUCT_TOKEN;
      else process.env.ARCHITECT_PRODUCT_TOKEN = previous;
      if (legacy === undefined) delete process.env.ARCHITCT_PRODUCT_TOKEN;
      else process.env.ARCHITCT_PRODUCT_TOKEN = legacy;
    }
  });

  it("refuses Architect when the product token is missing or wrong", async () => {
    const previous = process.env.ARCHITECT_PRODUCT_TOKEN;
    const legacy = process.env.ARCHITCT_PRODUCT_TOKEN;
    delete process.env.ARCHITECT_PRODUCT_TOKEN;
    delete process.env.ARCHITCT_PRODUCT_TOKEN;
    try {
      const open = await handleArchitectRequest(new Request("http://local/architect/v1/actions/file_note", {
        method: "POST",
        body: JSON.stringify({ payload: { role: "commander", note: "Tunnel mouth is clear." } }),
      }), "file_note");
      // Not configured at all is 503: the operator must set the token, the caller did nothing wrong.
      assert.equal(open.status, 503);
      process.env.ARCHITCT_PRODUCT_TOKEN = "product-token";
      const wrong = await handleArchitectRequest(new Request("http://local/architect/v1/actions/file_note", {
        method: "POST",
        headers: { authorization: "Bearer other" },
        body: "{}",
      }), "file_note");
      assert.equal(wrong.status, 401);
      const legacyOk = await handleArchitectRequest(new Request("http://local/architect/v1/actions", {
        headers: { authorization: "Bearer product-token" },
      }), "");
      assert.equal(legacyOk.status, 200);
    } finally {
      if (previous === undefined) delete process.env.ARCHITECT_PRODUCT_TOKEN;
      else process.env.ARCHITECT_PRODUCT_TOKEN = previous;
      if (legacy === undefined) delete process.env.ARCHITCT_PRODUCT_TOKEN;
      else process.env.ARCHITCT_PRODUCT_TOKEN = legacy;
    }
  });

  it("files a commander note the observer cannot read", async () => {
    const odin = await createOdin();
    const filed = await odin.observe("commander", "Tunnel mouth is clear.");
    assert.equal(filed.ok, true);
    const visible = filed.picture.observations.find((item) => !isRedacted(item));
    if (!visible || isRedacted(visible)) throw new Error("note missing");
    assert.match(visible.note, /Tunnel mouth/);
    const observer = await odin.picture("observer");
    const hidden = observer.observations.find((item) => item.id === visible.id);
    assert.ok(hidden && isRedacted(hidden));
    assert.equal((await odin.verify()).ok, true);
  });

  it("keeps a commander's decision note from an analyst's picture, approve or reject", async () => {
    const odin = await createOdin();
    const drafted = await odin.draft("analyst");
    assert.equal(drafted.ok, true);
    const courses = (await odin.picture("commander")).courses.filter((course) => !isRedacted(course) && course.status === "draft");
    assert.ok(courses.length >= 2, "two courses are waiting for a decision");
    const [approveId, rejectId] = [courses[0].id, courses[1].id];
    const approveNote = "Commander-only reasoning for the approval, 3 Dec.";
    const rejectNote = "Commander-only reason for the rejection, 3 Dec.";
    assert.equal((await odin.decide("commander", approveId, "approve", approveNote)).ok, true);
    assert.equal((await odin.decide("commander", rejectId, "reject", rejectNote)).ok, true);

    const analystLedger = JSON.stringify((await odin.picture("analyst")).ledger);
    assert.ok(!analystLedger.includes(approveNote), "analyst cannot read the approval note");
    assert.ok(!analystLedger.includes(rejectNote), "analyst cannot read the rejection note");
    const commanderLedger = JSON.stringify((await odin.picture("commander")).ledger);
    assert.ok(commanderLedger.includes(approveNote));
    assert.ok(commanderLedger.includes(rejectNote));
    assert.equal((await odin.verify()).ok, true);
  });

  it("files a FABRIC message at the sender's clearance, so a commander's text stays from an analyst", async () => {
    const odin = await createOdin();
    const commanderText = "Commander-only FABRIC text, 3 Dec.";
    const analystText = "Analyst FABRIC text, 3 Dec.";
    await odin.sendTraffic("commander", "Harbor Civil", commanderText);
    await odin.sendTraffic("analyst", "LANTERN-3", analystText);
    const analyst = await odin.picture("analyst");
    const analystTraffic = JSON.stringify(analyst.traffic);
    assert.ok(!analystTraffic.includes(commanderText), "analyst cannot read the commander's message");
    assert.ok(analystTraffic.includes(analystText), "analyst reads its own level's message");
    const commander = JSON.stringify((await odin.picture("commander")).traffic);
    assert.ok(commander.includes(commanderText));
    assert.equal((await odin.verify()).ok, true);
  });

  it("does not let an analyst draft, or count, a situation above its clearance", async () => {
    const odin = await createOdin();
    const world = (odin as unknown as { world: { alerts: Array<{ id: string; classification: number; needsDecision: boolean; courseId?: string }> } }).world;
    const alert = world.alerts.find((item) => item.id === "alt-mesh");
    assert.ok(alert, "the mesh situation is on the picture");
    alert.classification = 3;
    const visibleOpen = world.alerts.filter((item) => item.needsDecision && !item.courseId && item.classification <= 2).length;
    const analyst = await odin.draft("analyst");
    assert.equal(analyst.ok, true);
    assert.equal(analyst.drafted, visibleOpen, "the analyst's count covers only what it can see");
    assert.equal(alert.courseId, undefined, "the hidden situation is not drafted by an analyst");
    const commander = await odin.draft("commander");
    assert.equal(commander.ok, true);
    assert.equal(commander.drafted, 1, "the commander drafts the situation the analyst could not");
    assert.ok(alert.courseId);
  });

  it("answers from the picture and does not invent a weapon", async () => {
    const odin = await createOdin();
    const scene = await odin.ask("commander", "What is happening with the depot vehicle?");
    assert.match(scene.answer, /roster/i);
    assert.doesNotMatch(scene.answer, /weapon|strike|engage/i);
  });

  it("does not tell an observer how many secret messages the relay is holding", async () => {
    const odin = await createOdin({ now: () => new Date("2026-11-05T00:00:00Z") });
    const sent = await odin.sendTraffic("commander", "Harbor Civil", "QUORUM-77 stays off the open net");
    assert.equal(sent.ok, true);
    const observer = await odin.ask("observer", "Is any FABRIC traffic held on the mesh?");
    assert.match(observer.answer, /degraded/i);
    assert.doesNotMatch(observer.answer, /1 FABRIC|QUORUM-77/);
    const commander = await odin.ask("commander", "Is the QUORUM-77 FABRIC traffic held on the mesh?");
    assert.match(commander.answer, /1 FABRIC/);
    const picture = await odin.picture("observer");
    assert.ok(picture.ledger.every((entry) => !String(entry.summary ?? "").includes("QUORUM-77")));
  });

  it("keeps the default FABRIC sentence when geo routing is off and annotates a match when it is on", async () => {
    const catalog = loadGeoCatalog(
      encodeGeoIpList([{ code: "ZZ", cidrs: [{ ip: "203.0.113.0", prefix: 24 }] }]),
      encodeGeoSiteList([{ code: "example", domains: [{ type: "domain", value: "example.test" }] }]),
    );
    const geo: GeoRouter = { annotate: (text) => Promise.resolve(classifyText(catalog, text)) };
    const off = await createOdin();
    const plain = await off.sendTraffic("analyst", "203.0.113.10", "see www.example.test");
    assert.equal(plain.ok, true);
    if (!plain.ok) return;
    const offSummary = plain.picture.ledger.find((entry) => (entry.summary ?? "").includes("203.0.113.10"));
    assert.equal(offSummary?.summary, "FABRIC™ to 203.0.113.10 is held by the east relay.");

    const on = await createOdin({ geo });
    const sent = await on.sendTraffic("analyst", "203.0.113.10", "see www.example.test");
    assert.equal(sent.ok, true);
    if (!sent.ok) return;
    const noted = sent.picture.ledger.find((entry) => (entry.summary ?? "").includes("Geo routing"));
    assert.equal(
      noted?.summary,
      "FABRIC™ to 203.0.113.10 is held by the east relay. Geo routing: 203.0.113.10 country ZZ; www.example.test category example.",
    );
    const message = sent.picture.traffic.find((item) => !isRedacted(item) && item.to === "203.0.113.10");
    if (!message || isRedacted(message)) throw new Error("message missing");
    assert.equal(message.held, true);
    assert.equal(message.body, "see www.example.test");
    const quiet = await on.sendTraffic("analyst", "Harbor Civil", "No address here.");
    assert.equal(quiet.ok, true);
    if (!quiet.ok) return;
    const quietSummary = quiet.picture.ledger.find((entry) => (entry.summary ?? "").includes("Harbor Civil"));
    assert.equal(quietSummary?.summary, "FABRIC™ to Harbor Civil is held by the east relay.");
    const asked = await on.ask("analyst", "Where is www.example.test?");
    assert.doesNotMatch(asked.answer, /Geo routing/);
    const observer = await on.picture("observer");
    const hidden = observer.ledger.map((entry) => entry.summary ?? "").join("\n");
    assert.doesNotMatch(hidden, /203\.0\.113\.10|example\.test|Geo routing/);
  });

  it("records the verified Cumulus ID subject on the private ledger, not in the picture", async () => {
    let now = new Date("2026-11-05T00:00:00Z");
    const odin = await createOdin({ now: () => now });
    now = new Date("2026-11-05T00:00:20Z");
    await odin.draft("analyst", "sub-analyst-0001");
    const course = (await odin.picture("commander")).courses.find((item) => !isRedacted(item) && item.status === "draft");
    assert.ok(course && !isRedacted(course));
    await odin.decide("commander", course.id, "approve", undefined, "sub-commander-0001");
    const entries = await odin.rawEntries();
    const drafted = entries.find((entry) => entry.subject === course.id && entry.actor === "SCALVS.ai™");
    assert.equal(drafted?.payload.by, "sub-analyst-0001");
    const approved = entries.find((entry) => entry.subject === course.id && entry.type === "audit" && String(entry.payload.summary).startsWith("Approved"));
    assert.equal(approved?.payload.by, "sub-commander-0001");
    const view = JSON.stringify(await odin.picture("commander"));
    assert.equal(view.includes("sub-commander-0001"), false);
    assert.equal(view.includes("sub-analyst-0001"), false);
    assert.equal((await odin.verify()).ok, true);
  });
});
