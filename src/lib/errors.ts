import type { DownloadRunResult } from "./types";

export class AppError extends Error {
  code: string;
  statusCode: number;

  constructor(message: string, code = "APP_ERROR", statusCode = 500) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.statusCode = statusCode;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class ConfigurationError extends AppError {
  constructor(message: string) {
    super(message, "CONFIG_ERROR", 500);
  }
}

export class ValidationError extends AppError {
  field: string | null;

  constructor(message: string, field: string | null = null) {
    super(message, "VALIDATION_ERROR", 400);
    this.field = field;
  }
}

export class CancellationError extends AppError {
  constructor(message = "Operation was cancelled") {
    super(message, "CANCELLATION_ERROR", 130);
  }
}

export class APIError extends AppError {
  endpoint: string | null;
  retryAfterMs?: number;
  retryAfterInvalid: boolean;

  constructor(message: string, statusCode = 500, endpoint: string | null = null, retryAfterMs?: number, retryAfterInvalid = false) {
    super(message, "API_ERROR", statusCode);
    this.endpoint = endpoint;
    this.retryAfterMs = retryAfterMs;
    this.retryAfterInvalid = retryAfterInvalid;
  }
}

export class CompatibilityError extends AppError {
  constructor(message: string) { super(message, "UNSUPPORTED_IMMICH_VERSION", 4); }
}

export class IncompleteEnumerationError extends AppError {
  constructor(message: string, readonly outcome?: DownloadRunResult) { super(message, "IMMICH_INCOMPLETE", 5); }
}

export class ContractError extends AppError {
  constructor(message: string) { super(message, "IMMICH_CONTRACT_ERROR", 5); }
}

export class NetworkError extends AppError {
  originalError: unknown;

  constructor(message: string, originalError: unknown = null) {
    super(message, "NETWORK_ERROR", 503);
    this.originalError = originalError;
  }
}

export class FileSystemError extends AppError {
  path: string | null;

  constructor(message: string, path: string | null = null) {
    super(message, "FILE_SYSTEM_ERROR", 500);
    this.path = path;
  }
}

export class PathTraversalError extends AppError {
  path: string | null;

  constructor(message: string, path: string | null = null) {
    super(message, "PATH_TRAVERSAL_ERROR", 400);
    this.path = path;
  }
}

export class DatabaseError extends AppError {
  operation: string | null;

  constructor(message: string, operation: string | null = null) {
    super(message, "DATABASE_ERROR", 500);
    this.operation = operation;
  }
}

export function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    return String((err as { code?: unknown }).code);
  }
  return undefined;
}
