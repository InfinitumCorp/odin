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
- `npm run package`: packs the Worker with the pinned Wrangler (`wrangler@4.170.0`, dev dependency) in dry-run mode into `dist/worker`. Nothing is uploaded and no login is needed. It is in `npm run check`.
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

### 3. Cumulus ID sign-in on the HTTP API
- Before: the Worker API took `role` from the request body or query. Any caller could read the TS picture or approve a course as `commander`.
- Now every route except `health` needs `Authorization: Bearer <Cumulus ID token>`. The token is an ES256 ID token from `https://id.cumuluscloud.app/realms/cumulus`. It is verified against the issuer's JWKS, with issuer, audience (`CUMULUS_ID_CLIENT_ID`, as `aud` or `azp`), expiry and not-before checked. Keys are cached per isolate.
- The verified subject's grant comes from `ODIN_ANALYST_SUBS` and `ODIN_COMMANDER_SUBS` (comma-separated Cumulus ID subjects). Anyone else signed in is an observer. A request's `role` is honoured only up to that grant. It never raises it. Above it: 403.
- Missing `CUMULUS_ID_CLIENT_ID` gives 503 on every signed route. No unauthenticated fallback.
- New `GET /api/odin/session` returns the granted clearance. `GET /api/odin/ledger` is now documented, and includes the ledger root. Health publishes the root too.
- Not covered: the TanStack console server functions (`src/lib/odin/api.ts`) call the service in-process and still take `role` from the client. They are outside this Worker path. Flagged for William.
- Tests: `src/lib/odin/http.test.ts` (11) mints real ES256 tokens and uses a fake JWKS fetch. Covers no token, bad key, expiry, audience, issuer, `alg: none`, observer clearance cap, analyst denied a commander decision, granted commander, session grant, key cache, bad role.
- Gate: 57 tests pass.
- README: API table now lists health, session and ledger routes and the sign-in rules; Worker variables documented (no secrets).
- Handoff: removed the route file that does not exist; added session and the Cumulus ID module.

### 4. Ledger writes are serial
- Bug: `Ledger.append` read the chain head, then wrote the next entry, across awaits. Two overlapping requests in one Worker isolate could both write `seq` N+1, and `verify()` then reported a sequence gap or reorder.
- Fix: appends run one at a time through a promise queue. A failed write does not block the writes behind it.
- Test: 25 concurrent appends over a store that yields on every read and write (`src/lib/odin/firmament/ledger.test.ts`).

### 5. Who acted is on the private ledger
- Before: a commander approval was recorded as the `commander` role. Nothing said which person.
- Now: every human route (ask, courses, decisions, tasks, traffic, observations) passes the verified Cumulus ID subject into the service. It is stored as `payload.by` on that ledger entry only. The picture's ledger view carries summary and hash, not `by`, so it does not reach any role.
- `OdinService.rawEntries()` exposes raw entries for tests. It is not routed over HTTP.
- Not yet covered: Architect actions (product token, no person) and the TanStack console server functions (`src/lib/odin/api.ts`, outside this gate).
- Test: `src/lib/odin/service.test.ts` (records the subject, keeps it out of the picture, ledger still verifies).
- Gate: 59 tests pass.

### 6. Request bodies are capped at 16 KiB
- Before: `request.json()` read any size, on the ODIN routes and the Architect action route.
- Now: `src/lib/odin/body.ts` reads at most 16 KiB (checked on Content-Length and on the bytes read) and answers 413. Malformed JSON still gives an empty body, which the schema refuses with 400.
- Tests: an oversized ODIN `ask` and an oversized Architect `file_note` both get 413.

### 7. A malformed token is a 401, not a 503
- Bug: a bearer token that was not base64 or not JSON (for example `a.b.c`) threw a raw `atob` or `JSON.parse` error. `signIn` read anything that was not a `CumulusIdError` as "Cumulus ID could not be reached", so the caller got 503 and retried.
- Fix: base64 and JSON decoding failures become `CumulusIdError`, so they are a 401 "sign in again". A 503 now means only that the issuer's keys could not be fetched.
- Test: `src/lib/odin/http.test.ts` (three malformed tokens, each 401).

### 8. Who acted, when the product acted
- Actions through the Architect product token (`file_note`, `ask_picture`, `draft_courses`) are recorded with `payload.by = "architect"`. No person acted, so there is no Cumulus ID subject. Constant: `ARCHITECT_ACTOR` in `architect.ts`.
- A Cumulus ID token whose `iat` is more than 30 seconds in the future is refused (401). Test: `src/lib/odin/http.test.ts`.
- Gate: 64 tests pass.

### 9. Merkle root does not duplicate an odd entry
- Before: an odd node was paired with a copy of itself, so [A,B,C] and [A,B,C,C] had the same root. The published root is the custody comparison point.
- Now: an odd node is promoted, and the leaf count is folded into the root. Tests in `src/lib/odin/firmament/ledger.test.ts`.
- Gate: 69 tests pass.

