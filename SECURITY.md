# Security policy

## Private candidate and reporting

This repository currently contains a private, release-gated Node.js candidate. Do not assume that older published packages include these safeguards. Report vulnerabilities privately through the repository's GitHub Security Advisory flow (if enabled) or the maintainer's verified private contact. Do not include API keys, raw album data, media, or unredacted logs in a public issue. Include affected commit/version, impact, minimal synthetic reproduction and relevant sanitized evidence.

## Credentials and network

- Use the least-privilege Immich key permitted to list/read accessible albums, search album metadata and download original bytes. No server-side modification is required.
- Use the masked prompt, an explicitly supplied process secret, a protected absolute key file, or piped stdin. Never put a raw API key in a command argument, URL, committed configuration, or screenshot. The CLI does not implicitly load the current directory's .env.
- Saved credentials are owner-private files, not encrypted; Windows persistent private-file support is refused until ACL behavior is qualified. Logout removes the selected saved credential, not media/state. Revoke exposed keys through Immich.
- HTTPS and TLS verification are required for normal use. Private CAs must be explicitly trusted via Node's CA configuration. Disabling certificate verification is rejected. Explicit insecure HTTP is only for a trusted local/test network. No credential-forwarding redirects.
- Unknown, unreviewed or malformed API contracts fail closed. The adapter sends a key only to the chosen origin for reviewed read-only operations.

## Local files and state

Default media destination is `./downloads` unless profile/environment/command selects another. Config/state/cache use OS-specific private paths (see [USAGE](USAGE.md)); the active SQLite transfer journal is scoped beneath the state directory, not the legacy `data/downloads.db`. Local coordination metadata lives under the selected destination's private `.immich-state`. Do not expose these directories or raw diagnostic output.

- Keep media and state owner-private and use a reliable local filesystem with no-clobber hard-link publication and SQLite locking. Cross-host/network filesystems, hostile same-UID races and hardware power-loss behavior are not certified.
- Local SHA-256 proof is checked before skipping; opaque upstream checksum metadata is **not** assumed to prove original-file content. `verify` checks recorded local bytes, not current remote data or complete server backup coverage.
- Unknown, modified or conflicting existing originals are never overwritten, including on `--force`. The journal retains intent and proof; crash remnants are not broadly deleted.
- Use explicit scoped import/backup/restore/reset commands as documented. Preview/plan hashes and no-overwrite backups protect state; copied/imported history is not automatically trusted as local proof.
- Do not delete SQLite sidecars or coordinator locks to bypass safety checks.

See [object transfer integrity](docs/transfer-integrity.md) and [durable state](docs/durable-transfer-state.md) for precise guarantees and limits.

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm pack --dry-run
```

Use isolated synthetic data to reproduce issues. Dependency audit results depend on the current registry advisory data; do not imply a clean audit unless actually performed. Never publish a package/image or remove release gates just to test locally.

This is an unofficial Immich client, not affiliated with or endorsed by the Immich project.
