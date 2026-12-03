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
