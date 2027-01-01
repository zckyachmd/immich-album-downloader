import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { log, resetProgressTracking, logProgress } from "../../src/lib/logger";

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
