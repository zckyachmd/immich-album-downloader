import { CompatibilityError, ContractError } from "../../lib/errors";

export type ContractFamily = "embedded" | "flat-page" | "nested-cursor";
export interface ContractManifestEntry {
  readonly tag: string;
  readonly family: ContractFamily;
  readonly target: "primary" | "legacy";
  readonly status: "fixture-tested";
  readonly fixtureSha256: string;
  readonly source: string;
  readonly albumList: "/albums";
  readonly albumDetail: "/albums/{id}";
  readonly original: "/assets/{id}/original";
  readonly permission: readonly string[];
}

const fixtureHashes: Readonly<Record<string, string>> = {
  "v1.143.0": "7951cb607f3b291fd15497ae416747068d1124a0fff8bc9544a2ed143dd0adca",
  "v2.0.0": "1543c84ea1927326636aea27760e2e0a53ebdeabe4684c1a0f4f775d6f29bda3",
  "v3.0.0": "491cb6971d2a62a2f8bdb966ef12dd3bd8a02dbddc1fa4c60a16385a427c6bb1",
  "v3.2.0": "366b835083ceae0543159af72096947b76cc5812b0a8bb5f966aeee209b785e8",
  "v3.4.1": "de79a4d5c5be32042ed54802e03d3d5c17919ab448799b100baaf06bd6139330",
  "v4.0.0": "84e28c14a534cecfcdc41b78b71df27a96e1e4400cff351af05fd19b96e7c614",
  "v4.0.1": "7ce55545bedc67176a5b88efaa4953a5938b5d5e5b599979dbe3aee63b481e4d",
};

const entry = (tag: string, family: ContractFamily, target: "primary" | "legacy" = "primary"): ContractManifestEntry => ({
  tag, family, target, status: "fixture-tested", fixtureSha256: fixtureHashes[tag],
  source: `https://github.com/immich-app/immich/tree/${tag}/server/src`,
  albumList: "/albums", albumDetail: "/albums/{id}", original: "/assets/{id}/original",
  permission: family === "embedded" ? ["album.read", "asset.download"] : ["album.read", "asset.read", "asset.download"],
});

/** Exact source-reviewed boundaries, not ranges or a real-server certification claim. */
export const contractManifest: readonly ContractManifestEntry[] = [
  entry("v1.143.0", "embedded", "legacy"),
  entry("v2.0.0", "embedded"),
  entry("v3.0.0", "flat-page"),
  entry("v3.2.0", "nested-cursor"),
  entry("v3.4.1", "nested-cursor"),
  entry("v4.0.0", "nested-cursor"),
  entry("v4.0.1", "nested-cursor"),
];

export interface ServerInfo {
  readonly version: string;
  readonly featureLevel?: number;
  readonly contract: ContractManifestEntry;
}

export function resolveVersion(value: unknown): ServerInfo {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ContractError("Invalid public version response.");
  const v = value as Record<string, unknown>;
  const valid = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
  if (!valid(v.major) || !valid(v.minor) || !valid(v.patch)) throw new ContractError("Invalid public version numbers.");
  const version = `v${v.major}.${v.minor}.${v.patch}`;
  const contract = contractManifest.find((item) => item.tag === version);
  if (!contract || typeof v.prerelease === "number") {
    throw new CompatibilityError(`Immich ${version}${typeof v.prerelease === "number" ? "-prerelease" : ""} is not an exact reviewed contract. Reviewed versions: ${contractManifest.map((x) => x.tag).join(", ")}.`);
  }
  if (v.major >= 3 && v.prerelease !== null) throw new ContractError("Invalid prerelease marker.");
  if (v.major < 3 && v.prerelease !== undefined && v.prerelease !== null) throw new ContractError("Unexpected prerelease marker.");
  if (v.major >= 4 && !valid(v.featureLevel)) throw new ContractError("Missing or invalid feature level.");
  return { version, contract, ...(valid(v.featureLevel) ? { featureLevel: v.featureLevel } : {}) };
}
