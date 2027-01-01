import { ConfigurationError } from "./errors";

export function getFetchOptions(
  additionalOptions: RequestInit = {},
  sslVerify = true
): RequestInit {
  if (sslVerify) return additionalOptions;
  if (typeof Bun === "undefined") {
    throw new ConfigurationError("Disabling TLS verification is unsupported on Node; use a trusted CA.");
  }
  return {
    ...additionalOptions,
    tls: { rejectUnauthorized: false },
  } as RequestInit;
}
