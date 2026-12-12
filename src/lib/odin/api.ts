import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import { askSchema, decideSchema, draftSchema, observationSchema, pictureSchema, roleSchema, taskSchema, trafficSchema } from "./schemas.ts";
import { consoleRole, consoleSignIn } from "./console-auth.ts";
import type { CumulusIdClaims, CumulusIdEnv } from "./cumulus-id.ts";

/**
 * Console server functions. Every call is signed in with Cumulus ID first (MIL rule: Cumulus ID only),
 * and the role it acts as is capped at the caller's granted clearance. The client's `role` is a request,
 * never a grant. The Worker's HTTP API (`http.ts`) applies the same rules.
 */
async function callerSession(): Promise<CumulusIdClaims> {
  const result = await consoleSignIn(getRequest(), process.env as CumulusIdEnv);
  if (!result.ok) throw new Error(result.error);
  return result.session;
}

export const getPicture = createServerFn({ method: "POST" })
  .validator((input: unknown) => pictureSchema.parse(input))
  .handler(async ({ data }) => {
    const session = await callerSession();
    const role = consoleRole(session, data.role);
    const { getEon, getOdin } = await import("./store.server.ts");
    const { withEon } = await import("./eon.ts");
    return withEon(getEon(), await (await getOdin()).picture(role));
  });

export const askScene = createServerFn({ method: "POST" })
  .validator((input: unknown) => z.object({ role: roleSchema, question: z.string() }).parse(input))
  .handler(async ({ data }) => {
    const session = await callerSession();
    const role = consoleRole(session, data.role);
    const { getEon, getOdin } = await import("./store.server.ts");
    const { withEon } = await import("./eon.ts");
    return withEon(getEon(), await (await getOdin()).ask(role, data.question, session.sub));
  });

export const draftCourses = createServerFn({ method: "POST" })
  .validator((input: unknown) => z.object({ role: roleSchema }).parse(input))
  .handler(async ({ data }) => {
    const session = await callerSession();
    const role = consoleRole(session, data.role);
    const { getEon, getOdin } = await import("./store.server.ts");
    const { withEon } = await import("./eon.ts");
    return withEon(getEon(), await (await getOdin()).draft(role, session.sub));
  });

export const decideCourse = createServerFn({ method: "POST" })
  .validator((input: unknown) => decideSchema.parse(input))
  .handler(async ({ data }) => {
    const session = await callerSession();
    const role = consoleRole(session, data.role);
    const { getEon, getOdin } = await import("./store.server.ts");
    const { withEon } = await import("./eon.ts");
    return withEon(getEon(), await (await getOdin()).decide(role, data.courseId, data.decision, data.note, session.sub));
  });

export const advanceTask = createServerFn({ method: "POST" })
  .validator((input: unknown) => taskSchema.parse(input))
  .handler(async ({ data }) => {
    const session = await callerSession();
    const role = consoleRole(session, data.role);
    const { getEon, getOdin } = await import("./store.server.ts");
    const { withEon } = await import("./eon.ts");
    return withEon(getEon(), await (await getOdin()).advanceTask(role, data.taskId, data.status, session.sub));
  });

export const fileObservation = createServerFn({ method: "POST" })
  .validator((input: unknown) => observationSchema.parse(input))
  .handler(async ({ data }) => {
    const session = await callerSession();
    const role = consoleRole(session, data.role);
    const { getEon, getOdin } = await import("./store.server.ts");
    const { withEon } = await import("./eon.ts");
    return withEon(getEon(), await (await getOdin()).observe(role, data.note, session.sub));
  });

export const sendTraffic = createServerFn({ method: "POST" })
  .validator((input: unknown) => trafficSchema.parse(input))
  .handler(async ({ data }) => {
    const session = await callerSession();
    const role = consoleRole(session, data.role);
    const { getEon, getOdin } = await import("./store.server.ts");
    const { withEon } = await import("./eon.ts");
    return withEon(getEon(), await (await getOdin()).sendTraffic(role, data.to, data.body, session.sub));
  });
