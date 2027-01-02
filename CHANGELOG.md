# Changelog

This file records user-visible changes from the current rewrite onward. Maintainers should update this file for each user-visible change and assign a release date only after verified publication.

## 2.2.0

### Added

- Interactive terminal interface (`iad tui` and the full executable), including English/Indonesian, accessible album selection/search, named profiles, masked session-only credentials, folder browsing, private CA settings, and terminal resize support.
- Read-only download previews classify new originals, locally verified files, conflicts, known bytes and the selected destination. Confirmed transfers recheck album membership, stream progress and support exact journal-job resume, history and local verification.
- Genuine terminal captures and a bounded official Immich v4.0.1 lab workflow: five synthetic originals matched source SHA-256, repeat skipped all five, and a controlled interruption resumed three originals with an exact cancelled-parent/completed-child journal lineage.

### Changed

- Invoking the executable with no arguments opens the TUI when stdin/stdout are terminals and CI is not active. Scripted invocations retain explicit commands, `--help`, and JSON/non-interactive operation; the TUI itself requires a terminal.
- Package distribution explicitly includes the compiled TUI worker and the documented CLI. Development design drafts, test fixtures, and preview media remain repository-only.

### Safety and compatibility

- Credential/profile and destination identity checks prevent silent cross-origin or changed-selection transfers; previews do not create a transfer ledger or write media. Exact resume preserves the job scope and output mode, and does not overwrite unknown or changed files.
- Safe cancellation waits for transfer cleanup and restores terminal state. An interruption resumes the exact recorded job, restarting incomplete original transfers rather than claiming byte-range resume.
- Node 24+ and the existing exact-tag Immich API contract boundary remain unchanged. Existing CLI commands and the v4 journal format are retained. The bounded v4.0.1 lab is not blanket compatibility, NAS ACL, Windows ACL, or network-filesystem certification.

## 2.1.0 — 2027-01-01

- Add explicit POSIX `download --file-mode 0600|0640|0644` for new completed media, preserving private defaults, existing originals, and exact-resume mode policy. The journal migrates v3 additively to v4. Local filesystem mode verification is distinct from NAS ACL qualification. Keep a verified journal backup before migrating if using an older CLI is important; earlier builds do not accept schema 4.

## 2.0.1 — 2027-01-01

### Added

- Native npm executable alias `iad` alongside the existing `immich-album-downloader` command; both use the same CLI entrypoint.

### Documentation

- Distinguish a persistent global npm installation from temporary npx execution, with short and full command examples.
- Updated the English walkthrough to show actual v2.0.1 package installation, native `iad`, npx execution and synthetic CLI workflows.

## 2.0.0 — 2027-01-01

This is the breaking Node.js rewrite after `v1.0.14`. Published on npm on January 1, 2027 (06:59 UTC).

### Added

- Named server profiles, interactive setup, protected credential input, explicit login validation, logout and connection diagnostics.
- Exact-tag fixture contracts for Immich 1.143.0 (late-v1 legacy), 2.0.0, 3.0.0, 3.2.0, 3.4.1, 4.0.0 and 4.0.1; unsupported or unreviewed contracts fail closed.
- Bounded album enumeration, explicit selection, dry-run planning and structured JSON outcomes for automation.
- Original media streaming with exclusive no-overwrite publication, local SHA-256 proof and deterministic collision-safe paths.
- Scope-bound SQLite journal, cross-process destination coordination, crash reconciliation, transfer history and read-only local verification.
- Exact job-ID resume, guarded conflict acknowledgment, explicit history-only legacy import, verified backup/restore and backup-protected state reset.
- Node 24/26 synthetic integration and source characterization tests; bounded official v4.0.1 local-server workflow evidence; a separate real-server validation completed 84 originals (616,099,645 bytes), including cancellation, exact resume, timeout recovery and repeat/local verification.
- Updated setup, security, integrity and troubleshooting guides, with a silent synthetic CLI walkthrough, exact-version API-key permission table and complete English command reference.

### Changed

- Node.js 24+ and npm replace Bun as the runtime, build and test workflow.
- Commands use explicit profile and credential scope; no implicit current-directory .env, unscoped legacy database maintenance or raw command-line API keys.
- Local downloads and journal are scoped by profile, server, credential and destination. Prior media and legacy history are not implicitly adopted, rewritten or deleted.
- New transfer scopes use a versioned PBKDF2-HMAC-SHA256 derivation (600,000 iterations). Matching journals from older, unpublished rewrite candidates are refused rather than automatically migrated or aliased; the explicit history-only import for published v1 remains available.
- TLS verification is mandatory for HTTPS; custom trust uses Node's CA bundle rather than disabling certificate checks.
- Partial transfers are explicit nonzero outcomes. Repeat downloads re-hash qualified local originals before skipping.
- Distribution is separated from development: the version-pinned npx entrypoint targets 2.0.0, Docker delivery is a separate image workflow, and the walkthrough MP4 belongs to the repository rather than the npm tarball.

### Fixed

- Increased the default original-transfer attempt deadline from 30 to 180 seconds for large progressing streams, while keeping explicit 5–600-second overrides, 30-second metadata cap, 10-second header cap and 15-second body-idle cap. The new default passed 178 tests each on Node 24/26; real-server recovery had already succeeded with the explicit 180-second setting, not a rerun under the new default.

- Valid empty album display labels no longer block the selected album; the stable album UUID remains authoritative.
- Unbounded/nonprogressing pagination, incomplete enumeration, unknown payloads and unsupported versions are rejected instead of producing false success. Regression coverage for historical issue #15 verifies the complete 976-original dry-run, preserved unverified conflicts (exit 5), and 12 qualified skips followed by five new downloads, so worker concurrency does not silently truncate the selected album.
- Duplicate/colliding names do not overwrite originals; interrupted or failed publication does not invent completed file proof.
- Diagnostic logging sanitizes terminal control sequences with a bounded forward-only pass, preserving redaction and safe output without regex denial-of-service.

## Historical baseline — v1.0.14

The existing Git tag `v1.0.14` points to commit `13c1582`. It predates this rewrite. This changelog starts with the changes above; it does not reconstruct earlier historical releases or assert when any package was published. See the repository's historical tags and commits for earlier implementation details.
