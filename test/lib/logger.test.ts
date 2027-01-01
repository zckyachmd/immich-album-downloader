import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { log, resetProgressTracking, logProgress, sanitizeForLogging, configureLogging } from "../../src/lib/logger";

describe("logger", () => {
  let originalConsoleLog;
  let consoleLogSpy;

  beforeEach(() => {
    // Mock console.log
    originalConsoleLog = console.log;
    consoleLogSpy = mock.fn();
    console.log = consoleLogSpy;
  });

  afterEach(() => {
    // Restore console.log
    console.log = originalConsoleLog;
    if (consoleLogSpy.mock.resetCalls) {
      consoleLogSpy.mock.resetCalls();
    }
  });

  test("should log messages with correct format", () => {
    log("Test message", "info");

    assert.ok(consoleLogSpy.mock.callCount() > 0);
    const logCall = consoleLogSpy.mock.calls[0].arguments[0];
    assert.ok((logCall).includes("Test message"));
  });

  test("should handle different log levels", () => {
    log("Info message", "info");
    log("Warning message", "warn");
    log("Error message", "error");

    assert.strictEqual(consoleLogSpy.mock.callCount(), 3);
  });

  test("should handle array messages", () => {
    log(["Message 1", "Message 2"], "info");

    assert.ok(consoleLogSpy.mock.callCount() > 0);
  });

  test("should reset progress tracking", () => {
    // Should not throw
    assert.doesNotThrow(() => resetProgressTracking());
  });

  test("should handle logProgress with valid stats", () => {
    resetProgressTracking();

    // Should not throw
    assert.doesNotThrow(() => {
      logProgress(5, 10, {
        downloaded: 3,
        skipped: 1,
        failed: 1,
        downloadedBytes: 1024 * 1024,
        totalBytes: 2 * 1024 * 1024,
      });
    });
  });

  test("should handle logProgress with zero total", () => {
    // Should not throw and should return early
    assert.doesNotThrow(() => {
      logProgress(5, 0);
    });
  });

  test("should handle verbose option", () => {
    log("Verbose message", "info", { verbose: true });

    assert.ok(consoleLogSpy.mock.callCount() > 0);
  });

  test("should handle silent option", () => {
    log("Silent message", "info", { silent: true });

    // Should not print to console for non-important levels
    // But error/warn/info are important levels, so they still print
    // Let's test with a debug level
    consoleLogSpy.mock.resetCalls();
    log("Debug message", "debug", { silent: true });
    assert.ok(consoleLogSpy.mock.callCount() === 0);
  });

  test("should handle logProgress with speed calculation", () => {
    resetProgressTracking();

    // First call - initialize
    logProgress(1, 10, {
      downloaded: 1,
      downloadedBytes: 1024 * 1024, // 1 MB
      totalBytes: 10 * 1024 * 1024, // 10 MB
    });

    // Wait a bit to simulate time passing
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    return wait(200).then(() => {
      // Second call - should calculate speed
      assert.doesNotThrow(() => {
        logProgress(2, 10, {
          downloaded: 2,
          downloadedBytes: 2 * 1024 * 1024, // 2 MB
          totalBytes: 10 * 1024 * 1024,
        });
      });
    });
  });

  test("should handle logProgress with ETA calculation", () => {
    resetProgressTracking();

    // Simulate progress with speed
    logProgress(1, 10, {
      downloaded: 1,
      downloadedBytes: 1024 * 1024,
      totalBytes: 10 * 1024 * 1024,
    });

    return new Promise((resolve) => {
      setTimeout(() => {
        assert.doesNotThrow(() => {
          logProgress(5, 10, {
            downloaded: 5,
            downloadedBytes: 5 * 1024 * 1024,
            totalBytes: 10 * 1024 * 1024,
          });
        });
        resolve();
      }, 200);
    });
  });

  test("should handle logProgress edge cases", () => {
    resetProgressTracking();

    // Test with current > total
    assert.doesNotThrow(() => {
      logProgress(15, 10, { downloaded: 10 });
    });

    // Test with no stats
    assert.doesNotThrow(() => {
      logProgress(5, 10);
    });
  });
});


test("terminal controls are removed and credential assignments stay redacted", () => {
  configureLogging({ secrets: ["synthetic-active-credential"] });
  try {
    const message = "status \u001b[31mready\u001b[0m \u001b]0;title\u0007 done\n" +
      "https://example.test/?api_key=synthetic-query-key&view=1 IMMICH_API_KEY=synthetic-env-key " +
      "x-api-key: synthetic-header-key password='synthetic value' token=synthetic-token " +
      "synthetic-active-credential\nAuthorization: Bearer synthetic-bearer";
    const result = sanitizeForLogging(message);
    for (const secret of ["synthetic-query-key", "synthetic-env-key", "synthetic-header-key", "synthetic value", "synthetic-token", "synthetic-active-credential", "synthetic-bearer"]) assert.ok(!result.includes(secret));
    assert.ok(result.includes("status ready  done"));
    assert.ok(result.includes("?api_key=***&view=1"));
    assert.ok(result.includes("Authorization") || result.includes("authorization: ***"));
    assert.ok(!result.includes("\u001b"));
    assert.equal(sanitizeForLogging("prefix \u001b]0;unfinished title"), "prefix ");
    assert.ok(!sanitizeForLogging("synthetic-active-\u001b[0mcredential").includes("synthetic-active-credential"));
  } finally { configureLogging({ secrets: [] }); }
});

test("long ordinary diagnostics have bounded output and preserve redaction", () => {
  const message = "status summary ready; ".repeat(8000) + " password=synthetic-long-secret";
  const sanitized = sanitizeForLogging(message);
  assert.ok(sanitized.length <= 65550);
  assert.ok(sanitized.endsWith(" [truncated]"));
  assert.ok(!sanitized.includes("synthetic-long-secret"));
  assert.ok(sanitizeForLogging("İ normal text token=synthetic-unicode-secret").includes("token=***"));
});
