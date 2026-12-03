# ODIN°™ MIL backend: progress log

Branch `feat/odin-mil-backend-12h`. Backend only: the Cloudflare Worker in `src/` and its private Firmament ledger.
This is a simulation. No weapons-release modelling. Only the commander approves a course.
No merges and no deploys from this branch. William approves both.

## Gate

Run before every commit:

```bash
npm run check    # lint + typecheck + tests
```

- `npm run lint`: MIL rules (no analytics, ads or Amazon-hosted sign-in code; no committed env files or key literals), then the typecheck.
- `npm run typecheck`: strict TypeScript over the Worker path (`tsconfig.json`).
- `npm run build`: the same typecheck. Wrangler bundles the Worker at deploy time; nothing is emitted here.
- `npm test`: Node test runner.

Not in the gate: `src/lib/odin/api.ts` and `src/routes/**`, the TanStack console server functions. They import `@tanstack/*`, which is not a dependency of this package, so they stay outside the Worker typecheck.

## Log

### 1. Build foundation
- Added `tsconfig.json` covering the Worker path and tests. Strict, with unused-locals checks.
- Fixed a `Uint8Array` typing error in `src/lib/geo/dat.ts`. No behaviour change.
- Added `scripts/lint.mjs` and the `typecheck`, `build`, `lint` and `check` scripts.
- Baseline before this step: 33 tests passing, strict typecheck failing (TanStack imports, one geo typing error).

### 2. Architect reads the Worker env; ledger fails closed
- Bug: `/architect/v1/actions` read its product token from `process.env`. Inside a Worker that is empty, so every Architect call was refused. The token now comes from the Worker `env` binding (`src/worker.ts` passes it through). Node callers still fall back to `process.env`.
- Token check compares SHA-256 digests in constant time, so the comparison does not depend on the presented token's length. Still 401 for a missing, wrong or empty token.
- Firmament ledger fails closed. Before: an empty signer allowlist accepted any signer and verified as intact. Now: no authorized signer means no writes, and `verify()` reports `no authorized signer`.
- New tests: `src/lib/odin/firmament/ledger.test.ts` (8) covers altered payload, broken chain link, sequence gap or reorder, a re-signed forgery by an unauthorized key, a signature attributed to another key, and the fail-closed case. `src/lib/odin/architect.test.ts` (5) covers env-only token, legacy name, empty and short bearers, a bad role, and an unknown action.
- Gate: 46 tests pass (was 33).
