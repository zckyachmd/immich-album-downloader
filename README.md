# Immich Album Downloader

**Fast, safe, and resumable Immich album backups.**

Read-only album-original downloads with named server profiles, explicit credentials, no-overwrite local writes, and a durable SQLite transfer journal.

> **Version 2.0.1** introduces the native `iad` command. See [the npm package](https://www.npmjs.com/package/immich-album-downloader) for available versions. Version 2.0.0 exposes only `immich-album-downloader`; the 2.x CLI is a breaking rewrite of 1.x.

## Quick Start

Prerequisite: **Node.js 24 or newer**, with npm/npx. Choose either way to run the same CLI:

**Install once for a persistent command**:

```sh
npm install -g immich-album-downloader@2.0.1
iad --version
```

The full command `immich-album-downloader` remains available. Update the global package with `npm install -g immich-album-downloader`; remove it with `npm uninstall -g immich-album-downloader`. Uninstalling does not delete profiles or originals. If the command is not found, ensure your npm global executable directory is on `PATH` and reopen the shell.

**Run without installing globally:**

```sh
npx --yes immich-album-downloader@2.0.1 --help
npx --yes --package immich-album-downloader@2.0.1 iad setup
```

`npx` uses an execution cache and does not leave a persistent `iad` command in your shell. Pin the package version for reproducibility.

### 1. Create an Immich API key

In your Immich web app, open your user menu → **Account Settings → API Keys**, create a dedicated key and select only the permissions needed by this downloader.

| Reviewed Immich version | Required API-key permissions |
|---|---|
| 1.143.0 or 2.0.0 | `album.read`, `asset.download` |
| 3.0.0, 3.2.0, 3.4.1, 4.0.0 or 4.0.1 | `album.read`, `asset.read`, `asset.download` |

The additional `asset.read` is needed by the paginated album-metadata search in these reviewed v3/v4 tags. Server version discovery is public; it needs no key permission. No administrator, write, delete, sharing or `all` permissions are required. The key can only access albums/assets permitted to its owning account. Keep the key private and paste it only into the masked setup prompt.

See [Immich's API-key creation guide](https://api.immich.app/getting-started) and the [exact-tag permission evidence](docs/IMMICH-CONTRACTS.md#api-key-permissions).

### 2. Set up a connection

Run the interactive setup wizard:

```sh
iad setup
```

Enter a profile name (for example `home`), your Immich server URL, a masked API key and a private local download directory. The CLI validates the server and read access before optionally saving the key. It automatically negotiates an exact supported Immich API contract; no manual version selection is needed.

### 3. Discover and download

Discover an album and preview the selection before downloading:

```sh
iad --profile home doctor --check-connection
iad --profile home albums
iad --profile home download --all --dry-run
iad --profile home download --all
iad --profile home verify
```

For a single album, use its exact returned UUID: `download --album ALBUM_UUID`. Use `--json --non-interactive` for automation. If using npx, replace `iad` with `npx --yes immich-album-downloader@2.0.1` in each example.

See every command and option: `iad --help`, `... download --help`, or [Command reference](docs/COMMANDS.md). The [Usage guide](USAGE.md) covers explicit credential input, private certificates, resume, conflict recovery and maintenance.

> **Upgrading from the unreleased rewrite preview?** If you receive `STATE_SCOPE_UPGRADE_REQUIRED`, previous transfer history is preserved. See [the migration boundary](docs/durable-transfer-state.md#earlier-unreleased-rewrite-state) before proceeding; never delete the old journal or overwrite media. Published 1.x database history remains eligible for explicit history-only import.

## What it does

- Select accessible albums by ID, name/filter, or all; preview the complete plan before downloading.
- Stream originals, preserving album and asset identity in collision-safe filenames. Existing originals are never overwritten, even with `--force`.
- Resume an exact interrupted job, skip locally verified originals, and inspect history or verify stored bytes without network requests.
- Manage named profiles and local credentials independently from media and transfer state.
- Import recognized old SQLite history explicitly; backup/restore/reset scoped journals with a reviewed plan and independent backup. Imported history is not file proof.

## Preview

https://github.com/user-attachments/assets/55910397-5b7b-4d38-8d52-02f0e8afdc43

[Open the MP4 file separately](docs/media/Immich-Album-Downloader-CLI-Preview.mp4) · [Walkthrough sequence and observed results](docs/CLI-WALKTHROUGH.md)

The 2-minute 37-second silent English walkthrough shows selected output from the actual packed v2.0.1 CLI, executed against an isolated synthetic fixture. It demonstrates temporary npx execution, installing the native `iad` alias, the compatible long command, verified interactive setup, album selection, dry-run, exact resume, repeat, local verification and safe state maintenance. The preview was captured before npm publication using the local package archive; no real hostnames, keys, private paths or media are shown. Docker is a usage reference, not an execution captured in the preview.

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

Version 2.0.1 source QA at commit `878b4092`: **186 tests passed on each Node 24/26** (61 compiled integration cases and 125 source characterization cases), including timeout default/override parity, progressing original streams, and the concurrency regression for historical issue #15. A synthetic 976-original dry-run enumerated the full selection; existing unverified files remained preserved conflicts (exit 5, no original-media overwrite), while 12 previously verified originals were skipped and all five trailing new originals downloaded. The additional security tests cover versioned credential-scope derivation, earlier-preview journal refusal, and forward-only log sanitization. Typecheck passed on both runtimes. Both executable names passed actual temporary global npm installation and npx archive checks on both runtimes. A separate synthetic CLI walkthrough exercises profile/login, album list, dry-run, partial transfer, exact resume, repeat and local verify. [Contract details](docs/IMMICH-CONTRACTS.md).

## Docker

The container runs as an unprivileged Node user and stores profile/config/journal and media in separate mounted locations. The multi-architecture image is published to GHCR after the container workflow passes. Pin an available release tag for reproducible runs; the examples target `ghcr.io/zckyachmd/immich-album-downloader:v2.0.1`. The workflow also provides main and commit-SHA images. For a local build, use the Development section.

```sh
docker run --rm -it \
  -v immich-state:/state -v immich-media:/downloads \
  ghcr.io/zckyachmd/immich-album-downloader:v2.0.1 setup

docker run --rm \
  -v immich-state:/state -v immich-media:/downloads \
  ghcr.io/zckyachmd/immich-album-downloader:v2.0.1 \
  --profile home download --all --dry-run --non-interactive
```

Reuse both named volumes so configuration and durable proofs survive container replacement. Keep them private; use a protected key input instead of embedding an API key in arguments or image layers. Inspect the dry-run before the real transfer. No assumption of a `latest` tag.

## Development

To contribute or use a source candidate that has not been published:

```sh
git clone https://github.com/zckyachmd/immich-album-downloader.git
cd immich-album-downloader
npm ci --ignore-scripts
npm run build
node dist/main.js --help
```

For local package QA, build then create a local tarball (no registry publication):

```sh
npm pack --ignore-scripts
# Use the exact tarball filename printed by npm.
npx --yes --package ./immich-album-downloader-2.0.1.tgz iad --help
```

Run quality checks:

```sh
npm run typecheck
npm test
npm pack --dry-run
```

Both suites use the Node test runner; `npm run test:node` covers compiled CLI and transfer integration, `npm run test:legacy` covers source characterization. Tests use isolated synthetic credentials/configuration; no external Immich login required.

Local Docker build:

```sh
docker build -t immich-album-downloader:dev .
docker run --rm immich-album-downloader:dev --help
```

An npm package and container image are separate delivery paths. Neither media nor the walkthrough MP4 belongs in the npm tarball. Publication is restricted to the approved, verified release workflow.

## Documentation

- [Usage guide](USAGE.md) — onboarding, configuration, selection, resume and errors.
- [Command reference](docs/COMMANDS.md) — complete commands, options and examples.
- [Immich contracts](docs/IMMICH-CONTRACTS.md) — exact-tag API behavior and boundaries.
- [Transfer integrity](docs/transfer-integrity.md) — no-clobber publication and local proof.
- [Durable transfer state](docs/durable-transfer-state.md) — history, conflicts, migration, backup/restore/reset.
- [Changelog](CHANGELOG.md) — verified changes since the rewrite.
- [Synthetic CLI walkthrough](docs/CLI-WALKTHROUGH.md) — observed preview scenes and limits.
- [Security](SECURITY.md) · [License](LICENSE.md)

This is an unofficial, read-only Immich client. It is not a full server backup, two-way sync, NAS filesystem certification, or a server-side snapshot. No server media, album, user or sharing permissions are modified.
