# Durable transfer state (P4a/P4b candidate)

This extends the original-transfer contract. The active downloader now uses a private, profile/server/credential/destination-scoped `transfer-journal.sqlite`, rather than updating the transitional `downloads.db` rows. Old databases and media are untouched; unrecognized previous files remain conflicts, not auto-adopted proofs. Explicit opt-in legacy import/backup/restore and read-only history/verify commands require P4c/P4d.

## Guarantees in the candidate

- Complete remote enumeration precedes the real job and destination writes. One local destination coordination lock covers all selected albums, including programmatic album download. The permanent private `.immich-state/destination-lock.sqlite` is an empty SQLite coordination file, not the user's download ledger. SQLite's OS-backed write lock is released on process termination; no PID, age lease, file deletion or speculative stale-lock breaking. Another job to exactly the same canonical root returns a bounded busy error even when its profile or state root differs. Dry-run does not create output/state.
- The journal stores job selection counts, planned asset membership (album/asset/path/source identity), item state, per-attempt intent and local proof separately. A prior good proof is never erased by failed/force attempts. A history job may remain incomplete or cancelled even after its individual prepared original is recovered later.
- An intent is written before temporary-file creation, and the actual exclusive sibling identity is recorded after creation. After complete size/digest validation and temp fsync, the exact receipt is durably committed as prepared **before** exclusive hard-link publication. The proof, item and intent are settled in one SQLite transaction after publication and directory sync. Temp cleanup is a separate terminal marker. A post-prepare failure is non-retryable until reconciliation; valid published bytes remain intact.
- The next job under the same scope and destination lock reconciles prepared/settled intents before new work. If the finalized file's recorded inode and SHA-256+bytes agree, record one proof. If only the verified prepared sibling exists, publish it exclusively. A foreign, missing, modified or unqualified file never becomes an invented proof. A conflict blocks subsequent writes for that scope until explicit reconciliation tooling is added. Opening/opened crash remnants are retained rather than guessed/deleted; not-started items become interrupted.
- Re-hash prior local-only proof before skipping. Filtered items are intentional size exclusions, not verified originals. A run is complete only if all planned items are committed, local-verified or intentionally filtered; a missing resume membership is explicit incomplete. `--resume-failed` now considers unresolved failed/interrupted items (not a whole-server snapshot or guarantee). SIGINT graceful interruption persists terminal job outcomes; hard termination recovers next invocation.

## Qualification boundaries

- Synthetic local Node 24/26 crash/lock tests, not real server, NAS, Windows, power-loss/hardware durability, multi-host/network filesystem certification. SQLite state and coordination require reliable local filesystem locking. Do not use concurrent clients on an unqualified network-mounted destination. Root must be owned by runtime user, not group/world-writable, and private metadata cannot be symlinked.
- Different lexical destination aliases have conservative separate state scopes unless identical configuration; lock converges on canonical root. Credential rotations/other profiles do not inherit old proofs. No automatic old DB/media migration. Users should use the same selected scope to reconcile.
- Portable filesystem API does not defend against an adversarial same-UID process modifying paths exactly between identity check and link/unlink. Non-owned/unrecognized temp files are never glob-deleted. The lock is for cooperative invocations; it is not a security boundary for other apps.
- No byte-range resume, no historical media deletion, no remote checksum assumption; `local-only` means locally recorded original bytes matched, not that server content remained unchanged.
- P4c provides read-only status/history/verify visibility as described below. Explicit conflict resolution and exact job-ID resume remain follow-up work. P4d must implement explicit legacy migration and consistent backup/restore, leaving existing media/source unchanged. Legacy state maintenance remains disabled in production CLI.


## P4c read-only commands

Use the same profile, credential and destination as the original download. The normal profile `status` still works without an API key. The following commands resolve the exact transfer scope but **never call the Immich server**:

```sh
immich-album-downloader --profile home status --transfers
immich-album-downloader --profile home history --limit 20 --offset 0
immich-album-downloader --profile home history <job-uuid> --limit 100
immich-album-downloader --profile home verify
immich-album-downloader --profile home verify --album <album-uuid> --json
```

- `status --transfers` distinguishes no journal, previous scoped legacy ledger detected but not migrated, current journal, historical proofs, unfinished jobs and unresolved intents. A stale running marker is only shown as interrupted-pending-recovery after acquiring the existing lock. It does not start recovery.
- `history` lists bounded pages (1–100 records), newest job first; exact job ID lists original item state and relative destination path. No raw response, credentials or remote digest is printed.
- `verify` re-hashes **all selected recorded local proofs**, optionally restricted to an album UUID. It reports verified-local, historically remote-verified, missing, changed, unsafe and unresolved counts (issue details capped at 100; aggregate counts are complete). Empty/no-proofs, missing/changed/unsafe/unresolved originals exit 5, with a structured result in machine JSON. An exit 0 certifies only the recorded local proof set, not completeness of a remote server or current remote bytes. It never rewrites proofs or republish/downloads files.
- Read operations use the existing destination coordination file without creation. Active job lock contention returns bounded busy; wait for current job to finish. If destination/coordination metadata is unavailable, fail closed instead of creating it. Clean SQLite journal is opened immutable only under lock because ordinary read-only WAL open may create sidecars; a pending WAL is read via a private stable temporary DB+WAL copy, never original checkpoint or recovery. A hard-killed reader may leave that private temp snapshot; no source files are deleted. Synthetic tests compare source DB/WAL/SHM, file inventory, content hashes and inode identities before/after.
- The known old scoped `downloads.db` is identified only by regular/private file presence, never treated as proof. No arbitrary CWD legacy data discovery or import. P4d handles explicit verified migration.
