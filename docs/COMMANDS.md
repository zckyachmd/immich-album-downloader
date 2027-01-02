# CLI command reference

This reference targets version 2.2.0 on Node.js 24+. `iad` is the native executable alias introduced in 2.0.1. Install once:

```sh
npm install -g immich-album-downloader@2.2.0
iad --help
```

The existing `immich-album-downloader` executable remains compatible. Without a global install, replace `iad` with `npx --yes immich-album-downloader@2.2.0`; to explicitly select the short executable, run `npx --yes --package immich-album-downloader@2.2.0 iad --help`. For development, build and use `node dist/main.js`. Inspect nested commands with `iad download --help`, `iad profile add --help`, or `iad state restore --help`.

## Interactive terminal interface

Run `iad tui` (or `npx --yes immich-album-downloader@2.2.0 tui`). Invoking `iad` with no arguments in a terminal outside CI also starts the interface. For development, build this checkout and run `node dist/main.js tui`. The interface supports `--profile NAME` and `--no-color`. It requires an interactive terminal and is unavailable with `--json` or `--non-interactive`.

## Global options

| Option | Purpose |
|---|---|
| `--profile NAME` | Use a named saved profile instead of the selected default. |
| `--json` | One structured stdout result; diagnostics/progress on stderr. |
| `--non-interactive` | Never prompt; use explicit arguments/credentials. `--no-interactive` is a legacy alias. |
| `--no-color` | Plain terminal output. |
| `-v, --verbose` | Verbose diagnostics; do not publish raw logs. |
| `-V, --version` | Print package version (candidate metadata, not proof of publication). |
| `-h, --help` / `help [COMMAND]` | Show command help. |

Common connection options on `status`, `doctor`, `albums`, `download`, `resume`, `history`, `verify` and all `state` subcommands:

| Option | Purpose |
|---|---|
| `--api-key-file ABSOLUTE_FILE` | Read an owner-private regular file (not supported on Windows until ACL qualification). |
| `--api-key-stdin` | Read a secret from piped stdin, never pass the raw key as an argument. |
| `--base-url URL` | Explicit URL; cannot disagree with a selected saved profile. |
| `--ephemeral` | Bypass profiles; requires explicit URL and credential. Cannot combine with `--profile`. |
| `--output PATH` | Select media destination; journal scope follows the resolved destination. |

Exactly one explicit credential method is allowed. See [Usage guide](../USAGE.md) for environment overrides, secure key entry, TLS/CA trust, default paths, scope, and limits.

## Profiles and authentication

| Command | Options / effect |
|---|---|
| `setup` | Interactive setup wizard; name, URL, masked key, destination, optional saved key; validates before saving. |
| `profile list` | List saved profile metadata, not credentials. |
| `profile add NAME` | Required `--base-url URL`; optional `--output PATH`. |
| `profile use NAME` | Select the active profile. |
| `profile edit NAME` | `--base-url URL` and/or `--output PATH`. Changing normalized URL requires logout first. |
| `profile remove NAME --yes` | Remove profile and its saved key. Media and state preserved. |
| `login --save` | Validate selected profile and save key; accepts `--api-key-file`, `--api-key-stdin`, secret environment, or masked TTY prompt. |
| `logout` | Remove selected saved key only. |
| `reset config --yes` | Reset selected profile and stored key only. Other config-reset scopes are refused. |

```sh
iad setup
iad profile list
iad --profile home login --save       # masked interactive key prompt
iad --profile home status
iad --profile home doctor --check-connection
```

## Discover and transfer

| Command | Options / effect |
|---|---|
| `status` | Profile metadata, or `--transfers` for exact local journal state. No network. |
| `doctor` | Runtime and local paths, optionally `--check-connection` validates remote read access. Auto-discovers exact supported Immich contract. |
| `albums` | Accessible albums; optional `--search TEXT` (case-insensitive substring). |
| `download` | Explicit selection and transfer options below. |
| `resume JOB_ID` | Resume only unresolved members from exact job. Accepts concurrency/retry controls, not a replacement selection or force. |
| `history [JOB_ID]` | Local newest-first job history or details of one job. `--limit N` (1–100, default20), `--offset N` (default0). |
| `verify` | Re-hash recorded originals without network or media changes; optional `--album UUID`. |