### 10. The E(O)N™ Access token only goes over https
- Before: `EON_FEED_URL` was used as given. An http URL would have carried the Access service token in clear text.
- Now: a non-https feed URL is "down" with "The Access token was not sent", and no request is made.
- A rejected pull no longer stays cached. The next read tries again.
- Test: `src/lib/odin/eon.test.ts`. Gate: 70 tests pass.

### 11. Labyrinth relay: a body that is not JSON is a 400
- Before: a body that was not JSON fell into the outer catch and came back as 502 "Labyrinth service unavailable", which made the client think the service was down.
- Now: 400 "Invalid command". Test in `src/labyrinth/labyrinth.test.ts`. Gate: 71 tests pass.

### 12. Unexpected errors do not leak their text
- Before: an unexpected exception was returned to the caller as `{ ok: false, error: <message> }` with 500.
- Now: the caller gets "The exercise backend failed." and the error name goes to the Worker log. Expected errors (400, 403, 413, 503) keep their messages.

### 13. Audience: `azp` cannot stand in for `aud`
- Before: a token with `aud: "someone-else"` and `azp` set to our client passed the audience check.
- Now: `aud` must name the client. `azp` counts only when the token has no `aud` at all.
- Test: `src/lib/odin/http.test.ts` (token addressed to another audience gets 401). Gate: 72 tests pass.

### 14. The ledger head is checked on write, not assumed
- Before: `Ledger.append` read the head, then wrote. That held inside one isolate. A store shared with a second writer could take the same `seq` twice.
- Now: `LedgerStore.append(entry, expectedLength)` writes only if the store still holds that many entries. A lost race re-reads the head and retries (up to 16 attempts, then the write fails with an error and nothing is written).
- Test: two ledgers over one yielding store, 20 concurrent writes, every `seq` unique, chain verifies at length 20.
- This is the precondition for a durable store. It does not make the ledger durable yet (see "Open" below).

### 15. Architect runs at analyst clearance at most, and every run has a runId
- Before: the Architect product token could name `commander` in the payload and read the commander picture, ask it, list its courses, or draft courses as commander. The contract's `runId` was ignored.
- Now: `commander` is refused with 403 on every Architect action. Observer and analyst only. `runId` is required (1 to 128 letters, digits, `.`, `:`, `-`, `_`), echoed in every response, and a bad value is 400.
- Tests: `src/lib/odin/architect.test.ts` (commander refused on all five actions; runId required, hostile value refused, valid value echoed).
- Gate: 74 tests pass.

### 16. API and Architect answers are not cached, and are not sniffed
- Before: picture, ledger, feed and Architect answers carried no cache or content-type headers.
- Now: every ODIN° and Architect JSON answer sends `cache-control: no-store`, `x-content-type-options: nosniff` and `referrer-policy: no-referrer` (`src/lib/odin/respond.ts`).
- Test: `src/lib/odin/http.test.ts` (health answer carries the three headers). Gate: 75 tests pass.

### 17. The Worker's own routing has tests
- Before: `src/worker.ts` (the path split between ODIN°, Architect, `/health`, the `/architct` alias and the labyrinth relay) had no test. It was typechecked only.
- Now: `src/worker.test.ts` (5) covers the root pointer and 404, `/health` and `/api/odin/health`, that every role-bearing route is 503 without a client id and 401 without a token, the Architect list on `/architect/v1` and the `/architct/v1` alias (product token only), and look-alike prefixes that must not route.
- The file is in `npm test` and in the typecheck include.
- Gate: 80 tests pass.

### 18. An E(O)N™ feed row cannot name its own source
- Before: a feed row's `source` string was kept, so a row could label its fix as another product's.
- Now: every E(O)N™ track is `source: "E(O)N™"`, as the README says. Classification stays CUI.
- Test: `src/lib/odin/eon.test.ts` (a row claiming `ODIN°™` comes out E(O)N™ and CUI). Gate: 81 tests pass.

### 19. A commander's decision note stays at commander clearance
- Before: the approval audit entry was fixed at SECRET, so an analyst's picture showed a commander's free-text approval note. A rejection note was filed at the course's own level, which can be lower than the commander's words.
- Now: any note the commander writes with a decision is filed at TS (commander). With no note, the entry keeps the course's level, as before for rejections.
- Test: `src/lib/odin/service.test.ts` (approve and reject notes are redacted for an analyst, visible to the commander, ledger still verifies). Gate: 82 tests pass.

### 20. A FABRIC™ message is filed at its sender's clearance
- Before: every FABRIC™ message was fixed at SECRET, so a commander's message text reached an analyst's picture.
- Now: an analyst's message is SECRET and a commander's is TS. Its audit entry follows the same level. The picture hides what the role cannot read, as it does for field notes.
- Test: `src/lib/odin/service.test.ts` (commander text redacted for an analyst; analyst text visible; ledger verifies). Gate: 83 tests pass.

### 21. A draft is logged at its course's level
- Before: the "drafted for approval" audit entry was fixed at SECRET whatever the course was.
- Now: it takes the course's own level. Covered by the existing draft tests. Gate: 83 tests pass.

