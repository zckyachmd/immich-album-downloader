# Immich Album Downloader

Read-only, resumable album-original downloader for Immich. Built for Node.js, with named server profiles, explicit credentials, safe local writes and a durable SQLite transfer journal.

> **Private, unreleased next-generation candidate.** The local package metadata is 1.0.14; this implementation is not a published 1.0.14 release. Public npm/npx distribution and release certification remain gated. Do not install a registry version expecting these commands.

## What it does

- Select accessible albums by ID, name/filter, or all; preview the complete plan before downloading.
- Stream originals, preserving album and asset identity in collision-safe filenames. Existing originals are never overwritten, even with `--force`.
- Resume an exact interrupted job, skip locally verified originals, and inspect history or verify stored bytes without network requests.
- Manage named profiles and local credentials independently from media and transfer state.
- Import recognized old SQLite history explicitly; backup/restore/reset scoped journals with a reviewed plan and independent backup. Imported history is not file proof.

## Preview

[Watch the CLI walkthrough (MP4, 42 seconds)](docs/media/Immich-Album-Downloader-CLI-Preview.mp4) — actual synthetic fixture execution: setup, album selection, dry-run, failed transfer, exact resume and local verification. No personal media or credentials.

## Quick start (local source)

Requires Node.js **24+** and npm (Node 24 and 26 are tested). No Bun runtime or dependency.

```sh
npm ci --ignore-scripts
npm run build
node dist/main.js --help
```

For an interactive terminal, run `node dist/main.js setup` to create a profile and validate a masked API key. The no-argument CLI also offers setup when no profile exists; non-interactive use prints help instead of prompting.

For automation, use an absolute private credential file or piped secret:

```sh
node dist/main.js profile add home --base-url https://photos.example.test --output /absolute/path/to/downloads
node dist/main.js --profile home login --api-key-file /absolute/private/key --save
node dist/main.js --profile home doctor --check-connection
node dist/main.js --profile home albums --json
node dist/main.js --profile home download --all --dry-run --non-interactive
node dist/main.js --profile home download --all --non-interactive
node dist/main.js --profile home history
node dist/main.js --profile home verify
```

Use a verified certificate, a least-privilege API key and an owner-private local destination. Review the dry-run output before the real command; use `--album <uuid>` to restrict selection. See [Usage guide](USAGE.md) for all commands, configuration, exit codes and troubleshooting.

## Compatibility and evidence

| Immich version | Exact-tag fixtures | Official isolated local server |
|---|---|---|
| 1.143.0 (late v1; legacy only) | Passed | Not tested |
| 2.0.0 | Passed | Not tested |
| 3.0.0, 3.2.0, 3.4.1 | Passed | Not tested |
| 4.0.0 | Passed | Not tested |
| 4.0.1 | Passed | Passed bounded synthetic workflow on Node 24/26 |

On the official local v4.0.1 lab, each Node runtime discovered owned/shared/empty albums, planned 5 originals without writes, downloaded 2 selected and then 3 remaining, matched all 5 synthetic source hashes, repeated with 5 local-verified skips, and verified all 5 locally. Inaccessible selection and invalid credential failed without successful transfers. This is limited real-server evidence, not certification of every route, deployment, version, NAS or filesystem. Unknown, prerelease and unreviewed intervening tags fail closed; there is no blanket v1–v4 compatibility promise.

A separate real-server v4.0.1 run completed **84 originals (616,099,645 bytes)** after deliberate cancellation and exact job resume. One large original exceeded the then-default 30-second per-attempt timeout; an exact resume with an explicit 180-second timeout completed it. Repeating the selection skipped all 84 after local verification; a read-only verify checked 84 with no missing, changed or conflicting files. The original-transfer default has since been raised to a finite 180 seconds while retaining shorter response-header, body-idle and metadata limits. The complete real-server run was not repeated after this default-only change; the explicit 180-second recovery was observed in the prior run. These are anonymized aggregate results, not a remote checksum claim, broad server/NAS certification or filesystem qualification.

Latest timeout-change test evidence at source commit `de2df37`: **55 compiled suite cases + 123 source characterization cases (178 total)** passed on each Node 24/26, including default/override parity and a progressing original stream; typecheck passed on both. A separate synthetic CLI walkthrough exercises profile/login, album list, dry-run, partial transfer, exact resume, repeat and local verify. [Contract details](docs/IMMICH-CONTRACTS.md).

## Development and packaging

```sh
npm run typecheck
npm test
npm pack --dry-run
```

Both suites use the Node test runner; `npm run test:node` covers compiled CLI/transfer and `npm run test:legacy` covers source characterization. Tests use isolated synthetic credentials/configuration; no external Immich login required.

The package declares the `immich-album-downloader` executable. It remains `private: true`, and prepublish is deliberately blocked. Public `npx immich-album-downloader` is **not available for this candidate**; use the locally built command above. A Dockerfile is supplied for local builds only:

```sh
docker build -t immich-album-downloader:dev .
docker run --rm immich-album-downloader:dev --help
```

Mount owner-private state and media directories when running transfers. The candidate has not published an image.

## Documentation

- [Usage guide](USAGE.md) — onboarding, configuration, selection, resume and errors.
- [Immich contracts](docs/IMMICH-CONTRACTS.md) — exact-tag API behavior and boundaries.
- [Transfer integrity](docs/transfer-integrity.md) — no-clobber publication and local proof.
- [Durable transfer state](docs/durable-transfer-state.md) — history, conflicts, migration, backup/restore/reset.
- [Changelog](CHANGELOG.md) — verified changes since the rewrite.
- [Synthetic CLI walkthrough](docs/CLI-WALKTHROUGH.md) — observed preview scenes and limits.
- [Security](SECURITY.md) · [License](LICENSE.md)

This is an unofficial, read-only Immich client. It is not a full server backup, two-way sync, NAS filesystem certification, or a server-side snapshot. No server media, album, user or sharing permissions are modified.
