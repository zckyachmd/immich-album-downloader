# Durable transfer state

This extends the original-transfer contract. The active downloader now uses a private, profile/server/credential/destination-scoped `transfer-journal.sqlite`, rather than updating the transitional `downloads.db` rows. Old databases and media are untouched; unrecognized previous files remain conflicts, not auto-adopted proofs. The CLI supports explicit read-only status/history/verify and guarded legacy import, backup and restore.

## Earlier unreleased rewrite state

The current transfer scope is versioned and derived using PBKDF2-HMAC-SHA256 (600,000 iterations), with a stable domain marker plus the profile identity, normalized server URL and resolved destination. It is a scope identity, not encrypted credential storage.

Older **unreleased rewrite candidates** used a different, unversioned scope directory. A known prior rewrite journal matching the selected canonical destination, or an ambiguous unsafe association, causes state access to fail closed with exit 5 / `STATE_SCOPE_UPGRADE_REQUIRED`. The CLI does not recompute an old credential-derived alias, move or change the old SQLite journal, or adopt its media/proofs automatically. Never delete/rename the journal, change the state directory alone, or force an overwrite to bypass this guard. Preserve the original state/configuration and originals. Review or export the old proof/metadata using the exact pinned previous candidate, then plan an explicit migration separately. If starting a new transfer instead, use a genuinely separate new destination **and** state directory, preserving the old originals.

This is not a rejection of published 1.x history import: the explicit `state migrate` operation below remains history-only and does not trust or adopt original-file proof.

## Output-mode policy (journal schema 4)

The opt-in `download --file-mode 0640` or `0644` assigns a mode only to new completed originals. The job records the mode before any transfer. A v3 journal is migrated additively with default `0600`; existing proofs, membership and media are unchanged. Read-only access to v3 remains supported without upgrading it. New exact resumes inherit the recorded mode; changing mode requires a new download job. Keep a verified journal backup before migrating if needing to use an older CLI; older CLI builds cannot open a schema 4 journal.