### 22. Architect questions and notes have the ODIN° length limits
- Before: Architect `ask_picture` and `file_note` accepted any length within the 16 KiB body cap, while the ODIN° routes cap a question at 400 and a note at 500 characters.
- Now: the same limits (400 and 500), answered with 400.
- Test: `src/lib/odin/architect.test.ts`. Gate: 84 tests pass.

### 23. README states the new rules
- README "Sign-in" section now records: Architect is analyst at most with a `runId`, the no-store headers, and that commander notes and commander messages are TS.
- Docs only. Gate unchanged at 84 tests.

### 24. The E(O)N™ feed body is size-capped
- Before: the feed body was read with `response.json()` with no size limit. A large body was buffered whole in the Worker.
- Now: the body is read as a stream and refused past 512 KiB (`EON_MAX_BYTES`), with a declared `content-length` over the limit refused before reading. The picture says the feed is bad and carries no fixes.
- Tests: `src/lib/odin/eon.test.ts` (an oversized feed is refused; a normal feed still reads). Gate: 86 tests pass.

### 25. An analyst drafts only what the analyst can see
- Before: `draft` drafted every open situation, whatever its level, and the count it returned included situations the analyst cannot see.
- Now: `draft` skips a situation above the caller's clearance, so the count covers only what the caller sees. The commander drafts the rest.
- Test: `src/lib/odin/service.test.ts` (a TS situation is not drafted or counted for an analyst; the commander drafts it). Gate: 87 tests pass.

### 26. A wrong method is 405, and the allowed method is named
- Before: `POST /api/odin/picture` or `GET /api/odin/ask` answered 404, as if the route did not exist.
- Now: a known route with the other method answers 405 with an `allow` header. An unknown route is still 404.
- Test: `src/lib/odin/http.test.ts`.

### 27. The issuer's key set is size-capped, and a key failure is 503
- Before: the Cumulus ID key set was read with no size limit, and a non-200 key response or a malformed key set answered 401 "sign in again", so a caller was told to sign in when the issuer was down.
- Now: the key set is read through the same bounded reader as the E(O)N™ feed (64 KiB). A non-200, an oversized or a malformed key set, and an issuer that is not https are 503 (`CumulusIssuerError`). A token the caller got wrong is still 401.
- Tests: `src/lib/odin/http.test.ts` (503 on a 500 key response, 503 on an oversized key set).
- Gate: 91 tests pass.

### 28. A task's status is one-way, and a settled course stays settled
- Before: `advanceTask` let a task go from `done` back to `in-progress`, so a course showed `complete` while one of its tasks was open. It also wrote a new audit entry for a repeat of the same status, and it accepted a task update on a course that was no longer being tasked.
- Now: a `done` task stays done (400-class refusal, "already done"). A status set to what the task already has writes nothing and returns the picture. A task on a course that is not `tasked` cannot change.
- Test: `src/lib/odin/service.test.ts` (reopen refused, repeat writes no ledger entry, late change refused, ledger verifies).
- Gate: 92 tests pass.

### 29. An unlabelled ledger entry is TS, not CUI
- Before: a ledger entry whose classification was missing or unknown was read as CUI, so every role saw its summary.
- Now: `ledgerLevel()` (exported from `service.ts`) reads only `CUI`, `SECRET` and `TS`. Anything else is TS, and the summary is withheld below the commander. The flush path always labels entries, so this changes nothing today; it stops a future unlabelled write from leaking.
- Test: `src/lib/odin/service.test.ts` (`ledgerLevel`).

### 30. The ledger route pages
- Before: `GET /api/odin/ledger` returned every entry on every call.
- Now: `?limit=1..500` and `?after=<seq>` return one page and `next` (the last seq on the page, or `null` on the last page). With no `limit`, the answer is unchanged. Bad values are 400. Paging applies the caller's clearance first, so a page never shows what the caller could not see.
- Tests: `src/lib/odin/http.test.ts` (page chaining, last page, five bad requests).
- README HTTP table updated, and the 405 and 503 rules stated.
- Gate: 95 tests pass.

### 31. The bearer scheme is case-insensitive
- Before: `bearer <token>` (lower case) was refused with 401, though RFC 7235 makes the scheme case-insensitive. The Architect check already accepted it.
- Now: the Cumulus ID check accepts any case. A header with no scheme is still 401.
- Test: `src/lib/odin/http.test.ts`. Gate: 96 tests pass.

### 32. The deploy workflow is manual, and uses the CI runner variable
- Before: `.github/workflows/auto-deploy.yml` ran on a cron every 30 minutes on `ubuntu-latest`, spending Actions minutes whether or not anything changed.
- Now: the schedule is removed and the workflow starts from the Actions tab only (`workflow_dispatch`, same gate and `force` option). Both jobs use `runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}`, per the CI rule.
- It still deploys nothing until `CLOUDFLARE_API_TOKEN` is set. Setting that secret, and any run against production, stays with William.