### Download options

| Option | Effect |
|---|---|
| `-a, --all` | Select all accessible albums. |
| `--album UUID...` | Select exact album ID(s); cannot be combined with other selection modes. |
| `--only NAME`, `-e, --exclude NAME` | Case-insensitive substring include/exclude; choose only one of all, IDs, only, or exclude. |
| `-d, --dry-run` | Enumerate and plan; no media or journal writes. |
| `-c, --concurrency N` | 1–50 workers (default5); applies to download/resume. |
| `-r, --max-retries N` | 0–10 additional transient retries (default3); applies to download/resume. |
| `-l, --limit-size MB` | Integer 1–100000 MiB limit; filtered data is intentional exclusion, not successful proof. |
| `--file-mode 0600\|0640\|0644` | Mode for **new completed** media only (private default `0600`); POSIX opt-in, exact resume inherits original job mode. Existing files and directories unchanged. See [permissions](../USAGE.md#optional-shared-media-permissions-posixnfs). |
| `-f, --force` | Re-attempt without trusting previous skip, **never overwrites any existing original**. |
| `-R, --resume-failed` | Broader scoped retry of known failed/interrupted members, distinct from exact job-ID resume. |

```sh
iad --profile home albums --search travel --json
iad --profile home download --only travel --dry-run
iad --profile home download --exclude memes --dry-run
ALBUM_ID='11111111-1111-4111-8111-111111111111' # replace with returned ID
iad --profile home download --album "$ALBUM_ID" --dry-run --non-interactive
iad --profile home download --album "$ALBUM_ID" --non-interactive --json
iad --profile home history --limit 20
iad --profile home status --transfers
iad --profile home resume JOB_UUID --json    # replace JOB_UUID with a recorded job UUID
iad --profile home verify --album "$ALBUM_ID" --json
```

## Scoped local maintenance

All state commands require the same profile/server/credential/destination scope. They do not contact Immich. Preview commands do not apply changes. Never use a real key/album ID in a shared screenshot.

| Command | Parameters / effect |
|---|---|
| `state migrate` | `--from FILE` closed private legacy DB; preview by default. Apply with `--apply --yes --plan-hash HASH`. Imports unverified history only. |
| `state imports [SOURCE_HASH]` | List imported batches or one batch; `--limit`, `--offset`. |
| `state backup` | `--to FILE` new private path; verified consistent journal backup; never overwrite. |
| `state restore` | `--from FILE`; preview; apply exact plan with `--apply --yes --plan-hash HASH` and independent `--pre-backup FILE` if replacing current state. |
| `state reset` | Preview; apply only with `--apply --yes --plan-hash HASH --backup-to FILE`; archives original journal, never media. |
| `state conflicts` | List conflicts; `--limit`, `--offset`. |
| `state acknowledge-conflict INTENT_ID` | Preview; apply exact plan with `--apply --yes --plan-hash HASH`; no original removed or proof adopted. |

```sh
iad --profile home state --help
iad --profile home state backup --to /absolute/private-backups/journal.sqlite
iad --profile home state restore --from /absolute/private-backups/journal.sqlite
iad --profile home state reset
iad --profile home state conflicts
```

For exact apply examples, conflict behavior, plan hashes, independent backups and proof limitations, read [Durable transfer state](durable-transfer-state.md). Cache/all reset and legacy unscoped cleanup flags are deliberately disabled.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Command succeeded; dry-run means only a plan, verify only recorded local proof. |
| 1 | Other failure; read reason. |
| 2 | Invalid command/configuration/selection. |
| 3 | Access denied. |
| 4 | Unsupported version/contract. |
| 5 | Incomplete transfer/integrity/contract failure. |
| 6 | Network/connection failure. |
| 130 | Cancelled; inspect journal and resume. |

Use JSON output for automation, check both exit code and result counts, and never treat local verification as proof of unchanged remote bytes.
