# Usage guide

This document describes the private, unreleased Node.js candidate. Previously published 1.x commands are historical, not instructions for the candidate.

## Build and run

```sh
npm ci --ignore-scripts
npm run build
node dist/main.js --help
```

The development workflow uses Node.js 24+ and npm only. Tests: `npm test`; type checks: `npm run typecheck`. No registry publication has been approved.

## Unreleased Node 24+ profile foundation

Node 24 LTS is the supported target floor; Node 26 is also a verification target (runtime certification pending). This branch is private/release-gated. Build locally with `npm ci --ignore-scripts && npm run build`, then invoke `node dist/main.js`.

```sh
node dist/main.js --help
node dist/main.js profile add home --base-url https://photos.example.test --output /path/to/output
# Explicitly validate then store a key, via a private absolute-path file.
node dist/main.js --profile home login --api-key-file /path/to/private.key --save
node dist/main.js --profile home status --json
node dist/main.js --profile home doctor --check-connection
node dist/main.js --profile home albums --search family --json
node dist/main.js --profile home download --all --dry-run --non-interactive
node dist/main.js --profile home logout
```

- No-argument TTY without a profile starts setup; nonTTY prints help instead of prompting.
- Saved credential files are permission-protected, not encrypted. Windows persistent file storage is refused pending verified ACL support; use explicit session/environment input.
- Raw `--api-key`, implicit CWD `.env`, unsafe legacy save/reset flags and unscoped 1.x database maintenance flags are not accepted by the new entrypoint. Use exactly one input: protected `--api-key-file`, `--api-key-stdin` (piped), `IMMICH_API_KEY_FILE`, `IMMICH_API_KEY`, or the saved profile. `login --save` and `setup` require successful read-only validation. Keys do not appear in profile metadata.
- `--ephemeral --base-url <url>` explicitly bypasses a saved profile and requires explicit credentials. Stored credentials cannot be reused after an origin changes; logout first.
- HTTP requires explicit `IMMICH_ALLOW_INSECURE_HTTP=true`; TLS verification cannot be disabled in the Node CLI. Profile paths: Linux XDG, macOS Application Support, Windows AppData; absolute separate overrides `IMMICH_CONFIG_DIR`, `IMMICH_STATE_DIR`, `IMMICH_CACHE_DIR`.
- New download tracking is scoped to the connection/credential/destination and never imports or alters old `data/downloads.db` implicitly. Use `status --transfers`, `history`, `verify` or explicit `state migrate/backup/restore/imports` as described in [Durable transfer state](docs/durable-transfer-state.md). Use `resume <job-id>` for exact unresolved members with the original filter policy; `state reset` and `state acknowledge-conflict` are guarded by explicit preview/confirmation. Full TUI and cache/all reset remain separate. `reset config --yes` removes only selected profile/config and its stored credential, not media/state. Profile removal requires `--yes`; a stale configuration lock after an interrupted process must be reviewed before removal.
- JSON output for download, dry-run and legacy failed-asset resume is supported in this integrated fixture-tested candidate. The single stdout envelope includes a typed result (planned/downloaded/skipped/failed, filtered and local-only verification; partial outcome when available); progress and diagnostics go to stderr. Durable job history is stored separately from local file proof and can be inspected with `history`. Force never overwrites existing originals; choose a new destination. Re-run the same selection after cancellation; the `--resume-failed` option selects recorded unresolved failed/interrupted assets.

## Download selection examples

```sh
node dist/main.js --profile home download --album <album-id> --non-interactive
node dist/main.js --profile home download --all --dry-run --non-interactive
node dist/main.js --profile home download --only vacation --exclude memes --dry-run
node dist/main.js --profile home download --all --concurrency 5 --max-retries 3 --output /absolute/path/to/output
```

Use `node dist/main.js download --help` for the current options. Directly inspect the preview and select only the albums you want. If a command fails, inspect its exit status and stderr or the single JSON result envelope. Do not assume all records were downloaded after a partial result.

## Private certificates and Docker

Use a trusted CA bundle (for example the process-level `NODE_EXTRA_CA_CERTS` setting for a private CA). Do not disable TLS verification.

Build the candidate locally without publishing:

```sh
docker build -t immich-album-downloader:dev .
docker run --rm immich-album-downloader:dev --help
```

Mount writable private state and download directories when running the candidate. Preserve the original database and media during migration. Do not pass real API keys via command-line arguments or commit them in configuration files; use the explicit private file, stdin or saved profile input options above.