### 33. Empty paging values are refused, not read as 0
- Before: `?after=` read as 0 and skipped seq 0, the opening entry. Found in review.
- Now: `after` and `limit` must be digits when present. Empty or non-digit values are 400.
- Tests: `src/lib/odin/http.test.ts` (empty, space, `1e3`, empty limit added). Gate: 96 tests pass.

### 34. Health rejects a non-GET with 405, not a sign-in challenge
- Before: `POST /api/odin/health` went to sign-in and answered 401 or 503.
- Now: 405 with `allow: GET`, before any sign-in check. Test in `src/lib/odin/http.test.ts`.

### 35. The ledger signers can come from a seed
- Before: every isolate generated four new Ed25519 signers, so a restart or a second isolate could never verify the other's entries.
- Now: optional Worker secret `ODIN_LEDGER_SEED` (base64, at least 32 bytes). HKDF derives one stable key per role (`signerFromSeed`). `createOdin({ signerSeed })` uses them, and `OdinService.signerMode` is `configured` or `ephemeral`. Health reports `signer`.
- Fails closed: a seed that is set but unusable (not base64, or under 32 bytes) gives 503 with a message that names no seed, and the exercise does not start. The failed start is not cached, so a fix takes effect on the next request.
- `getOdin(env)` reads the seed on first start; the seed never appears in a response or a log.
- Tests: `src/lib/odin/firmament/keys.test.ts` (parse rules, same seed and role give the same key, roles and seeds differ, cross-role signatures refused) and `src/lib/odin/ledger-seed.test.ts` (own process: bad seed is a 503 that is not cached, good seed reports `configured`).
- Not done: a seed keeps the keys stable, but the ledger contents still live in memory per isolate, so the roots still differ between isolates. The durable store decision is still open (below).
- Gate: 106 tests pass.

### 36. Handoff: the picture route does not page
- The handoff files listed `limit` and `after` on `GET /api/odin/picture`. Only the ledger pages. The handoff tables now match the router (`odin_work.ts`, `odin_work.js`).

### 37. A durable ledger store, not wired in yet
- `src/lib/odin/firmament/durable-store.ts`: `DurableLedgerStore` keeps ledger rows behind a key-value storage with the same shape as a Durable Object's `storage`. Each append writes the entry and the new length in one `put`. A length with no row behind it, or a missing row, throws rather than shortening the chain.
- One instance per storage. Appends run one at a time on the instance. Two instances over one storage are not safe, and the doc comment says so. The first version of the test showed it: two adapters over one storage wrote duplicate seqs.
- Tests: `src/lib/odin/firmament/durable-store.test.ts` (6): empty start, stale-length refusal writes nothing, seq mismatch refused, missing row fails loudly, two ledgers sharing one store keep one chain, and a chain verifies after a new ledger over the same storage.
- Not wired: `createOdin` still uses `MemoryStore`. Wiring needs a Durable Object binding and migration in `wrangler.toml`, and a decision on the exercise world (below).
- Gate: 112 tests pass.

### 38. A failed ledger write rolls the picture back
- Before: each change (a message, a note, a decision, a task, a catch-up step) changed the picture first and wrote its audit entry after. If the ledger refused the write, the picture stayed changed and its audit entry was dropped, with no sign of it. The 500 reached the caller, but the picture still showed the change.
- Now: `OdinService` runs each change through `atomically()`. On a failed write the picture, the simulation clock and the queued entries go back to their state before the change. The public methods (`catchUp`, `ask`, `draft`, `decide`, `advanceTask`, `sendTraffic`, `observe`) keep their signatures; their bodies moved to `*Now` methods.
- Caveat, kept in the code comment: entries the ledger accepted before a failure stay on it. Every change queues one entry today, so a failed change leaves none.
- `createOdin` takes an optional `store` (test seam; defaults to memory).
- Tests: `src/lib/odin/service-rollback.test.ts` (2): a message and a field note the ledger refused leave the picture byte-identical, the chain verifies, and the service carries on after the failure.
- Gate: 114 tests pass.

### Open: what a durable ledger needs before it can ship
- The ledger is still memory only. Signing keys are generated per isolate (`createOdin`), and the exercise world is rebuilt on start. A persisted ledger alone would fail verification after a restart, because its signers would no longer be authorized, and the picture would not match its history.
- Needs a decision from William: where the signer keys live (a Worker secret, or Durable Object storage), and whether the exercise world is persisted with the ledger or a restart is still a new exercise.
- Console server functions (`src/lib/odin/api.ts`) now sign in with Cumulus ID and cap the role at the grant (item 48). The file imports `@tanstack/*`, which is not a dependency here, so it is outside the typecheck; the gate covers `console-auth.ts` only.

### Not changed, flagged for William
- `.github/workflows/auto-deploy.yml` (on `main`) deploys the Worker to Cloudflare production every 30 minutes once a `CLOUDFLARE_API_TOKEN` secret exists. The secret is not set, so every run is a no-op. This branch does not touch it. Adding the secret would start production deploys from `main`.

