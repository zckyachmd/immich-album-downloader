# Usage guide

## Interactive terminal interface

Run `iad tui` with the installed 2.2.0 package, or `npx --yes immich-album-downloader@2.2.0 tui`. An invocation with no arguments starts the interface in a terminal outside CI. For source development use `npm ci && npm run build`, then `node dist/main.js tui`. Use the on-screen keyboard help with `?`. Setup can keep an API key for the session or store it in a private, unencrypted file. Ctrl+F browses destination folders and Ctrl+E opens private CA settings while editing setup fields. The setup destination defaults to `DEFAULT_OUTPUT` when set. The destination chosen in TUI is used explicitly for that profile. The preview is read-only and reports new files, files matching local proofs, and conflicts. Confirm the preview to start a transfer. Press Ctrl+C to request a safe stop and select the interrupted job to resume it.

This guide targets the **2.2.0 Node.js CLI**. Older 1.x packages use different flags. Use Node 24+ and npm; supported test runtimes are Node 24 and 26. The native short alias is available starting with 2.0.1, not 2.0.0. For source development, see [README](README.md).

## 1. Choose a connection

Install once for a persistent `iad` command, or use npx without global installation:

```sh
npm install -g immich-album-downloader@2.2.0
iad --help
iad setup
```

```sh
npx --yes immich-album-downloader@2.2.0 --help
npx --yes --package immich-album-downloader@2.2.0 iad setup
```

The examples below use the real installed command `iad`; the compatible full command is `immich-album-downloader`. To run without a global install, replace `iad` with `npx --yes immich-album-downloader@2.2.0`. Alternatively, use `node dist/main.js` after building the source. See [Command reference](docs/COMMANDS.md) for all flags.

In a TTY (without `--json` or `--non-interactive`), setup asks for server URL, masked API key and destination, then validates before saving. Saving the credential is optional and explicitly confirmed. Without a TTY, use the scripted profile flow below. No arguments open the TUI in a terminal outside CI; non-TTY prints help. Explicit `setup` still opens the CLI setup wizard.

```sh
iad profile add home --base-url https://photos.example.test --output /absolute/path/downloads
iad profile list
iad profile use home
iad --profile home login --api-key-file /absolute/private/key --save
iad --profile home status --json
iad --profile home doctor --check-connection
```

