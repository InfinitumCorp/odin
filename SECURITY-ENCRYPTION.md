# Security: inf512-v1 encryption at rest in ODIN°™

**There is no "AES-512".** inf512-v1 means *512-bit key material*: a 512-bit master key,
AES-256-GCM records (256-bit subkeys via HKDF-SHA-512), and SHA-512 based HMAC/HKDF.
The reference implementation is vendored unmodified in `third_party/inf512-v1/`
(upstream commit and rules: `third_party/UPSTREAM.md`).

## What is covered

| Data | Where | Protection |
|---|---|---|
| Private Firmament ledger entries (observations, traffic summaries, approvals, audit) | `src/lib/odin/atrest.ts` over `src/lib/odin/firmament/store.ts` | AES-256-GCM envelope per entry, sealed before the store sees it |

Every ledger entry is sealed with:

- a **fresh 32-byte salt per entry** (each entry gets its own HKDF-SHA-512 subkey),
- a fresh random 96-bit GCM nonce,
- AAD = 8-byte INF5 header ‖ info,
- info string `inf512-v1|odin|ledger|<seq>` — the entry's chain position is bound into
  the subkey derivation, so envelopes cannot be reordered across entries undetected.

The backing `MemoryStore` only ever holds opaque carrier rows
(`{ __inf5: 1, seq, b64 }`); plaintext never touches it once the master key is set.

## Master key

- `INF512_MASTER_KEY` environment variable / Worker secret: exactly **64 bytes**, hex
  (128 characters) or base64. Generate with `randomMaster()` from the vendored library;
  one key per deployment. **Never commit a key.**
  ```bash
  node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
  npx wrangler secret put INF512_MASTER_KEY
  ```
- Set but malformed → startup of a request fails loudly (no silent downgrade).
- Unset → behaviour is unchanged: the ledger stays plaintext and one warning is logged
  (`INF512_MASTER_KEY is not set; the ODIN° ledger is stored as plaintext.`). ODIN° does
  not refuse to start without secrets — this matches its current no-required-secrets posture.

## Migration

Entries written before this feature are plain objects in the process-local store. The
encrypted wrapper detects them on read, returns them as-is, and rewrites each one sealed
in place where the backing store supports replacement. Read-side correctness never depends
on the rewrite; plaintext truth remains verifiable either way. There is no persisted
database to migrate: the ledger is process-local by design.

## Rotation

Re-seal on rotation is not automated: with a new master key, existing envelopes fail to
open. Because the live ledger is process-local and rebuilt at boot, rotation in practice
means restarting the isolate with the new `INF512_MASTER_KEY`. For any future durable
store, add a re-seal pass keyed off a stored key version before rotating.

## What is deliberately **not** covered

- **Transport**: HTTPS/TLS termination, Cloudflare Access tokens for the E(O)N™ feed, the
  Labyrinth relay's bearer handling. Transport is out of scope here.
- **Searchable fields**: ledger `seq`, type, product, actor, subject stay outside the
  envelope in the clear inside the decrypted Entry; only whole entries are sealed today.
- **Third-party internals**: Labyrinth artifact storage upstream, E(O)N™'s own feed data
  at rest, v2fly geo datasets (public data), Worker isolate memory and caches.
- **Keys in a compromised process**, metadata (entry sizes, timing), and the console UI.
- **XTS/local-file encryption**: not used — ODIN° persists no local files or local DBs in
  Node here; the browser/Worker rule (GCM only, XTS never faked) is respected. The vendored
  library still carries the XTS+HMAC path and its vectors for other Infinitum products.
- **Passwords/Argon2id**: not used by ODIN° (no password login; Cumulus ID handles identity).

## Verification

```bash
npm test          # includes src/lib/odin/atrest.test.ts
```

The test module covers: known-answer vectors from the frozen shared vectors file (GCM
envelopes byte-for-byte), Node↔WebCrypto parity, tamper (one flipped bit → open fails),
wrong master key, wrong info string (seq binding), migration of pre-existing plaintext,
the missing-key fallback, and a full service round trip through `createOdin`.

Not FIPS validated. Envelope bytes are frozen; see `third_party/inf512-v1/SECURITY-ENCRYPTION.md`
for the format spec and honest limits (rollback/reorder across envelopes, nonce bounds).