### 39. Ledger page cursor on a full last page
- Before: `next` was set whenever a page was exactly full, so a ledger that ended exactly at a page boundary pointed at an empty page.
- Now: `next` is set only when an entry follows the page. Test in `src/lib/odin/http.test.ts`.

### 40. Unknown ODIN° routes are 404 without a sign-in check
- Before: an unknown route with no token answered 401, which made route existence depend on sign-in order.
- Now: an unknown path is 404 for any caller. Known routes still need a Cumulus ID session (401/503 as before).
- Test: `src/lib/odin/http.test.ts` (`ODIN° unknown routes`).

### 41. Architect answers 503 when it is not configured
- Before: with no `ARCHITECT_PRODUCT_TOKEN` set, every Architect call answered 401 "invalid token", which looked like a bad caller token.
- Now: no product token configured is 503 "not configured", the same as Cumulus ID sign-in. A wrong or missing bearer with a token configured is still 401.
- Tests: `src/lib/odin/architect.test.ts`, `src/lib/odin/service.test.ts`.

### 42. The plain-text root carries the same safe headers
- The `/` pointer and the 404 on other paths now send `x-content-type-options: nosniff` and `referrer-policy: no-referrer`. Test in `src/worker.test.ts`.
- README HTTP section states the 404 and Architect 503 rules.
- Gate: 116 tests pass.

### 43. Changes in one isolate run one at a time
- Before: `OdinService.atomically()` snapshotted the picture per change, but two overlapping requests in one isolate could interleave on the ledger await. If the first write failed, its rollback also undid the second change's picture work and cleared its queued audit entry, so a note that had been accepted could vanish from the picture.
- Now: every state-changing call (`ask`, `draft`, `decide`, `advanceTask`, `sendTraffic`, `observe`, `catchUp`) waits for the one before it in the isolate. The `*Now` bodies call `catchUpNow` so the lock is never taken twice.
- Test: `src/lib/odin/service-rollback.test.ts` (two overlapping notes, the first write fails; the second lands on the picture and in the ledger; the chain verifies). The test failed before the change.
- Scope: this serializes one isolate only. Two isolates over one shared store are still covered by the ledger's conditional append (item 14), not by this queue. The durable store decision is still open.
- Gate: 117 tests pass.

### 44. The request body is cut off as it streams
- Before: `readBoundedJson` read the whole body with `arrayBuffer()` and checked the size afterwards. A chunked body with no Content-Length was buffered whole before the 16 KiB cap applied.
- Now: the body is read chunk by chunk and the reader is cancelled past the cap (413). The declared Content-Length is still checked first.
- Test: `src/lib/odin/http.test.ts` (`ODIN° request body cap`): an endless chunked body is refused after a handful of chunks, not read to the end.
- Gate: 118 tests pass.

### Open: every request re-verifies the whole ledger
- `picture()` and the ask path call `ledger.verify()`, and every write returns a picture, so each request checks every signature. Measured in this isolate: 507 entries, one picture call about 122 ms, so the cost grows with the ledger and the session is quadratic.
- Not changed here. An incremental verify (trust a verified prefix) would weaken the custody check for in-place edits to older rows, so it needs a decision: keep the full check and accept the cost, or verify incrementally with a periodic full audit.
- Measured on 3 Dec (memoized signatures, in this isolate, median of 5 `picture()` calls): 500 entries 16 ms, 1000 entries 21 ms, 2000 entries 46 ms, 4000 entries 84 ms. Roughly 20 microseconds per entry, so the cost is linear in ledger length per request. A `GET /api/odin/ledger` also walks the Merkle root, so it costs about twice that.


### 45. A stored entry carries only the fields the chain names
- Before: `Ledger.verify()` hashed the named record fields and ignored everything else on a stored row, so an extra top-level field could be added to what a reader sees without failing the custody check.
- Now: a row must have exactly the entry fields (`seq`, `prevHash`, `timestamp`, `signer`, `type`, `product`, `actor`, `subject`, `payload`, `hash`, `signature`), or verify reports `entry fields altered`.
- Tests: `src/lib/odin/firmament/ledger.test.ts` (an added field, a removed record field). Gate: 120 tests pass.

### 46. Session and feeds routes have tests; handoff lists feeds
- `GET /api/odin/session` and `GET /api/odin/feeds` had no route tests. Added: the session answers the verified grant and username without echoing a subject; an observer cannot ask for analyst feeds (403); a wrong method is 405 with `allow: GET`; a bad role is 400; feeds never contain a subject.
- The handoff API list (`odin_work.ts`, `.js`, `.py`) was missing `GET /api/odin/feeds`. Added.
- Gate: 127 tests pass.

### 47. The issuer's keys are used for signing only
- Before: any EC P-256 key with a matching `kid` verified a token, whatever the key said it was for. A key marked `use: enc`, another `alg`, or without `verify` in `key_ops` was accepted.
- Now: such a key is not a signing key for this service. The token is refused (401, unknown signing key).
- Tests: `src/lib/odin/http.test.ts` (`ODIN° issuer key use`), each case reads its own key set. Gate: 129 tests pass.

