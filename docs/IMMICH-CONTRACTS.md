# Immich API contracts — exact reviewed versions

The 2.x CLI includes exact-tag fixture-tested read-only transport plus a bounded official isolated v4.0.1 local-server lab and a separate real-server v4.0.1 workflow. The 2.2.0 TUI reuses these same reviewed contracts and has a separate bounded v4.0.1 lab workflow. See [README](../README.md) for the evidence matrix. This is not full release certification. The primary contract targets are exact Immich versions **2.0.0, 3.0.0, 3.2.0, 3.4.1, 4.0.0, 4.0.1**. **1.143.0** is a narrowly scoped late-v1 legacy fixture target only. Earlier v1 (including the singular endpoint family), unreviewed intervening patches such as 2.7.0, unknown future versions and prereleases are deliberately unsupported; they fail before authenticated album reads. No version range or external-server compatibility is implied.

## API key permissions

Create a dedicated key in the Immich web app under your user menu → Account Settings → API Keys ([official instructions](https://api.immich.app/getting-started)). Select the permissions for the exact supported server tag:

| Immich tags | Album traversal | Required permissions |
|---|---|---|
| [1.143.0](https://github.com/immich-app/immich/blob/v1.143.0/open-api/immich-openapi-specs.json), [2.0.0](https://github.com/immich-app/immich/blob/v2.0.0/open-api/immich-openapi-specs.json) | Embedded album assets | `album.read`, `asset.download` |
| [3.0.0](https://github.com/immich-app/immich/blob/v3.0.0/open-api/immich-openapi-specs.json) | Flat metadata page token | `album.read`, `asset.read`, `asset.download` |
| [3.2.0](https://github.com/immich-app/immich/blob/v3.2.0/open-api/immich-openapi-specs.json), [3.4.1](https://github.com/immich-app/immich/blob/v3.4.1/open-api/immich-openapi-specs.json), [4.0.0](https://github.com/immich-app/immich/blob/v4.0.0/open-api/immich-openapi-specs.json), [4.0.1](https://github.com/immich-app/immich/blob/v4.0.1/open-api/immich-openapi-specs.json) | Nested metadata cursor | `album.read`, `asset.read`, `asset.download` |

The official pinned OpenAPI documents and controller decorators agree across all seven tags on these endpoint permissions:

| Actual CLI request | API-key permission | When used |
|---|---|---|
| GET `/api/server/version` | None (public) | Automatic contract discovery before authenticated reads |
| GET `/api/albums` | `album.read` | Connection validation and accessible album catalog |
| GET `/api/albums/{id}` | `album.read` | Selected album details, embedded membership or pagination scope |
| POST `/api/search/metadata` | `asset.read` | Read-only metadata search for paginated reviewed v3/v4 contracts; not used by embedded v1/v2 traversal |
| GET `/api/assets/{id}/original` | `asset.download` | Original media transfer; no original request during dry-run |

The metadata search is HTTP POST but performs an authorized read, not mutation. The CLI does not use privileged server-about endpoints, asset-file download alternatives, write, delete or sharing operations; do not grant their permissions. Profile metadata, history, local verify and maintenance use no network. A permission on a key never grants access to media the account is not otherwise authorized to read. Exact upstream permission names were verified from each tagged OpenAPI operation's `x-immich-permission` and corresponding controller/enum source, not inferred from a current UI label.

## Evidence and traversal

The exact-tag fixture index contains SHA-256 hashes of original synthetic payloads; the adapter test checks the fixture byte hashes against the typed manifest. Sources reviewed include the tagged [v2.0.0 album DTO](https://github.com/immich-app/immich/blob/v2.0.0/server/src/dtos/album.dto.ts), [late-v1 album DTO](https://github.com/immich-app/immich/blob/v1.143.0/server/src/dtos/album.dto.ts), [v3.0.0 search DTO](https://github.com/immich-app/immich/blob/v3.0.0/server/src/dtos/search.dto.ts) and [service](https://github.com/immich-app/immich/blob/v3.0.0/server/src/services/search.service.ts), [v3.2.0](https://github.com/immich-app/immich/blob/v3.2.0/server/src/dtos/search.dto.ts), [v3.4.1](https://github.com/immich-app/immich/blob/v3.4.1/server/src/dtos/search.dto.ts), and [v4.0.1 search service](https://github.com/immich-app/immich/blob/v4.0.1/server/src/services/search.service.ts) with its [version DTO](https://github.com/immich-app/immich/blob/v4.0.1/server/src/dtos/server.dto.ts). The original-media checksum representation is documented in the [v4.0.1 asset DTO](https://github.com/immich-app/immich/blob/v4.0.1/server/src/dtos/asset-response.dto.ts) and the [checksum algorithm enum](https://github.com/immich-app/immich/blob/v4.0.1/server/src/enum.ts).

- Public version discovery requires no API key and never uses privileged About. Successful discovery chooses one manifest entry; authenticated album listing then checks access.
- Embedded albums require the explicit assets array and count. Missing is not empty; there is no heuristic search fallback.
- Flat search uses the tagged page-token contract, and nested search uses the tagged album scope filter and opaque cursor. A null continuation is required. Repeated/nonprogressing tokens, duplicate IDs, invalid count/type/representation or mismatched album identity are incomplete.
- For paginated albums, capture exact album count/updatedAt before and after enumeration; fail closed when observed membership differs. This is not a server-side snapshot and cannot prove absence of same-count concurrent changes. Do not infer completion from a short page or the legacy search total.
- Bounds: 32 MiB JSON response, 100,000 assets per album, 1,000 pages, 250,000 combined selected memberships. A larger or inaccessible album needs an explicit future streaming/durable plan instead of a silent partial success.
- Original media is requested only through the reviewed original endpoint; the read port returns a bounded stream with explicit close. No redirect forwarding; only read-only requests are available. API key is sent to the chosen origin and only authenticated read endpoints. HTTP requires explicit trusted-network opt-in. Node refuses disabling TLS verification; use a trusted CA instead.
- HTTP 429/502/503/504 metadata retries stay in a single bounded layer; the original-transfer policy owns original retries. Authentication, malformed payload and compatibility failures are not retried or probed via alternate paths.
- The normalized remote checksum is an **opaque, algorithm-unknown metadata value**: the public response does not distinguish file-content SHA-1 from historical path-derived SHA-1. It is not proof of original bytes. the original-transfer policy distinguishes local integrity from remote verification.

An earlier unreleased rewrite journal can cause a local `STATE_SCOPE_UPGRADE_REQUIRED` refusal, independent of the server contract or API key permissions. See the [scope migration boundary](durable-transfer-state.md#earlier-unreleased-rewrite-state); do not broaden API permissions to bypass local state safeguards.

The active CLI now integrates the original transfer and scoped durable journal described in [transfer integrity](transfer-integrity.md) and [durable transfer state](durable-transfer-state.md). Other real-server tags and platform/filesystem qualification remain unverified. Version distribution does not extend the API compatibility claims.

### Album display-name edge case (v4.0.1)

The official [tagged AlbumResponseSchema](https://github.com/immich-app/immich/blob/v4.0.1/server/src/dtos/album.dto.ts) defines `albumName` as `z.string()` without a minimum length; the [tagged OpenAPI schema](https://github.com/immich-app/immich/blob/v4.0.1/open-api/immich-openapi-specs.json) requires the field as a string without `minLength`. An empty string is therefore a valid display label, not a missing field or a malformed album identity. Preserve the empty value in JSON; interactive output uses a fallback label and destination paths use the existing `unnamed--<album UUID>` convention. UUIDv4, count, timestamps, duplicate identifiers, wrong field types and control characters remain validated exactly as before. Asset original filename rules are unchanged. Regression uses synthetic labels only, not private catalog data.
