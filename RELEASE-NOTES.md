# Release notes: ODIN°™ MIL backend

Branch `feat/odin-mil-backend-12h`. Backend only. A simulation: no weapons-release modelling; only the commander approves a course.

## Unreleased (12-hour ship pass, 3 Dec 2026)

### Added
- `.github/workflows/ci.yml`: a CI gate on every push and pull request. Fresh `npm ci`, then `npm run check` (lint, strict typecheck, build, Worker packaging, 160 tests). No schedule; superseded runs are cancelled; runs on `ubuntu-latest` unless the repo variable `CI_RUNNER` is set.
- `RELEASE-NOTES.md` and a "Ship checklist" in `docs/PROGRESS.md`.

### Already on this branch (see docs/PROGRESS.md for each item)
- Cumulus ID sign-in on every role-bearing HTTP route and on the console server functions. Access tokens and malformed tokens are refused. No Amazon-hosted sign-in anywhere.
- Roles are capped at the caller's Cumulus ID grant; a request never raises clearance. Architect is capped at analyst.
- Request bodies capped at 16 KiB, streamed. Unexpected errors return a fixed message; details stay in the Worker log.
- Firmament ledger: serial appends, conditional head check, fail-closed signer list, exact entry-field check, signature and verdict caching.
- E(O)N™ Access token sent only over https. Labyrinth relay refuses bad input with 400.
- Safe headers on ODIN° and Architect answers (`no-store`, `nosniff`, `no-referrer`).

- Rate limits: every request per client address (300 a minute); every signed request per verified subject (240 a minute for reads, 60 for writes). 429 with `retry-after`. The `ODIN_RATE_LIMITER` binding decides when declared; without it each isolate counts on its own.
- Release packaging in the gate: `npm run package` (pinned `wrangler@4.170.0`, dry run, no upload).

### Known limits (not fixed in this release)
- The Firmament ledger and the exercise world are in memory. Signing keys come from `ODIN_LEDGER_SEED` (a Worker secret) or are generated per isolate. A restart with no seed starts a new ledger. The Durable Object store exists (`durable-store.ts`) but is not wired in. See docs/PROGRESS.md, "Open".
- Every picture re-verifies the whole ledger. Cost grows with ledger length.
- `src/lib/odin/api.ts` (console server functions) imports `@tanstack/*`, which is not a dependency of this package, so the typecheck excludes it. Its auth is covered by `console-auth.ts` tests only.
- `npm audit`: 0 vulnerabilities on the release commit (run 3 Dec 2026).
- The legacy `/architct/v1` path and `ARCHITCT_PRODUCT_TOKEN` are still read, for one release. Remove after confirming no caller.

### Breaking changes
- None to the HTTP contract in this pass. Every route except `/api/odin/health` needs a Cumulus ID token (`typ` ID, not access token).