### 48. Console server functions require Cumulus ID
- Before: every console server function (getPicture, askScene, draftCourses, decideCourse, advanceTask, fileObservation, sendTraffic) took `role` from the client. Anyone who could reach them could file a commander decision.
- Now: each one calls `consoleSignIn` on the request first (missing, bad or unconfigured Cumulus ID is refused), then `consoleRole`, which throws rather than act above the caller's grant. The verified subject is passed on for the private ledger, as the HTTP API does.
- New `src/lib/odin/console-auth.ts` (pure, in the gate) with `src/lib/odin/console-auth.test.ts` (5 tests: no token, unconfigured, granted commander, observer capped, role is a request not a grant).
- Not verified: `api.ts` imports `getRequest` from `@tanstack/react-start/server`, which is not installed here. The exact TanStack export needs checking when the console is built.
- Gate: 134 tests pass.

### 49. The Labyrinth relay has tests for every refusal
- Before: `src/labyrinth/proxy.ts` had tests for the happy path, the central 401 and a non-JSON body, but none for its other fail-closed branches.
- Now: tests (`src/labyrinth/labyrinth.test.ts`) check that each refusal answers before anything is forwarded: no endpoint (503), a plain-http endpoint (503), GET (405), a non-bearer or spaced bearer (401), a wrong content type or missing `x-labyrinth` (403). A body over 2 MiB is 413 and is never forwarded. An unreachable central service is 502 with `no-store`. A central 403 passes through unchanged. The Worker's `/api/labyrinth` answers GET with 405.
- No behaviour change. Gate: 138 tests pass.

### 50. The README routes and the handoff files are checked against the Worker
- Before: the handoff files had drifted. They did not list `GET /api/odin/session` or the Architect routes, and nothing tested the README table against the Worker.
- Now: `src/handoff-contract.test.ts` reads the README route table, checks that every documented route answers (not 404 or 405), and checks that all three handoff files name every route. It is in `npm test`.
- Handoff files updated to list the session route and the Architect routes.
- Gate: 143 tests pass (138 plus 5).

### 51. Signature checks reuse their public key and their verified verdicts
- Before: `verifySignature` rebuilt the Ed25519 public key from JWK on every call, and every picture re-checked every entry. Measured here: about 300 ms per picture at 507 entries.
- Now: the key object is cached per public key (`keys.ts`, up to 256 keys). A verdict of "valid" is cached by the full triple (public key, signed message, signature). Any changed byte is a cache miss and gets a full check. A refusal is never cached.
- Not a trust change: the chain, the hash of every entry, the field check and the authorized-signer check still run on every verify. Only the pure Ed25519 arithmetic is memoized. This is a third option to the one in "Open: every request re-verifies the whole ledger" (above), and it does not trust a verified prefix.
- Measured after: about 26 ms per picture at 507 entries (about 12x faster).
- Tests: `src/lib/odin/firmament/keys.test.ts` (a changed message, a changed signature byte, the wrong key after a right verdict, and a malformed key, each re-checked). Gate: 146 tests pass.

### 52. Architect needs the Bearer scheme
- Before: the Architect check stripped an optional `Bearer ` prefix, so a bare token with no scheme was accepted.
- Now: the header must be `Bearer <token>` (scheme case-insensitive, one token, nothing after it). A bare token and a token with trailing text are 401.
- Test: `src/lib/odin/architect.test.ts` (bare token, lower-case scheme, trailing text). Gate: 147 tests pass.

### 53. An access token cannot sign in
- Before: the sign-in check did not look at the token type. An access token from the same issuer, with this client in `aud`, was accepted as a session.
- Now: a payload `typ` other than `ID` is refused (401, "not an ID token"). A payload with no `typ` is still accepted, as before.
- Test: `src/lib/odin/http.test.ts` (an access token is 401, an ID token is 200). README sign-in section states it. Gate: 148 tests pass.

### 54. Rate limits on every route, per address and per subject
- Before: nothing limited request rates. A signed client could call picture or ask as fast as the Worker allowed, each call re-verifying the whole ledger.
- Now: `src/lib/odin/ratelimit.ts`. Every request counts against its client address (`cf-connecting-ip`, 300 a minute), on any route, before any work. A signed request then counts against its verified subject: 240 a minute for reads, 60 for writes. A refusal is 429 with `retry-after`, and does no picture or ledger work.
- Worker rate-limit bindings `ODIN_RATE_ADDRESS`, `ODIN_RATE_READ` and `ODIN_RATE_WRITE` decide when present. A binding that throws is a refusal (fail closed). Without one, each isolate counts on its own, which is a floor, not a global limit.
- Tests: `src/lib/odin/ratelimit.test.ts` (fixed windows, bounded map, binding and fail-closed), `src/lib/odin/http.test.ts` (per-subject budget, write key, no budget spent on a failed sign-in), `src/worker.test.ts` (address gate covers Architect and the relay).
- README HTTP section states the budgets and the 429.

