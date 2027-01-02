# Immich Album Downloader

**Fast, safe, and resumable Immich album backups.**

Read-only album-original downloads with named server profiles, explicit credentials, no-overwrite local writes, and a durable SQLite transfer journal.

> **Version 2.2.0** adds an interactive terminal interface for album backups. Version 2.1.0 introduced explicit POSIX output modes for newly completed originals; the native `iad` command dates to 2.0.1. See [the npm package](https://www.npmjs.com/package/immich-album-downloader) for available versions. Version 2.0.0 exposes only `immich-album-downloader`; the 2.x CLI is a breaking rewrite of 1.x.

## Interactive terminal interface

The interactive terminal interface is available in the 2.2.0 package for setup, album selection, preview, downloads, resume, history and local verification.

![Immich Album Downloader TUI: two selected albums and their details in a real terminal](docs/media/tui/albums.png)

Captured from the development build running in an actual terminal against the official, disposable Immich **v4.0.1** lab. The albums, media and destination shown are synthetic.

[Preview before transfer](docs/media/tui/preview.png) · [Download result](docs/media/tui/complete.png) · [Local verification](docs/media/tui/verified.png) · [Repeat (verified skips)](docs/media/tui/repeat.png) · [Safe stop](docs/media/tui/paused-real.png) · [Resume result](docs/media/tui/resumed-real.png)

```sh
npm install -g immich-album-downloader@2.2.0
iad tui

# Or run without global installation:
npx --yes immich-album-downloader@2.2.0 tui
```

With a terminal attached outside CI, running `iad` also opens the interface. Select a profile with `iad --profile home tui`, or use `--no-color` for plain output. For a source checkout, run `npm ci && npm run build`, then `node dist/main.js tui`.

Choose English or Indonesian on first launch. The setup form accepts a server URL, masked API key, destination and profile name. The default keeps the key only for the current session. If you choose to save it, it is stored in a private, unencrypted local file. Press Ctrl+F on the destination field to browse folders and Ctrl+E to configure a private CA certificate.

In the album dashboard, use arrow keys to move, Space to select, `/` to search and Enter to review a preview. Ctrl+A selects the filtered results and A selects all accessible albums after confirmation. Press `?` for the remaining shortcuts. The preview checks existing local files and recorded proofs before transfer. Ctrl+C during transfer requests a safe stop, after which the job can be resumed from the result screen or history.

The interface requires an interactive stdin and stdout. Existing CLI commands and machine-readable output remain available for scripts. Journal migration and maintenance remain available through the CLI.

**Observed real-server workflow:** setup with a session-only API key, search and select two albums, preview five originals (59.4 KiB), download all five, match every generated source SHA-256, verify locally, and repeat with five unchanged-file skips. A separate CLI dry-run enumerated all three accessible albums (including an empty album), planned five originals, and wrote neither media nor a transfer ledger. A controlled loopback byte pause on real original responses demonstrated safe stop and exact job resumption: a cancelled parent and a completed resume child, three matching originals, zero unresolved files. No API key was echoed or persisted. These are selected real lab observations, not blanket certification for every server, deployment, filesystem or network. The PNGs faithfully render recorded terminal cells and ANSI colors with a presentation-only window frame; no UI contents were mocked.

## Quick Start

Prerequisite: **Node.js 24 or newer**, with npm/npx. Choose either way to run the same CLI:

**Install once for a persistent command**:

```sh
npm install -g immich-album-downloader@2.2.0
iad --version
```

The full command `immich-album-downloader` remains available. Update the global package with `npm install -g immich-album-downloader`; remove it with `npm uninstall -g immich-album-downloader`. Uninstalling does not delete profiles or originals. If the command is not found, ensure your npm global executable directory is on `PATH` and reopen the shell.

**Run without installing globally:**

```sh
npx --yes immich-album-downloader@2.2.0 --help
npx --yes --package immich-album-downloader@2.2.0 iad setup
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

For a single album, use its exact returned UUID: `download --album ALBUM_UUID`. Use `--json --non-interactive` for automation. If using npx, replace `iad` with `npx --yes immich-album-downloader@2.2.0` in each example.

See every command and option: `iad --help`, `... download --help`, or [Command reference](docs/COMMANDS.md). The [Usage guide](USAGE.md) covers explicit credential input, private certificates, resume, conflict recovery and maintenance.

> **Upgrading from the unreleased rewrite preview?** If you receive `STATE_SCOPE_UPGRADE_REQUIRED`, previous transfer history is preserved. See [the migration boundary](docs/durable-transfer-state.md#earlier-unreleased-rewrite-state) before proceeding; never delete the old journal or overwrite media. Published 1.x database history remains eligible for explicit history-only import.

## Shared media permissions

Private mode `0600` remains the default. For new completed originals only, select `--file-mode 0640` to allow owning-group read access, or `0644` if the destination is intentionally shared more broadly:

```sh
ALBUM_ID='11111111-1111-4111-8111-111111111111' # replace with your album ID
iad --profile home download --album "$ALBUM_ID" --file-mode 0640 --dry-run
iad --profile home download --album "$ALBUM_ID" --file-mode 0640
```

Exact job resume inherits the recorded mode. Existing files, credentials, private parts and directory modes are unchanged. NAS ACLs, parent-directory traversal and identity mapping remain administrator-controlled; matching mode bits do not certify a QNAP/NFS reader. **Before upgrading a v3 journal:** consider a verified private `state backup`; the additive journal schema 4 migration preserves v3 data, but prior CLI versions cannot open v4. See [usage](USAGE.md#optional-shared-media-permissions-posixnfs).

## What it does

- Select accessible albums by ID, name/filter, or all; preview the complete plan before downloading.
- Stream originals, preserving album and asset identity in collision-safe filenames. Existing originals are never overwritten, even with `--force`. The private media default is `0600`; the opt-in `--file-mode` controls newly completed files only (see [usage](USAGE.md#optional-shared-media-permissions-posixnfs)).
- Resume an exact interrupted job, skip locally verified originals, and inspect history or verify stored bytes without network requests.
- Manage named profiles and local credentials independently from media and transfer state.
- Import recognized old SQLite history explicitly; backup/restore/reset scoped journals with a reviewed plan and independent backup. Imported history is not file proof.

## Preview

**v2.0.1 CLI walkthrough**

https://github.com/user-attachments/assets/55910397-5b7b-4d38-8d52-02f0e8afdc43

[Open the MP4 file separately](docs/media/Immich-Album-Downloader-CLI-Preview.mp4) · [Walkthrough sequence and observed results](docs/CLI-WALKTHROUGH.md)

The 2-minute 37-second silent English walkthrough shows selected output from the actual packed v2.0.1 CLI, executed against an isolated synthetic fixture. It demonstrates temporary npx execution, installing the native `iad` alias, the compatible long command, verified interactive setup, album selection, dry-run, exact resume, repeat, local verification and safe state maintenance. The preview was captured before npm publication using the local package archive; no real hostnames, keys, private paths or media are shown. Docker is a usage reference, not an execution captured in the preview. This existing v2.0.1 video does not demonstrate the v2.1.0 file-mode option; see [shared media permissions](USAGE.md#optional-shared-media-permissions-posixnfs) for that feature.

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

Version 2.1.0 source QA (historical baseline): **192 tests passed on each Node 24/26** (67 compiled integration cases and 125 source characterization cases), including timeout default/override parity, progressing original streams, and the concurrency regression for historical issue #15. A synthetic 976-original dry-run enumerated the full selection; existing unverified files remained preserved conflicts (exit 5, no original-media overwrite), while 12 previously verified originals were skipped and all five trailing new originals downloaded. The additional security tests cover versioned credential-scope derivation, earlier-preview journal refusal, forward-only log sanitization, exact-mode crash recovery, no chmod on existing/conflicting files and v3-to-v4 journal migration. Typecheck passed on both runtimes. Both executable names were verified via temporary npm installation and npx archive checks in the v2.0.1 release. A separate synthetic CLI walkthrough exercises profile/login, album list, dry-run, partial transfer, exact resume, repeat and local verify. [Contract details](docs/IMMICH-CONTRACTS.md).

Version 2.2.0 candidate QA: **224 tests passed with no skips on each Node 24/26** (93 compiled integration cases and 131 source characterization cases), plus typecheck on both runtimes. The TUI also passed bounded official v4.0.1 server tests described above. It retains the same reviewed API versions and v4 journal format.

## Docker

The container runs as an unprivileged Node user and stores profile/config/journal and media in separate mounted locations. The multi-architecture image is published to GHCR after the container workflow passes. Pin an available release tag for reproducible runs; the examples target `ghcr.io/zckyachmd/immich-album-downloader:v2.2.0`. The workflow also provides main and commit-SHA images. For a local build, use the Development section.

```sh
docker run --rm -it \
  -v immich-state:/state -v immich-media:/downloads \
  ghcr.io/zckyachmd/immich-album-downloader:v2.2.0 tui

docker run --rm \
  -v immich-state:/state -v immich-media:/downloads \
  ghcr.io/zckyachmd/immich-album-downloader:v2.2.0 \
  --profile home download --all --dry-run --non-interactive
```

Use `-it` for the interactive TUI; without a TTY, use explicit CLI commands (such as the dry-run above). Reuse both named volumes so configuration and durable proofs survive container replacement. Keep them private; use a protected key input instead of embedding an API key in arguments or image layers. Inspect the dry-run before the real transfer. No assumption of a `latest` tag.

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
npx --yes --package ./immich-album-downloader-2.2.0.tgz iad --help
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

An npm package and container image are separate delivery paths. The README captures, historical walkthrough MP4, and development design drafts belong to the Git repository rather than the npm tarball. Publication is restricted to the approved, verified release workflow.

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
