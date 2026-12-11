// Smoke test for the built Worker, run in workerd by `wrangler dev` (local, no login, no upload).
// The unit tests run the Worker's fetch in Node; this runs the bundle where it ships, so a Worker-only
// failure (for example a missing file URL or Node API) is caught before deploy.
import { spawn } from "node:child_process";
import { createServer } from "node:net";

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const wrangler = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--show-interactive-dev-session=false"], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
});
let log = "";
wrangler.stdout.on("data", (chunk) => (log += chunk));
wrangler.stderr.on("data", (chunk) => (log += chunk));

let failures = 0;
const check = (ok, label) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
  if (!ok) failures += 1;
};

try {
  await waitFor(`${base}/api/odin/health`, 120_000);
  const health = await fetch(`${base}/api/odin/health`);
  const body = await health.json().catch(() => null);
  check(health.status === 200 && body?.ok === true, "GET /api/odin/health answers 200 ok");
  check(!/request failed/.test(log), "no ODIN° request failure in the Worker log");

  const picture = await fetch(`${base}/api/odin/picture?role=observer`);
  check(picture.status === 503 || picture.status === 401, "signed picture route refuses without a Cumulus ID token");
  const root = await fetch(`${base}/`);
  check(root.status === 200, "root pointer answers 200");
} catch (error) {
  check(false, `worker smoke run: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  wrangler.kill();
}

if (failures > 0) {
  console.error(log.split("\n").slice(-40).join("\n"));
  process.exit(1);
}
console.log("smoke ok");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(url, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`no answer from ${url} within ${timeoutMs} ms`);
}
