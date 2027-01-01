# CLI preview — synthetic walkthrough

The illustrated video uses selected output fields from actual built CLI execution with a loopback fixture, not a recording of a real user's terminal or NAS. The fixture models the reviewed v4.0.1 response contract. Credentials, host URL, absolute paths and environment identifiers are omitted; all album and asset data are synthetic. Placeholders shown in commands stand for the configured local target.

| Step | Observed result |
|---|---|
| Profile add, login via stdin, doctor | Credential saved after validation; connection validated |
| albums | Studio sample, 2 synthetic assets |
| download --all --dry-run | Planned 2, downloaded 0; no destination created |
| download --all (one fixture original deliberately returns 503) | Exit 5 / IMMICH_INCOMPLETE; downloaded 1, failed 1, job ID recorded |
| resume <job-id> after fixture recovers | Completed the single unresolved item |
| download --all | 0 downloaded, 2 skipped, 2 local-verified |
| history; verify | 3 jobs; 2 local proofs checked, zero missing/changed/conflicts, no network calls |

These observations are from the private Node candidate source at commit 2309640. They do not claim every command works on every Immich server or filesystem. The separately tested official v4.0.1 local-server lab is documented in [README](../README.md); no private-server details belong here.
