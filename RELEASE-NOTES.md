# Release notes: ODIN°™ MIL backend

Branch `feat/odin-mil-backend-12h`. Backend only. A simulation: no weapons-release modelling; only the commander approves a course.

## Unreleased (12-hour ship pass, 3 Dec 2026)

### Added
- `.github/workflows/ci.yml`: a CI gate on every push and pull request. Fresh `npm ci`, then `npm run check` (lint, strict typecheck, build, 148 tests). No schedule; superseded runs are cancelled; runs on `ubuntu-latest` unless the repo variable `CI_RUNNER` is set.
- `RELEASE-NOTES.md` and a "Ship checklist" in `docs/PROGRESS.md`.

### Already on this branch (see docs/PROGRESS.md for each item)
- Cumulus ID sign-in on every role-bearing HTTP route and on the console server functions. Access tokens and malformed tokens are refused. No Amazon-hosted sign-in anywhere.
- Roles are capped at the caller's Cumulus ID grant; a request never raises clearance. Architect is capped at analyst.
- Request bodies capped at 16 KiB, streamed. Unexpected errors return a fixed message; details stay in the Worker log.
- Firmament ledger: serial appends, conditional head check, fail-closed signer list, exact entry-field check, signature and verdict caching.
- E(O)N™ Access token sent only over https. Labyrinth relay refuses bad input with 400.
- Safe headers on ODIN° and Architect answers (`no-store`, `nosniff`, `no-referrer`).

### Known limits (not fixed in this release)
- The Firmament ledger and the exercise world are in memory. Signing keys come from `ODIN_LEDGER_SEED` (a Worker secret) or are generated per isolate. A restart with no seed starts a new ledger. The Durable Object store exists (`durable-store.ts`) but is not wired in. See docs/PROGRESS.md, "Open".
- Every picture re-verifies the whole ledger. Cost grows with ledger length.
- `src/lib/odin/api.ts` (console server functions) imports `@tanstack/*`, which is not a dependency of this package, so the typecheck excludes it. Its auth is covered by `console-auth.ts` tests only.
- `npm audit` could not be run from the build sandbox (no registry access). Run it before release.

### Breaking changes
- None to the HTTP contract in this pass. Every route except `/api/odin/health` needs a Cumulus ID token (`typ` ID, not access token).
