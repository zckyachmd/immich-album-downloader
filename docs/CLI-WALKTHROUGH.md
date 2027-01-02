# CLI preview — v2.0.1 synthetic walkthrough

[Play or download the English MP4](media/Immich-Album-Downloader-CLI-Preview.mp4) (2:37, silent). This illustrated video uses selected output fields from actual execution of the packed `immich-album-downloader@2.0.1` release candidate before npm publication, through `npx --package` and a temporary global installation prefix, with an isolated cache and profile. Both `iad` and `immich-album-downloader` remain supported in v2.2.0. The video predates `--file-mode`; see [current usage](../USAGE.md#optional-shared-media-permissions-posixnfs) for the new option. It is not a recording of a real user's terminal or NAS. The synthetic loopback fixture models the reviewed v4.0.1 response contract. Credentials, host URL, absolute paths and environment identifiers are omitted; all albums and assets are synthetic. Placeholders in commands stand for private values supplied locally. Automation executed with `--json --non-interactive`; use plain `setup` in an interactive terminal.

| Step | Observed result |
|---|---|
| Version, installation and help | Local package v2.0.1; actual npx and temporary global prefix checks for both executable names, with native `iad` usage |
| Interactive setup wizard | Created a profile after server/read validation; saving the key defaults to off |
| Profile add, login via stdin, doctor | Credential saved after validation; connection validated; public version discovery |
| Album search | Studio sample, two synthetic assets |
| Name-filter and album-ID dry run | Planned two, downloaded zero; no destination created |
| Album download (one fixture original deliberately returns 503) | Exit 5 / IMMICH_INCOMPLETE; downloaded one, failed one, job ID recorded |
| Resume the exact job after recovery | Completed the one unresolved item |
| Repeat the selection | Zero downloaded, two skipped, two locally verified |
| Status, history, verify | Three jobs, two local proofs, zero missing/changed/conflicts; no network calls |
| State backup and restore preview | Independently verified backup, same scope, no media change |
| Guarded state reset | Retained archive and independent backup; existing originals no longer have proof until restored |
| Guarded restore and verify | Same-scope backup restored, two originals locally verified again |
| Explicit legacy history import | One historical record imported as unverified; two local proofs remain unchanged |
| Logout and reset config | Saved credential removed, profiles cleared; both originals byte-identical |

The Docker scene is a usage reference, not a captured Docker execution. The interactive setup wizard was independently executed through a correctly sized synthetic terminal, with no key stored by default. The scripted profile/login flow is also verified. See [usage](../USAGE.md) and [every command](COMMANDS.md) for complete examples. The permission scene is based on [upstream exact-tag evidence](IMMICH-CONTRACTS.md#api-key-permissions), not a simulated Immich account screen.

These observations establish a bounded synthetic workflow, not every server or filesystem. The separately tested official v4.0.1 local-server lab is documented in [README](../README.md). No private-server details are included.
