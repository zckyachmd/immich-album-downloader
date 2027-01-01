import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  AppError,
  ConfigurationError,
  ValidationError,
  APIError,
  NetworkError,
  PathTraversalError,
  FileSystemError,
  DatabaseError,
} from "../../src/lib/errors";

describe("Custom Errors", () => {
  test("AppError should have correct properties", () => {
    const error = new AppError("Test message", "TEST_CODE", 400);
    assert.strictEqual(error.message, "Test message");
    assert.strictEqual(error.code, "TEST_CODE");
    assert.strictEqual(error.statusCode, 400);
    assert.strictEqual(error.name, "AppError");
  });

  test("AppError should use default values", () => {
    const error = new AppError("Test message");
    assert.strictEqual(error.code, "APP_ERROR");
    assert.strictEqual(error.statusCode, 500);
  });

  test("ConfigurationError should have correct defaults", () => {
    const error = new ConfigurationError("Config error");
    assert.strictEqual(error.message, "Config error");
    assert.strictEqual(error.code, "CONFIG_ERROR");
    assert.strictEqual(error.statusCode, 500);
  });

  test("ValidationError should include field", () => {
    const error = new ValidationError("Invalid input", "username");
    assert.strictEqual(error.message, "Invalid input");
    assert.strictEqual(error.field, "username");
    assert.strictEqual(error.code, "VALIDATION_ERROR");
    assert.strictEqual(error.statusCode, 400);
  });

  test("ValidationError should work without field", () => {
    const error = new ValidationError("Invalid input");
    assert.strictEqual(error.field, null);
  });

  test("APIError should include endpoint", () => {
    const error = new APIError("API failed", 404, "/api/test");
    assert.strictEqual(error.message, "API failed");
    assert.strictEqual(error.statusCode, 404);
    assert.strictEqual(error.endpoint, "/api/test");
  });

  test("APIError should work without endpoint", () => {
    const error = new APIError("API failed", 500);
    assert.strictEqual(error.endpoint, null);
  });

  test("NetworkError should include original error", () => {
    const originalError = new Error("Network timeout");
    const error = new NetworkError("Connection failed", originalError);
    assert.strictEqual(error.message, "Connection failed");
    assert.strictEqual(error.originalError, originalError);
    assert.strictEqual(error.statusCode, 503);
  });

  test("NetworkError should work without original error", () => {
    const error = new NetworkError("Connection failed");
    assert.strictEqual(error.originalError, null);
  });

  test("PathTraversalError should include path", () => {
    const error = new PathTraversalError("Path traversal detected", "/etc/passwd");
    assert.strictEqual(error.message, "Path traversal detected");
    assert.strictEqual(error.path, "/etc/passwd");
    assert.strictEqual(error.code, "PATH_TRAVERSAL_ERROR");
    assert.strictEqual(error.statusCode, 400);
  });

  test("PathTraversalError should work without path", () => {
    const error = new PathTraversalError("Path traversal detected");
    assert.strictEqual(error.path, null);
  });

  test("FileSystemError should include path", () => {
    const error = new FileSystemError("File operation failed", "/path/to/file");
    assert.strictEqual(error.message, "File operation failed");
    assert.strictEqual(error.path, "/path/to/file");
    assert.strictEqual(error.code, "FILE_SYSTEM_ERROR");
    assert.strictEqual(error.statusCode, 500);
  });

  test("FileSystemError should work without path", () => {
    const error = new FileSystemError("File operation failed");
    assert.strictEqual(error.path, null);
  });

  test("DatabaseError should include operation", () => {
    const error = new DatabaseError("Database operation failed", "query");
    assert.strictEqual(error.message, "Database operation failed");
    assert.strictEqual(error.operation, "query");
    assert.strictEqual(error.code, "DATABASE_ERROR");
    assert.strictEqual(error.statusCode, 500);
  });

  test("DatabaseError should work without operation", () => {
    const error = new DatabaseError("Database operation failed");
    assert.strictEqual(error.operation, null);
  });
});
