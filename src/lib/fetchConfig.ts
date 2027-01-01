import { ConfigurationError } from "./errors";

export function getFetchOptions(
  additionalOptions: RequestInit = {},
  sslVerify = true
): RequestInit {
  if (sslVerify) return additionalOptions;
  throw new ConfigurationError("Disabling TLS verification is unsupported on Node; use a trusted CA.");
}