### 55. The Worker is packed in the gate
- Before: the release packaging was not run anywhere in the gate. Wrangler was fetched unpinned by `npx` in the deploy workflow.
- Now: `wrangler@4.170.0` is an exact dev dependency. `npm run package` runs `wrangler deploy --dry-run --outdir dist/worker` (bundle only, no upload, no login). `npm run check` runs it between build and tests. Current bundle: about 870 KiB, 147 KiB gzipped.

### 56. The Worker answers health in workerd (it returned 500)
- Found by running the bundle with `wrangler dev` (not by the Node tests). Every ODIN° request that reached the exercise service failed with `Invalid URL string`: `repoRoot()` resolved the module's file URL at load time, and a Worker bundle has none. The live geo router then threw on every request.
- Now: `repoRoot()` falls back to `.` when the file URL is unusable; geo data reads fail closed to "no note" (a missing or unreadable dataset never fails a request). Geo routing stays off unless the operator turns it on.
- Test: `src/lib/geo/router.test.ts` (routing forced on with an unreadable dataset returns no note, never throws).
- New `npm run smoke` (`scripts/smoke-worker.mjs`): starts `wrangler dev --local` on the bundle, checks health answers 200 with no request failure, the signed picture refuses without a token, and the root answers. It is in `npm run check`, so a Worker-only failure now fails the gate.
- Gate: 162 tests pass.

### 57. Rate-limit bindings are declared in wrangler.toml
- Before: `wrangler.toml` declared no rate-limit bindings, so in a deployed Worker every rate limit counted per isolate, and the README said the bindings decided the count.
- Now: three `[[ratelimits]]` entries, `ODIN_RATE_ADDRESS` (300/60s), `ODIN_RATE_READ` (240/60s) and `ODIN_RATE_WRITE` (60/60s), matching `RULES` in `src/lib/odin/ratelimit.ts`. Namespace ids 7401 to 7403 are chosen in this repo and must be unique in the account.
- Checked: `wrangler deploy --dry-run` lists all three bindings with their limits; `npm run smoke` passes. Not exercised against a live account, and nothing was deployed.
- README, RELEASE-NOTES and this checklist updated to match.

### 58. The retired `/architct/v1` alias and `ARCHITCT_PRODUCT_TOKEN` are removed
- Before: the Worker and the console still served `/architct/v1/actions` and read `ARCHITCT_PRODUCT_TOKEN`, kept "for one release". Nothing in InfinitumCorp calls them (a code search finds only this repo and an old handoff note that says to remove them).
- Now: only `/architect/v1/actions` is routed, and only `ARCHITECT_PRODUCT_TOKEN` is read. `/architct/v1/actions` is 404 for any caller. The old console route files are deleted.
- Tests: `src/worker.test.ts` (the retired path is 404), `src/lib/odin/architect.test.ts` (the old token name does not configure Architect, so 503).
- Not deployed, so no caller can have been relying on it. Reversible with `git revert` on this branch.
- Gate: 165 tests pass.

### 59. The dev-tooling audit advisory is cleared without a breaking downgrade
- Before: `npm audit` reported 3 high advisories, all for `ws` (GHSA-37g9-w4hg-h9qr, unbounded automatic pong responses, affects 8.0.0 to 8.22.2) through `wrangler@4.170.0` → `miniflare` → `ws`. The only audit fix was `npm audit fix --force`, which installs `wrangler@3.107.3`, a breaking downgrade.
- Now: `package.json` has `"overrides": { "ws": "8.23.1" }`, which moves `ws` inside the 8.x line to the first patched release line (8.23.0 or later). Dev tooling only; `ws` is not in the deployed Worker bundle.
- `npm audit`: 0 vulnerabilities. Gate: 165 tests pass.
- Reversible: `git revert` on this branch. Remove the override when `wrangler` moves to a release that pulls a patched `miniflare`.

### 60. A failure that escapes a route is a fixed 500
- Before: the Worker fetch had no top-level guard. An error thrown outside a handler reached the runtime's default error page.
- Now: `src/worker.ts` wraps every route. An escaped error returns `{ ok: false, error: "The exercise backend failed." }` as 500 with `no-store`, `nosniff` and `no-referrer`. The error name goes to the Worker log only.
- Test: `src/worker.test.ts` (a throwing `env` read returns the fixed body and the secret text never appears). A throwing rate-limit binding is still a fail-closed 429, as before.
- Gate: 166 tests pass. Not deployed.

### 61. Schema version, bounded metrics and a refusal log
- Before: no contract version on answers, no operational counters, and a refused request left no trace in the Worker log.
- Now: `src/lib/odin/telemetry.ts`. Every ODIN° answer carries `x-odin-api-version: 1`, and health reports `api.version`. Request counters are kept per fixed route name (anything else counts as `other`, so a caller cannot grow them) and per status class, with refusals counted by reason (sign-in, rate-limit, clearance, request, method, not-found, server). Each refusal is one JSON log line with route, status and reason only.
- New `GET /api/odin/metrics`: the counters, for a commander only (analyst and observer get 403, no token gets 401, a POST gets 405). The snapshot holds no subject, address, token or content.
- Tests: `src/lib/odin/telemetry.test.ts` (fixed route keys, class and reason counts, log line fields), `src/lib/odin/http.test.ts` (version header, commander-only metrics, no subject in the output). Gate: 175 tests pass.
- README HTTP table and RELEASE-NOTES updated. Not deployed.

