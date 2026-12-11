# ODIN°™

Exercise backend for ODIN°™, the Infinitum Corporation® command suite.

It runs one simulated picture — Exercise NORTHLANTERN — through Observe, Orient, Decide and Act. A private Firmament Network™ ledger signs every sighting, draft, approval and message. Mission data is not written to the public nexus, there is no public token, and nothing is offered for sale.

This is a simulation. It is not for operational use. It does not model weapons release. An analyst may draft a course. Only the commander can approve one.

## What the backend does

- Files a field note through [HRVST]™. The note is stored at the filer's clearance.
- Answers plain questions from that picture.
- Drafts courses with SCALVS.ai™. Tasks them with :\ARCHITECT\\™ only after commander approval. A rejection reopens the situation. Finishing the tasks updates the picture.
- Records the chain of custody on a private, permissioned, Ed25519-signed hash chain.
- Holds FABRIC™ messages while the east relay is degraded, and releases them when that course is finished.
- Projects the picture into three public shapes: an ontology object, a Lattice entity, and a launch record. There is no live connection to those companies.
- Reads E(O)N™ MIL emitter fixes, read only. See [E(O)N™ MIL feed](#eon-mil-feed).
- Speaks the :\ARCHITECT\\™ action contract from InfinitumCorp/architect. An approval composes a rehearsal score. Architect cannot approve, send, or task itself.

## HTTP

Every route except health needs `Authorization: Bearer <Cumulus ID token>`. See [Sign-in](#sign-in).

| Method | Path | Body or query |
|---|---|---|
| GET | `/api/odin/health` | — (public: ledger state and root, E(O)N™ state) |
| GET | `/api/odin/session` | — (Cumulus ID session and granted clearance) |
| GET | `/api/odin/picture` | `?role=observer\|analyst\|commander` |
| GET | `/api/odin/feeds` | `?role=` |
| GET | `/api/odin/metrics` | — (commander only: request and refusal counters, no content) |
| GET | `/api/odin/ledger` | `?role=`, optional `&limit=1..500` and `&after=<seq>` to page (entries, head, root, `next`) |
| GET | `/architect/v1/actions` | Architect action list |
| POST | `/architect/v1/actions/{name}` | `{ runId, payload }` |
| POST | `/api/odin/ask` | `{ role, question }` |
| POST | `/api/odin/courses` | `{ role }` |
| POST | `/api/odin/decisions` | `{ role, courseId, decision, note? }` |
| POST | `/api/odin/tasks` | `{ role, taskId, status }` |
| POST | `/api/odin/traffic` | `{ role, to, body }` |
| POST | `/api/odin/observations` | `{ role, note }` |

Rate limits are fixed windows. Every request counts against its client address (300 a minute, any route). Each signed request then counts against the verified subject: 240 a minute for reads, 60 a minute for writes. A refusal is 429 with `retry-after`. Each budget has its own Worker rate-limit binding, declared in `wrangler.toml` (`[[ratelimits]]`): `ODIN_RATE_ADDRESS`, `ODIN_RATE_READ` and `ODIN_RATE_WRITE`. The binding decides the count across isolates. Without a binding, each isolate counts on its own.

Every answer carries `x-odin-api-version` (currently `1`); health reports `api.version`. A refused request is one JSON log line with its route, status and reason. A known route with the wrong method is 405, with an `allow` header. An unknown route is 404 without a sign-in check. A Cumulus ID issuer that cannot be read is 503. Architect answers 503 until `ARCHITECT_PRODUCT_TOKEN` is set, and 401 for a wrong bearer.

Roles are exercise clearances, not accounts. Observer is CUI. Analyst is SECRET. Commander is TS.

Every picture, and every result that carries one, has an `eon` field with the E(O)N™ feed state. Health reports it too.

Architect runs at analyst clearance at most. A commander request to Architect gets 403. Every Architect request carries a `runId` (1 to 128 letters, digits, `.`, `:`, `-`, `_`), echoed back. ODIN° and Architect answers are `no-store`, with no sniffing and no referrer.

A commander's note on an approval or rejection, and a message from the commander on FABRIC™, is filed at TS. A message from an analyst is filed at SECRET. A role reads only what its clearance allows; the rest is redacted.

## Sign-in

ODIN°™ signs people in with Cumulus ID (`id.cumuluscloud.app`). No app-local passcode or password. The API verifies the ES256 ID token against the issuer's keys, checking issuer, audience, expiry and not-before. An access token is refused, even from the same issuer.

- A verified subject's clearance comes from `ODIN_ANALYST_SUBS` and `ODIN_COMMANDER_SUBS` (comma-separated Cumulus ID subjects). Anyone else signed in is an observer.
- A request's `role` is honoured only up to that clearance. It cannot raise it.
- With no `CUMULUS_ID_CLIENT_ID`, every signed route answers 503. There is no open mode.
- Each human action is recorded on the private ledger with the verified Cumulus ID subject (`payload.by`). That subject is never shown in the picture. Architect actions are recorded as `architect`.
- Request bodies are capped at 16 KiB (413 above that).

Worker variables (not secrets): `CUMULUS_ID_CLIENT_ID`, `CUMULUS_ID_ISSUER` (optional, https only), `ODIN_ANALYST_SUBS`, `ODIN_COMMANDER_SUBS`.

Worker secret: `ODIN_LEDGER_SEED`, optional. Base64 of at least 32 random bytes. It derives the four ledger signers with HKDF, so their public keys are the same after a restart. Unset, the signers are generated for each isolate and health reports `"signer": "ephemeral"`. Set but unusable, the exercise answers 503 rather than start with a random key. Set it with `wrangler secret put ODIN_LEDGER_SEED`; never commit it.

The console's server functions (`src/lib/odin/api.ts`) use the same Cumulus ID sign-in (`console-auth.ts`): a missing or bad token is refused, and the role is capped at the caller's grant. They read the same Worker variables from `process.env`.

## E(O)N™ MIL feed

ODIN°™ pulls `GET https://eon.infinitumcorp.workers.dev/api/eon/feed/odin` from the server side and merges the located emitters into the picture. ODIN°™ never writes back to E(O)N™. Only emitter fixes leave E(O)N™; wearer positions, device health, EMCON and engagements do not.

- Tracks keep their `eon-` ids and `source` "E(O)N™". Rows without the `eon-` prefix are dropped, and an E(O)N™ row never replaces an ODIN°™ track.
- Every E(O)N™ fix enters the picture as CUI, so every role sees it.
- `grid` is in E(O)N™'s QUIETFIELD frame, in metres. It is shown as given and labelled with that frame. It is not mapped onto the ODIN°™ range grid.
- `eon` on the picture: `state` (`connected`, `not-configured`, `down`, `bad-feed`), `connected`, `tick`, `generatedAt`, `frame`, `tracks`, `checkedAt`, `line`. The console's Movement section shows where the tracks came from and the E(O)N™ tick.
- One pull at most every 10 seconds per isolate. A pull that takes longer than 4 seconds is dropped.

The E(O)N™ site is behind Cloudflare Access. Set an Access service token as Worker secrets:

```bash
npx wrangler secret put EON_ACCESS_CLIENT_ID
```

```bash
npx wrangler secret put EON_ACCESS_CLIENT_SECRET
```

`EON_FEED_URL` overrides the feed URL. With no token, or if the feed is down or sends bad JSON, the picture still works and says the E(O)N™ feed is not connected. The TanStack server functions read the same names from `process.env`. Never commit the token.

## Geo routing

Geo routing is off unless an operator turns it on. While it is off, the exercise picture, ledger text, and message delivery stay as they are. There is no settings screen. The shipped default is `config/odin.json` (`geoRouting: false`). The CLI saves the operator's choice in `data/settings.json`, which is not committed.

The datasets are v2fly only. Loyalsoldier and sing-box builds are not used. `npm run fetch-geo` checks each file against the official `.sha256sum` asset and `geo/geo.lock.json`, then writes `data/geo/geoip.dat` and `data/geo/geosite.dat`. A checksum mismatch stops and does not keep the file. The `.dat` files are not committed. Attribution is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

```bash
npm run fetch-geo
npm run geo -- --geo on
npm run geo -- --geo off
npm run geo -- --geo status
```

`INFINITUM_GEO_ENABLED` (`on`/`off`, `1`/`0`, `true`/`false`) overrides the saved choice for that process. On a Worker it is the same binding name. It is not a secret.

When the switch is on, a FABRIC™ message, field note, or picture question that contains an IP or domain gets a country and category note on the private ledger. Delivery, holding, and approval do not change. Unknown text is left alone. If the datasets are missing, the note is skipped.

## Handoff

[handoff/](handoff/README.md) is a record of this backend for another model. It is not the running service. Import `brief`, `WORK`, `API`, and `RULES` from `handoff/odin_work.ts`, `handoff/odin_work.js`, or `handoff/odin_work.py`.

## Encryption at rest

The private Firmament ledger is sealed with inf512-v1 (512-bit key material: 512-bit master
key, AES-256-GCM records, HKDF-SHA-512) when `INF512_MASTER_KEY` is configured; without it,
behaviour is unchanged and one warning is logged. Scope and limits:
[SECURITY-ENCRYPTION.md](SECURITY-ENCRYPTION.md).

## Tests

```bash
npm test
```

## Cloudflare

- Project name: `odin`
- Config: `wrangler.toml`
- Worker entry: `src/worker.ts`
- Deploy, once a Cloudflare API token is available:

```bash
npx wrangler deploy
```

Secrets are set with `wrangler secret put`. None are required for the exercise. `EON_ACCESS_CLIENT_ID` and `EON_ACCESS_CLIENT_SECRET` connect the E(O)N™ MIL feed. Do not commit tokens.

The console in this repository talks to the same service. Publishing the console from the Grok preview uses the platform host; the Worker is the API host named above.

## Labyrinth client repositories

Explicit Cumulus ID-authenticated artifact save/load SDK and `/api/labyrinth` relay.
Existing product auth remains unchanged. [Integration and rollout contract](LABYRINTH.md).
