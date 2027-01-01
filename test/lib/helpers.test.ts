import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeName,
  validatePathWithinBase,
  expandPath,
  calculateFileHash,
  formatFileSize,
  formatDuration,
} from "../../src/lib/helpers";
import { PathTraversalError } from "../../src/lib/errors";
import path from "path";
import os from "os";
import fs from "fs";
import crypto from "crypto";

describe("helpers", () => {
  describe("sanitizeName", () => {
    test("should sanitize invalid characters", () => {
      assert.strictEqual(sanitizeName("test/file\\name"), "test-file-name");
      // Note: * is replaced with empty string, not dash
      assert.strictEqual(sanitizeName("test?name*"), "test-name");
    });

    test("should remove path traversal attempts", () => {
      assert.strictEqual(sanitizeName("../../../etc/passwd"), "etc-passwd");
      assert.strictEqual(sanitizeName("..test.."), "test");
    });

    test("should handle empty or invalid input", () => {
      assert.strictEqual(sanitizeName(""), "unnamed");
      assert.strictEqual(sanitizeName(null), "unnamed");
      assert.strictEqual(sanitizeName(undefined), "unnamed");
    });

    test("should limit length to 255 characters", () => {
      const longName = "a".repeat(300);
      const result = sanitizeName(longName);
      assert.ok((result.length) <= 255);
    });

    test("should remove leading/trailing dashes", () => {
      assert.strictEqual(sanitizeName("---test---"), "test");
      assert.strictEqual(sanitizeName("-test-"), "test");
    });

    test("should handle special characters", () => {
      assert.strictEqual(sanitizeName('test%name:with|chars"<>'), "test-name-with-chars");
    });

    test("should collapse multiple dashes", () => {
      assert.strictEqual(sanitizeName("test---name"), "test-name");
    });
  });

  describe("validatePathWithinBase", () => {
    const baseDir = path.join(os.tmpdir(), "immich-contained-base");

    test("should allow valid paths within base", () => {
      const validPath = path.join(baseDir, "subdir", "file.txt");
      const result = validatePathWithinBase(validPath, baseDir);
      assert.strictEqual(result, path.resolve(validPath));
    });

    test("should throw PathTraversalError for paths outside base", () => {
      const outsidePath = path.join(os.tmpdir(), "immich-outside-base", "fixture.txt");
      assert.throws(() => {
        validatePathWithinBase(outsidePath, baseDir);
      }, PathTraversalError);
    });

    test("should allow base directory itself", () => {
      const result = validatePathWithinBase(baseDir, baseDir);
      assert.strictEqual(result, path.resolve(baseDir));
    });

    test("should handle relative paths correctly", () => {
      const validPath = path.join(baseDir, "test", "file.txt");
      const result = validatePathWithinBase(validPath, baseDir);
      assert.strictEqual(result, path.resolve(validPath));
    });
  });

  describe("expandPath", () => {
    let testDir;

    beforeEach(() => {
      testDir = path.join(os.tmpdir(), "immich-test-" + Date.now());
    });

    afterEach(() => {
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    });

    test("should expand path with ~ to home directory", () => {
      const result = expandPath("~/test-dir");
      assert.ok((result).includes(os.homedir()));
      assert.strictEqual(fs.existsSync(result), true);
    });

    test("should resolve relative paths", () => {
      const result = expandPath("./test-dir");
      assert.strictEqual(path.isAbsolute(result), true);
      assert.strictEqual(fs.existsSync(result), true);
    });

    test("should create directory if it does not exist", () => {
      const newDir = path.join(testDir, "new-subdir");
      const result = expandPath(newDir);
      assert.strictEqual(fs.existsSync(result), true);
      assert.strictEqual(fs.statSync(result).isDirectory(), true);
    });

    test("should normalize path", () => {
      const result = expandPath(testDir + "/../test-dir");
      assert.ok(!(result).includes(".."));
    });
  });

  describe("calculateFileHash", () => {
    let testFile;

    beforeEach(() => {
      testFile = path.join(os.tmpdir(), "test-file-" + Date.now() + ".txt");
      fs.writeFileSync(testFile, "test content");
    });

    afterEach(() => {
      if (fs.existsSync(testFile)) {
        fs.unlinkSync(testFile);
      }
    });

    test("should calculate SHA1 hash of file", async () => {
      const hash = await calculateFileHash(testFile);
      assert.ok(hash);
      assert.strictEqual(typeof hash, "string");
      assert.strictEqual(hash.length, 40); // SHA1 hex is 40 chars
    });

    test("should reject when file does not exist", async () => {
      await assert.rejects(calculateFileHash("/nonexistent/file.txt"));
    });

    test("should produce consistent hash for same content", async () => {
      const hash1 = await calculateFileHash(testFile);
      const hash2 = await calculateFileHash(testFile);
      assert.strictEqual(hash1, hash2);
    });
  });

  describe("formatFileSize", () => {
    test("should format bytes correctly", () => {
      assert.strictEqual(formatFileSize(0), "0 B");
      assert.strictEqual(formatFileSize(1024), "1.0 KB");
      assert.strictEqual(formatFileSize(1024 * 1024), "1.0 MB");
      assert.strictEqual(formatFileSize(1024 * 1024 * 1024), "1.0 GB");
    });

    test("should handle edge cases", () => {
      assert.strictEqual(formatFileSize(Infinity), "Unknown");
      assert.strictEqual(formatFileSize(NaN), "Unknown");
    });

    test("should format decimal sizes correctly", () => {
      assert.strictEqual(formatFileSize(1536), "1.5 KB");
      assert.strictEqual(formatFileSize(2560), "2.5 KB");
    });

    test("should handle large sizes", () => {
      assert.strictEqual(formatFileSize(1024 * 1024 * 1024 * 1024), "1.0 TB");
    });
  });

  describe("formatDuration", () => {
    test("should format seconds correctly", () => {
      assert.strictEqual(formatDuration(0), "0s");
      assert.strictEqual(formatDuration(5000), "5s");
      assert.strictEqual(formatDuration(30000), "30s");
    });

    test("should format minutes correctly", () => {
      assert.strictEqual(formatDuration(60000), "1m 0s");
      assert.strictEqual(formatDuration(90000), "1m 30s");
      assert.strictEqual(formatDuration(120000), "2m 0s");
    });

    test("should format hours correctly", () => {
      assert.strictEqual(formatDuration(3600000), "1h 0m 0s");
      assert.strictEqual(formatDuration(3665000), "1h 1m 5s");
    });

    test("should format days correctly", () => {
      assert.strictEqual(formatDuration(86400000), "1d 0h 0m");
      assert.strictEqual(formatDuration(90000000), "1d 1h 0m");
    });

    test("should handle edge cases", () => {
      assert.strictEqual(formatDuration(Infinity), "Unknown");
      assert.strictEqual(formatDuration(NaN), "Unknown");
      assert.strictEqual(formatDuration(-1000), "Unknown");
    });
  });
});