All streaming siblings remain private (created at mode `0600`). For an opt-in completed original only, after the prepared receipt and exclusive publish, the exact owned private sibling is unlinked before mode broadening. The open regular-file descriptor retains the verified inode; mode is applied through this descriptor, fsynced, and checked against the final pathname and inode before proof settlement. Recovery performs these same checks on the exact prepared inode and bytes, whether crash occurred before link, after link, after sibling removal or after mode application. Failed mode application remains incomplete with no committed proof. No settled, verified-skip or foreign/conflicting file is chmodded. `verify` checks original bytes/integrity, not ongoing ACL or permission policy; administrators may intentionally change permissions after transfer. See the [NAS permissions limitations](../USAGE.md#optional-shared-media-permissions-posixnfs).

## Guarantees

- Complete remote enumeration precedes the real job and destination writes. One local destination coordination lock covers all selected albums, including programmatic album download. The permanent private `.immich-state/destination-lock.sqlite` is an empty SQLite coordination file, not the user's download ledger. SQLite's OS-backed write lock is released on process termination; no PID, age lease, file deletion or speculative stale-lock breaking. Another job to exactly the same canonical root returns a bounded busy error even when its profile or state root differs. Dry-run does not create output/state.
- The journal stores job selection counts, planned asset membership (album/asset/path/source identity), item state, per-attempt intent and local proof separately. A prior good proof is never erased by failed/force attempts. A history job may remain incomplete or cancelled even after its individual prepared original is recovered later.
- An intent is written before temporary-file creation, and the actual exclusive sibling identity is recorded after creation. After complete size/digest validation and temp fsync, the exact receipt is durably committed as prepared **before** exclusive hard-link publication. The proof, item and intent are settled in one SQLite transaction after publication and directory sync. Temp cleanup is a separate terminal marker. A post-prepare failure is non-retryable until reconciliation; valid published bytes remain intact.
- The next job under the same scope and destination lock reconciles prepared/settled intents before new work. If the finalized file's recorded inode and SHA-256+bytes agree, record one proof. If only the verified prepared sibling exists, publish it exclusively. A foreign, missing, modified or unqualified file never becomes an invented proof. A conflict blocks subsequent writes for that scope until the operator uses explicit conflict acknowledgment/reconciliation steps below. Opening/opened crash remnants are retained rather than guessed/deleted; not-started items become interrupted.
- Re-hash prior local-only proof before skipping. Filtered items are intentional size exclusions, not verified originals. A run is complete only if all planned items are committed, local-verified or intentionally filtered; a missing resume membership is explicit incomplete. `--resume-failed` now considers unresolved failed/interrupted items (not a whole-server snapshot or guarantee). SIGINT graceful interruption persists terminal job outcomes; hard termination recovers next invocation.

## Qualification boundaries

- Synthetic local Node 24/26 crash/lock tests and bounded official local v4.0.1 server evidence; not NAS, Windows, power-loss/hardware durability, or multi-host/network filesystem certification. SQLite state and coordination require reliable local filesystem locking. Do not use concurrent clients on an unqualified network-mounted destination. Root must be owned by runtime user, not group/world-writable, and private metadata cannot be symlinked.
- Different lexical destination aliases have conservative separate state scopes unless identical configuration; lock converges on canonical root. Credential rotations/other profiles do not inherit old proofs. No automatic old DB/media migration. Users should use the same selected scope to reconcile.
- Portable filesystem API does not defend against an adversarial same-UID process modifying paths exactly between identity check and link/unlink. Non-owned/unrecognized temp files are never glob-deleted. The lock is for cooperative invocations; it is not a security boundary for other apps.
- No byte-range resume, no historical media deletion, no remote checksum assumption; `local-only` means locally recorded original bytes matched, not that server content remained unchanged.
- Read-only status/history/verify, exact job-ID resume, explicit conflict acknowledgment, history-only legacy import and consistent backup/restore are described below; no unknown files are adopted or overwritten. The old unscoped legacy database flags remain disabled.


## Read-only commands

Use the same profile, credential and destination as the original download. The normal profile `status` still works without an API key. The following commands resolve the exact transfer scope but **never call the Immich server**:

```sh
npx --yes immich-album-downloader@2.0.0 --profile home status --transfers
npx --yes immich-album-downloader@2.0.0 --profile home history --limit 20 --offset 0
npx --yes immich-album-downloader@2.0.0 --profile home history <job-uuid> --limit 100
npx --yes immich-album-downloader@2.0.0 --profile home verify
npx --yes immich-album-downloader@2.0.0 --profile home verify --album <album-uuid> --json
```

- `status --transfers` distinguishes no journal, previous scoped legacy ledger detected but not migrated, current journal, historical proofs, unfinished jobs and unresolved intents. A stale running marker is only shown as interrupted-pending-recovery after acquiring the existing lock. It does not start recovery.
- `history` lists bounded pages (1–100 records), newest job first; exact job ID lists original item state and relative destination path. No raw response, credentials or remote digest is printed.
- `verify` re-hashes **all selected recorded local proofs**, optionally restricted to an album UUID. It reports verified-local, historically remote-verified, missing, changed, unsafe and unresolved counts (issue details capped at 100; aggregate counts are complete). Empty/no-proofs, missing/changed/unsafe/unresolved originals exit 5, with a structured result in machine JSON. An exit 0 certifies only the recorded local proof set, not completeness of a remote server or current remote bytes. It never rewrites proofs or republish/downloads files.
- Read operations use the existing destination coordination file without creation. Active job lock contention returns bounded busy; wait for current job to finish. If destination/coordination metadata is unavailable, fail closed instead of creating it. Clean SQLite journal is opened immutable only under lock because ordinary read-only WAL open may create sidecars; a pending WAL is read via a private stable temporary DB+WAL copy, never original checkpoint or recovery. A hard-killed reader may leave that private temp snapshot; no source files are deleted. Synthetic tests compare source DB/WAL/SHM, file inventory, content hashes and inode identities before/after.
- The known old scoped `downloads.db` is identified only by regular/private file presence, never treated as proof. No arbitrary CWD legacy data discovery or import. Use the explicit history-only migration command.


## Explicit state maintenance

All commands use the same scoped profile/credential/output resolution. No remote requests, no implicit migration, no media moves or changes, no key copied and no raw historical checksum trusted. Keep a private, operator-reviewed backup directory outside the application's config/state/cache directories.

```sh
# Preview first (no destination or state writes). Use a closed, private SQLite source.
npx --yes immich-album-downloader@2.0.0 --profile home state migrate --from /absolute/path/old-downloads.db
# Apply only the unchanged reviewed planHash from preview.
npx --yes immich-album-downloader@2.0.0 --profile home state migrate --from /absolute/path/old-downloads.db --apply --yes --plan-hash <planHash>
npx --yes immich-album-downloader@2.0.0 --profile home state imports
npx --yes immich-album-downloader@2.0.0 --profile home state imports <sourceHash> --limit 100
# Independently verified, consistent backup; never overwrite an existing path.
npx --yes immich-album-downloader@2.0.0 --profile home state backup --to /absolute/private-backups/journal.sqlite
# Restore preview checks source schema, exact scope and current state.
npx --yes immich-album-downloader@2.0.0 --profile home state restore --from /absolute/private-backups/journal.sqlite
npx --yes immich-album-downloader@2.0.0 --profile home state restore --from /absolute/private-backups/journal.sqlite --apply --yes --plan-hash <planHash> --pre-backup /absolute/private-backups/before-restore.sqlite
```

- The legacy source must be a canonical absolute, owner-private regular SQLite file, no symlinks/hardlinks, at most 512 MiB, and no WAL/SHM/journal sidecars. Close the old app and use a clean checkpointed backup; this tool never repairs external SQLite state. Recognized old asset-only/composite PK layouts, valid album/asset UUIDs, up to 250,000 records. Import stores original reported status and a valid UTC timestamp (otherwise unknown), not its raw checksum, path, error, credentials or canonical file proof. Exact-source replay is idempotent. Existing historical media stays as-is; explicit reconciliation with actual originals remains a separate step.
- Schema v2 adds legacy import history (separate from canonical job/intent/proof tables). Local verification never credits imported history as verified, even if the old row reported downloaded. Imported rows are visible in transfer status and paginated state imports.
- Backup uses native SQLite backup against the existing-lock protected snapshot, including a pending crash WAL when present, then validates scope/schema/integrity and publishes a new private file with exclusive link. No raw DB/WAL independent copy of an active ledger is presented as backup. Output path must have an existing safe parent outside application config/state/cache.
- Restore only accepts exact profile/server/credential/destination scope. Existing destination must be available. Preview token binds source and current journal hashes; changed state requires another preview. Replacing an existing clean journal always needs a separate verified no-overwrite pre-backup; if pre-backup fails, original remains. Pending target SQLite sidecars are refusal conditions, never deleted. After validated source staging and final identity check, atomic rename replaces only the selected journal; missing journal uses exclusive link. Existing originals are never moved or deleted. All restored local proof is historical until `verify` re-checks actual bytes.
- The CLI also supports explicit scoped state reset and exact resume. Cache/all reset, broad purge and automatic media adoption remain disabled. Actual power-loss, NAS/network filesystem and Windows behavior still require platform qualification.


## Exact resume and safe reset

```sh
# A partial download JSON reports jobId; history can also find the ID.
npx --yes immich-album-downloader@2.0.0 --profile home resume <job-id>
# Reset preview is read-only, apply requires independent backup and exact plan hash.
npx --yes immich-album-downloader@2.0.0 --profile home state reset
npx --yes immich-album-downloader@2.0.0 --profile home state reset --apply --yes --plan-hash <planHash> --backup-to /absolute/private-backups/before-reset.sqlite
# Inspect and acknowledge a conflict without deleting or adopting any file.
npx --yes immich-album-downloader@2.0.0 --profile home state conflicts
npx --yes immich-album-downloader@2.0.0 --profile home state acknowledge-conflict <intent-id>
npx --yes immich-album-downloader@2.0.0 --profile home state acknowledge-conflict <intent-id> --apply --yes --plan-hash <planHash>
```

- Journal schema v3 records original selection policy and limit bytes, per-item known size, source identity/path and parent job ID. Exact resume re-enumerates the current accessible album memberships before writing, then compares original unresolved items under one destination lock. Newly added members are ignored, removed members/changed identity/path/previously known size fail closed; original size limit remains in effect. Existing qualified local proof is re-hashed and skipped, never overwritten. A completed job with no unresolved items returns a no-op without network. Original run stays immutable in history; child job references it. Pre-v3 jobs or jobs that recorded missing count without IDs lack exact policy/provenance and cannot be resumed by ID; use a new explicit selection. Opaque remote metadata remains insufficient to prove unchanged remote bytes.
- Scoped state reset changes only the selected clean transfer journal. It previews job/proof/intent/import counts, requires exact unchanged plan, explicit yes and new independent verified backup. Atomic move to a freshly created private archive directory retains original journal too. It does not remove profiles, credentials, media, historical backups or lock metadata. Pending sidecars refuse reset rather than deleting state. After reset previously downloaded originals are unverified and blocked from overwrite until the exact scoped ledger is restored/re-verified or user chooses a new destination. Cache/all reset remains disabled.
- Conflicts are never automatically adopted. Acknowledgment via exact token and explicit yes only removes a global journal write block; original changed/conflicting files are preserved and the affected item remains unresolved. Verify stays unsuccessful until the latest relevant item is genuinely resolved. User may independently move a conflicting original outside the destination and then resume; no CLI file removal/override option is provided. Acknowledged conflict remains in history; a later valid fresh transfer can resolve the item. Unknown original content and unmatched old temporary files remain untouched.
