> **Unreleased next-generation candidate (Node 24+).** This version is private and release-gated. Runtime and Immich release certification are pending.

# Immich Album Downloader

Read-only CLI for downloading Immich album originals, with local profiles, protected credential input, scoped SQLite tracking and checksum verification.

## Development quick start

Requires Node.js 24 or newer and npm. Node 24 and 26 are the verification targets.

```sh
npm ci --ignore-scripts
npm run build
node dist/main.js --help
```

Create a profile and validate the connection explicitly:

```sh
node dist/main.js profile add home --base-url https://photos.example.test --output /absolute/path/to/downloads
node dist/main.js --profile home login --api-key-file /absolute/private/key --save
node dist/main.js --profile home doctor --check-connection
node dist/main.js --profile home albums --json
node dist/main.js --profile home download --all --dry-run --non-interactive
```

No arguments in a terminal offer setup if there is no profile; without a terminal the CLI prints help. See [USAGE.md](USAGE.md) for current commands, restrictions, connection options and Docker use.

The package exposes the `immich-album-downloader` executable, but publication and public npx use are not enabled for this candidate. Use the locally built CLI or local package dry-run for now.

## Tests

```sh
npm run typecheck
npm test
npm pack --dry-run
```

`npm test` runs the compiled CLI/transfer suite and source characterization suite with the Node test runner. For individual suites use `npm run test:node` and `npm run test:legacy`. The source tests transpile TypeScript using the existing esbuild dependency and use only synthetic fixtures/isolated temporary configuration.

## Docker

```sh
docker build -t immich-album-downloader:dev .
docker run --rm immich-album-downloader:dev --help
```

Use mounted writable `/downloads` and `/state` directories for downloads and durable profile/state files when explicitly configured. The candidate does not publish an image. The previously released images and commands are not certification evidence for this branch.

## Boundaries

- Only supported reviewed Immich read contracts are used; unknown contracts fail closed.
- TLS verification cannot be disabled. Private CA users can configure Node's trusted CA bundle.
- Durable job history, local verification, explicit legacy history import and verified journal backup/restore are available in this candidate. Existing legacy data is never implicitly imported or modified. See [durable transfer state](docs/durable-transfer-state.md) for safety boundaries.
- Credential files are protected by filesystem permissions (not encrypted). Raw keys must not be passed in command-line arguments.

Read [Immich contracts](docs/IMMICH-CONTRACTS.md), [transfer integrity](docs/transfer-integrity.md), [security](SECURITY.md) and the [license](LICENSE.md).