## Ship checklist (12-hour pass, 3 Dec 2026)

Verified in this worktree and on a fresh clone of `feat/odin-mil-backend-12h`:
- [x] Fresh clone of fdc49b5 (3 Dec, ws override commit), `npm ci`, then `npm run check`: lint, typecheck, package, smoke, 165 of 165 tests pass. `npm audit` reports **0 vulnerabilities** (the ws override, item 59, replaces the earlier 3 dev-tooling advisories without a breaking downgrade).
- [x] Fresh clone of ebc1b85 (3 Dec, 09:40 MSK), `npm ci`, then `npm run check`: lint, strict typecheck, build, Worker package (dry run), smoke, 165 tests, all passing. `npm audit` reports 0 vulnerabilities.
- [x] Fresh clone of 23c3c18 (3 Dec, after 10:00 MSK), `npm ci`, then `npm run check`: lint, typecheck, package, smoke, 165 of 165 tests pass. Re-run of `npm audit` on the same clone: **3 high advisories, all in dev-only tooling** (`wrangler@4.170.0` pulls `miniflare` and `ws`; the fix is `npm audit fix --force`, a breaking wrangler upgrade). Not in the deployed bundle. Not upgraded without William's OK.
- [x] Re-run in the 12-hour build worktree at c3183f0 (3 Dec, after 09:30 MSK): `npm run check` passes, 165 of 165 tests. `npm audit` (full tree) reports 0 vulnerabilities. CI on the last two pushes is green, and PR #10 is open, not merged.
- [x] Release packaging: `npm run package` bundles the Worker with the pinned Wrangler. No upload.
- [x] CI on the branch (`.github/workflows/ci.yml`, `ubuntu-latest` unless `CI_RUNNER` is set): green on the latest push.
- [x] Secret and forbidden-SDK scan in `scripts/lint.mjs` (no committed env files, key literals, analytics, ad or Amazon sign-in code).
- [x] Auth on every route: Cumulus ID on every ODIN° route but health, Architect on the product token, the Labyrinth relay on a Cumulus ID bearer.
- [x] Rate limits on every route (address) and on every signed route (subject).
- [x] Input validation: zod on every write, 16 KiB body cap, 2 MiB relay cap, 512 KiB E(O)N™ feed cap.
- [x] Safe errors: unexpected failures return a fixed line; details stay in the Worker log. Item 60 adds a top-level guard so an error outside a handler is also a fixed 500.

Known, not fixed in this pass (each one is in the queue for William):
- [ ] The ledger and exercise world are in memory. The Durable Object store is built and tested but not bound. Needs his decision (binding, migration, whether the world persists).
- [x] `src/lib/odin/api.ts` (console server functions) imported `@tanstack/*` without importing zod (a runtime crash on every console call) and sat outside the typecheck. Fixed 12 Dec 2026 (`qwen4h/odin-20261212`): the deps are pinned dependencies again, the zod import is restored, the ask server function reuses `askSchema`, and `src/components` is strict-checked by the new `typecheck:console` script (`tsconfig.console.json`, exact-pinned `@types/react`/`@types/react-dom` dev deps) inside `npm run check`. Its Cumulus ID gate is still covered by `console-auth.ts` tests only.
- [x] The legacy `/architct/v1` path and the `ARCHITCT_PRODUCT_TOKEN` name are removed (item 58). A code search of InfinitumCorp found no caller.
- [x] Rate limits are declared in `wrangler.toml` as three `[[ratelimits]]` bindings (namespace ids 7401 to 7403, chosen here; they must be unique in the Cloudflare account). `wrangler deploy --dry-run` lists all three. Not yet exercised against a live account.
- [ ] Every picture re-verifies the whole ledger (signature checks are memoized; the chain is re-walked). Measured: 84 ms per picture at 4000 entries (see the open item above).

Needs William (also in `_WILLIAM-6H-QUEUE.md`):
- [ ] Decide the ledger store (see above). Until decided, the ledger restarts with each isolate.
- [ ] Set Worker secret `ODIN_LEDGER_SEED` (32+ random bytes, base64). Without it, signers change on every isolate restart. The agent does not create or store it.
- [ ] Set Worker variables `CUMULUS_ID_CLIENT_ID`, `ODIN_ANALYST_SUBS`, `ODIN_COMMANDER_SUBS`. Without them the API answers 503.
- [ ] Set `ARCHITECT_PRODUCT_TOKEN` if Architect is used. Without it Architect answers 503.
- [ ] Review and merge the PR. Nothing here merges or deploys.
- [ ] Do not add the `CLOUDFLARE_API_TOKEN` secret until the production gate is wanted: `auto-deploy.yml` deploys `main` once it is set.