A profile is a saved local server URL and destination, not an Immich account or a browser session. `status` reads profile metadata without network or key; `doctor --check-connection` validates the chosen server/read access. Create a dedicated key in Immich Account Settings → API Keys. For reviewed 1.143.0 and 2.0.0 select `album.read` and `asset.download`; for reviewed 3.0.0, 3.2.0, 3.4.1, 4.0.0 and 4.0.1 additionally select `asset.read`. No `all`, administrator or write permission is needed. See [exact-tag API permission evidence](docs/IMMICH-CONTRACTS.md#api-key-permissions).

### Credential input

Use **one explicit method**: `--api-key-file <absolute private file>`, `--api-key-stdin` (secret provider piped into stdin), `IMMICH_API_KEY_FILE`, or `IMMICH_API_KEY` supplied by a secret environment. Otherwise the selected profile's saved credential is used.

- Credential files must be owner-private and regular, not symlinked; on Windows private file/save support is refused until ACLs are qualified. Use explicit stdin/environment instead.
- `login --save` validates read access before writing the credential. It is protected by filesystem permission, **not encrypted**; never share profile directories or screen recordings containing them.
- No raw `--api-key`; no implicit CWD `.env`; avoid secrets in shell commands, history, URLs or screenshots.
- `profile edit home --output /new/destination` changes destination; with `--base-url` any changed normalized server URL requires logout first. An output or key change creates a separate transfer scope; old proof stays separate. Scope identifiers use a versioned, domain-separated credential derivation; saved keys are still permission-protected, not encrypted.
- `logout` removes selected saved credential only. `profile remove home --yes` or `reset config --yes` remove selected local profile and credential; media and journal are preserved. Keep the original connection/credential/scope information in a private backup if needed for future history or verification.
- Ephemeral use: use `--ephemeral --base-url https://photos.example.test --api-key-stdin --output /absolute/path` with an applicable command (for example albums). Do not combine ephemeral with `--profile`. Never send a saved profile key to a different server.

### Network and local storage

HTTPS and certificate validation are required. For private CAs use Node's `NODE_EXTRA_CA_CERTS` with a trusted absolute CA-bundle path. Explicit `IMMICH_ALLOW_INSECURE_HTTP=true` is only for a trusted local test/network; it does not relax TLS verification. `IMMICH_SSL_VERIFY=false` is rejected.

| Setting | Default / contract |
|---|---|
| `DEFAULT_OUTPUT` | profile output or `./downloads`; command `--output` has priority |
| `IMMICH_CONCURRENCY` | 5; 1–50 workers |
| `IMMICH_MAX_RETRIES` | 3 additional retries; 0–10 |
| `IMMICH_DOWNLOAD_TIMEOUT` | 180000 ms per original attempt; 5000–600000 |
| `IMMICH_RATE_LIMIT_REQUESTS` | 10; 1–10000 |
| `IMMICH_RATE_LIMIT_WINDOW_MS` | 1000; 1–60000 ms |
| `IMMICH_CONFIG_DIR`, `IMMICH_STATE_DIR`, `IMMICH_CACHE_DIR` | separate absolute non-root directories |
| Linux | XDG config/state/cache (or ~/.config, ~/.local/state, ~/.cache) under immich-album-downloader |
| macOS | ~/Library/Application Support/immich-album-downloader; state subdirectory; ~/Library/Caches/immich-album-downloader |
| Windows | AppData Roaming config, Local state/cache; persistent credential ACL support not qualified |

Original transfer attempts have a finite total deadline (180 seconds by default). Metadata has a 30-second total cap, response headers a 10-second cap, and a stalled response body a 15-second cap; shorter configured values narrow these limits. Increasing the original timeout does not allow an indefinitely idle stream.

Use `doctor` to inspect resolved paths locally. A destination must be owned by the runtime account, not group/world-writable and on a filesystem with reliable local locking and hard links. Do not run concurrent clients against an unqualified network-mounted NAS destination. Existing media and legacy DB are not automatically adopted.

## 2. Discover and download

```sh
iad --profile home albums --search vacation --json
iad --profile home download --album <album-uuid> --dry-run --non-interactive
iad --profile home download --album <album-uuid> --non-interactive
iad --profile home download --all --dry-run --non-interactive
iad --profile home download --only vacation --dry-run
iad --profile home download --exclude memes --dry-run
iad --profile home download --all --concurrency 5 --max-retries 3
```

Use the exact ID from albums output; empty display labels can be valid, and directory identity includes the stable UUID. `--album <id...>` can select multiple IDs, `--all` chooses the accessible catalog. Choose exactly one selection mode: all, explicit IDs, include-name substring, or exclude-name substring. The modes cannot be combined; filters are case-insensitive. A preview does not write media or journal state. `--limit-size <mb>` accepts integers 1–100000 (MiB, 1024² bytes) and intentionally filters assets exceeding the limit. Dry-run enumerates all selected albums and reports counts, without original downloads, media or journal writes. This is not an immutable server snapshot; concurrent membership changes can cause explicit incomplete errors.

Original bytes are streamed, hashed locally and published only with exclusive no-overwrite semantics. The canonical album directory is sanitized display name + album UUID, and filename collisions receive deterministic asset-derived suffixes. `--force` cannot replace existing files, including verified originals; use a **new** destination for a fresh copy.

### Optional shared media permissions (POSIX/NFS)

New originals keep private mode `0600` by default. If you deliberately want readers other than the downloader's user to read **new completed media**, choose an explicit mode on the download command:

```sh
ALBUM_ID='11111111-1111-4111-8111-111111111111' # replace with your album ID
iad --profile home download --album "$ALBUM_ID" --file-mode 0640 --dry-run
iad --profile home download --album "$ALBUM_ID" --file-mode 0640
```

- `0600`: owner read/write (default); `0640`: authorized owning-group read; `0644`: mode bits allow other readers, only use on a share intentionally intended for them. No executable or group/world-writable modes are accepted. Nondefault shared modes are supported only on POSIX systems; Windows keeps the private default.
- This is **not** a recursive chmod, ACL editor, ownership change or permission migration. Streaming parts, credential files, state/lock files, logs and directory creation retain their private defaults. Existing originals (including verified skips or conflicts) are never chmodded. The completed bytes are published exclusively, then the exact newly owned inode is assigned and checked for the requested mode before recording proof. A failed or unsupported chmod is an incomplete transfer, not a successful download; the complete original is preserved. Inspect `history JOB_ID` for `FILE_MODE_FAILED`, correct the filesystem permissions or ACL with your administrator, and retry exact `resume JOB_ID`. Do not manually delete the prepared journal or overwrite the retained original.
- The mode is recorded in the job and displayed in dry-run/history. Exact `resume JOB_ID` inherits it; a new `download` or `--resume-failed` job defaults to `0600` unless explicitly selected again. The database upgrades to journal schema 4; keep a verified pre-upgrade journal backup if you need to return to an earlier CLI. Earlier v3 jobs retain `0600` policy; no existing media are changed.
- For NAS/NFS, the server controls owner/group mapping and effective ACLs. NFSv4.1 mode changes can adjust inherited ACL entries; see [RFC 8881 §6.4.1](https://www.rfc-editor.org/rfc/rfc8881.html#section-6.4.1). A matching mode is not proof that a particular NAS account can read a file. Parent and album directories must permit traversal for the intended readers through your existing administrator-managed permissions. The downloader does not change directory modes and requires an owner-controlled, non-group/world-writable album directory for shared mode. Test on an isolated album with the actual downloading and reading identities before using it on shared media. Do not recursively open existing media or private state. QNAP/NFSv4.1-specific ACL behavior is not certified by the local POSIX tests.

## 3. Resume, inspect and verify

```sh
iad --profile home status --transfers
iad --profile home history
iad --profile home history <job-uuid> --limit 100
iad --profile home resume <job-uuid> --json
iad --profile home verify --json
```

A partial transfer exits nonzero and includes the job ID when available. `resume` re-enumerates exact unresolved members from that job, preserves the original selection policy, and refuses changed membership/path/metadata where it cannot preserve identity. A completed job with no unresolved work can be a no-op. `download --resume-failed` is the broader scoped unresolved selection, not exact job replay. Retry starts from byte zero; no byte-range resume. A cancellation can leave recovery work for the next job under the same destination lock.

History and verify are local-only and use the same profile/key/destination scope; they do not contact Immich. Verification re-hashes existing proof; missing, changed, unsafe, unresolved, or no proof is unsuccessful. It does not establish current remote byte identity or full server backup completeness.

### Earlier unreleased rewrite state

If a previous **unreleased rewrite candidate** journal matches this destination (or cannot safely be excluded), state commands can refuse with exit 5 / `STATE_SCOPE_UPGRADE_REQUIRED`. This protects existing media and prior proof from silent scope replacement. Do not reset, rename or delete the old journal to bypass the guard. Preserve the original profile/configuration, media and state; use the exact previously reviewed/pinned source to inspect or export history without touching originals. No automatic alias or migration is performed. A new transfer can use a genuinely separate destination and state directory, not reuse the same existing media with a new empty ledger. This is distinct from the published 1.x legacy SQLite history import below.

### Conflict handling and state maintenance

Never delete a conflicting original just to pass verification. Review the conflict, preserve or independently move the file if appropriate, then explicitly resume when ready. Acknowledgment releases only the journal write block; it does not erase files or adopt proof.

```sh
iad --profile home state conflicts
iad --profile home state acknowledge-conflict <intent-id>
iad --profile home state migrate --from /absolute/path/old-downloads.db
iad --profile home state imports
iad --profile home state backup --to /absolute/private-backups/journal.sqlite
iad --profile home state restore --from /absolute/private-backups/journal.sqlite
iad --profile home state reset
```

Preview first. Apply migration, restore, reset or acknowledgment only with the exact unchanged preview plan hash plus `--apply --yes`, and the required independent backup where applicable. Follow the explicit command examples in [Durable transfer state](docs/durable-transfer-state.md). An imported historic row reported as downloaded is not a valid proof; backup/restore/reset modify only the selected local journal, not media or profiles. Legacy unscoped database maintenance and cache/all reset remain disabled.

## 4. Scripting and troubleshooting

Add `--json --non-interactive` for machines. Successful command result is one stdout JSON envelope (schemaVersion, command, status, data); failure adds code/reasonCode/message and a partial typed outcome when available. Progress and diagnostics go to stderr. Check the exit code first, then counts and outcome; do not assume all assets arrived on partial results.

| Code | Meaning / next step |
|---|---|
| 0 | Command completed; a dry-run is only a plan and verify is local-only |
| 1 | Other failure; inspect safe reason/message |
| 2 | Invalid command or configuration; use help/doctor and verify selection |
| 3 | Access denied; check the API key's allowed read/download scope |
| 4 | Unsupported version/contract; see exact tags, no automatic fallback |
| 5 | Incomplete transfer/integrity/contract; inspect history, verify and conflict status |
| 6 | Connection failed; check URL, trusted CA, network and timeouts |
| 130 | Cancelled; inspect journal and resume |

**Large originals/timeouts:** inspect the partial job and increase the per-original attempt timeout explicitly only if the connection is otherwise healthy (e.g. `IMMICH_DOWNLOAD_TIMEOUT=300000 iad --profile home resume JOB_UUID`). The default is 180000 ms; allowed values remain 5000–600000 ms. Header/body-idle and metadata caps remain separate, and a retry starts from byte zero.

**Destination busy:** wait for the existing job; do not delete the coordination file or override a lock. **State scope mismatch:** return to the original profile/key/output or use a separate destination. **Pending sidecar:** use a closed, independently checkpointed legacy DB for import; never delete SQLite journal files to force restore. **Plan changed:** preview again. **Unsupported filesystem:** choose a reliable local destination. **Unknown version or malformed upstream:** stop; do not bypass compatibility validation. **Blank album label:** use stable ID; valid empty label is allowed on reviewed tags.

Global `--verbose` diagnostics use forward-only terminal-control sanitization and credential redaction, but may include contextual paths. Previously written logs are not retroactively cleaned; avoid publishing raw logs. See [Security](SECURITY.md).

## 5. Docker and qualification

See [README](README.md#docker) for verified GHCR image selection and named-volume examples; build locally with `docker build -t immich-album-downloader:dev .` and `docker run --rm immich-album-downloader:dev --help`. The image runs as the node user with `/downloads` for media and separate directories under `/state`. Mount only required owner-private data with matching runtime ownership. Do not embed real keys in command arguments or image layers.

Exact reviewed tag fixtures and bounded official isolated v4.0.1 lab evidence are described in [README](README.md). Actual NAS/network filesystem, Windows credentials, power-loss durability and other real-server tags remain separate qualification work; the npm delivery path does not change these limits.
