/** Absolute deadline per original. Separate from metadata, header and body-idle bounds. */
export const DEFAULT_ORIGINAL_TIMEOUT_MS = 180_000;
export const MAX_METADATA_TIMEOUT_MS = 30_000;
export const HEADER_TIMEOUT_MS = 10_000;
export const BODY_IDLE_TIMEOUT_MS = 15_000;

export function requestTimeoutMs(kind: "original" | "metadata", configuredMs: number): number {
  return kind === "original" ? configuredMs : Math.min(configuredMs, MAX_METADATA_TIMEOUT_MS);
}
