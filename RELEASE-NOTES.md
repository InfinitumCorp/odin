# Release notes: ODIN°™ MIL backend

Branch `feat/odin-mil-backend-12h`. Backend only. A simulation: no weapons-release modelling; only the commander approves a course.

## Unreleased (12-hour ship pass, 3 Dec 2026)

### Added
- Schema-versioned API: every ODIN° answer carries `x-odin-api-version: 1`; health reports `api.version`.
- Operational metrics: `GET /api/odin/metrics` (commander only) returns request counts by route and status class, and refusals by reason. Counters use fixed route names only, and hold no subject, address, token or content.
- Structured refusal log: each refused request writes one JSON line (route, status, reason) to the Worker log.
- Idempotency keys on ODINВ° write routes: a POST with `Idempotency-Key` (8 to 128 safe characters) is answered once per key and caller; a retry gets the first answer back. A reused key with a different body is 422; a concurrent duplicate is 409. Server errors are not kept. Kept 15 minutes in memory, at most 500 keys per isolate.
- `.github/workflows/ci.yml`: a CI gate on every push and pull request. Fresh `npm ci`, then `npm run check` (lint, strict typecheck, build, Worker packaging, smoke, 166 tests). No schedule; superseded runs are cancelled; runs on `ubuntu-latest` unless the repo variable `CI_RUNNER` is set.
- `RELEASE-NOTES.md` and a "Ship checklist" in `docs/PROGRESS.md`.

### Already on this branch (see docs/PROGRESS.md for each item)
- Cumulus ID sign-in on every role-bearing HTTP route and on the console server functions. Access tokens and malformed tokens are refused. No Amazon-hosted sign-in anywhere.
- Roles are capped at the caller's Cumulus ID grant; a request never raises clearance. Architect is capped at analyst.
- Request bodies capped at 16 KiB, streamed. Unexpected errors return a fixed message; details stay in the Worker log.
- Firmament ledger: serial appends, conditional head check, fail-closed signer list, exact entry-field check, signature and verdict caching.
- E(O)N™ Access token sent only over https. Labyrinth relay refuses bad input with 400.
- Safe headers on ODIN° and Architect answers (`no-store`, `nosniff`, `no-referrer`).

- Rate limits: every request per client address (300 a minute); every signed request per verified subject (240 a minute for reads, 60 for writes). 429 with `retry-after`. The `ODIN_RATE_ADDRESS`, `ODIN_RATE_READ` and `ODIN_RATE_WRITE` bindings are declared in `wrangler.toml`, so the count is shared across isolates once deployed.
- Release packaging in the gate: `npm run package` (pinned `wrangler@4.170.0`, dry run, no upload).
- Worker smoke test in the gate: `npm run smoke` runs the bundle under `wrangler dev --local` and checks health, the sign-in refusal and the root.

### Fixed in this pass
- The Worker's health route answered 500 on every request. The live geo router resolved a file URL that does not exist in a Worker bundle. Geo routing stays off by default and a missing dataset never fails a request. Found by the smoke test above, not by the Node tests.
- Per-rule rate-limit bindings: `ODIN_RATE_ADDRESS`, `ODIN_RATE_READ`, `ODIN_RATE_WRITE`. Each rule reads its own binding (a Workers binding's limit is fixed in wrangler.toml).

### Known limits (not fixed in this release)
- The Firmament ledger and the exercise world are in memory. Signing keys come from `ODIN_LEDGER_SEED` (a Worker secret) or are generated per isolate. A restart with no seed starts a new ledger. The Durable Object store exists (`durable-store.ts`) but is not wired in. See docs/PROGRESS.md, "Open".
- Every picture re-verifies the whole ledger. Cost grows with ledger length.
- `src/lib/odin/api.ts` (console server functions) imports `@tanstack/*`, which is not a dependency of this package, so the typecheck excludes it. Its auth is covered by `console-auth.ts` tests only.
- `npm audit`: 3 high advisories, all dev-only (wrangler's local tooling: `miniflare`, `ws`). The only fix is a breaking wrangler upgrade (`npm audit fix --force`), so it is not applied. Not in the deployed Worker bundle.
- The retired `/architct/v1` path and `ARCHITCT_PRODUCT_TOKEN` name were removed in this pass (no caller found in InfinitumCorp; the route now 404s). Use `ARCHITECT_PRODUCT_TOKEN` only.

### Breaking changes
- Removed: the `/architct/v1/actions` alias (404 now) and the `ARCHITCT_PRODUCT_TOKEN` name. Nothing is deployed yet, so no live caller is affected. Use `/architect/v1/actions` and `ARCHITECT_PRODUCT_TOKEN`.
- Otherwise none to the HTTP contract in this pass. Every route except `/api/odin/health` needs a Cumulus ID token (`typ` ID, not access token).

## Unreleased (ship pass, 3 Dec 2026)
- Dev-tooling audit: `ws` pinned to 8.23.1 via npm override; `npm audit` reports 0 vulnerabilities. No runtime change.
- Fresh-clone gate verified on fdc49b5: `npm ci`, `npm run check`, 165 of 165 tests.
- Not deployed. Open items for William are in docs/PROGRESS.md under "Needs William".
