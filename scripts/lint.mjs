// Repo lint for the ODIN° backend. No third-party linter is configured, so this
// checks the rules that matter for a military exercise backend and this public repo:
//   - no analytics, ad, or Cognito code (MIL rules)
//   - no env files (.env, .dev.vars) or private keys committed
//   - no literal API keys or tokens
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const files = execFileSync("git", ["ls-files"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean)
  .filter((f) => !f.startsWith("geo/") && f !== "package-lock.json");

const problems = [];

const forbiddenContent = [
  { name: "analytics SDK", re: /amplitude|google-analytics|gtag\(|googletagmanager|segment\.io|mixpanel/i },
  { name: "Amazon Cognito", re: /cognito/i },
  { name: "ad network", re: /admob|doubleclick|adsense/i },
];

const secretShapes = [
  { name: "private key block", re: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: "API key literal", re: /\b(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/ },
];

for (const file of files) {
  if (/(^|\/)(\.env|\.dev\.vars)(\.|$)/.test(file) && !file.endsWith(".example")) {
    problems.push(`${file}: env or local secret files must not be committed`);
    continue;
  }
  if (file === "scripts/lint.mjs") continue;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  if (text.includes("\u0000")) continue;
  for (const rule of [...forbiddenContent, ...secretShapes]) {
    if (rule.re.test(text)) problems.push(`${file}: ${rule.name} found`);
  }
}

if (problems.length) {
  console.error("lint failed:");
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`lint ok: ${files.length} tracked files checked`);
