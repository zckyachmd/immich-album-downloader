import { describe, test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { cancellationToken } from "../../src/lib/cancellation";

describe("cancellation", () => {
  beforeEach(() => {
    // Reset cancellation token before each test
    cancellationToken.cancelled = false;
    cancellationToken.reason = null;
    cancellationToken.listeners = [];
  });

  describe("CancellationToken", () => {
    test("should initialize as not cancelled", () => {
      assert.strictEqual(cancellationToken.isCancelled(), false);
      assert.strictEqual(cancellationToken.reason, null);
    });

    test("should cancel with reason", () => {
      cancellationToken.cancel("Test cancellation");
      assert.strictEqual(cancellationToken.isCancelled(), true);
      assert.strictEqual(cancellationToken.reason, "Test cancellation");
    });

    test("should cancel with default reason", () => {
      cancellationToken.cancel();
      assert.strictEqual(cancellationToken.isCancelled(), true);
      assert.strictEqual(cancellationToken.reason, "User requested cancellation");
    });

    test("should not cancel twice", () => {
      cancellationToken.cancel("First");
      const firstReason = cancellationToken.reason;
      cancellationToken.cancel("Second");
      assert.strictEqual(cancellationToken.reason, firstReason);
    });

    test("should throw error when cancelled", () => {
      cancellationToken.cancel("Test cancellation");
      assert.throws(() => {
        cancellationToken.throwIfCancelled();
      }, /Test cancellation/);
    });

    test("should throw CancellationError when cancelled", () => {
      cancellationToken.cancel("Test cancellation");
      try {
        cancellationToken.throwIfCancelled();
        assert.strictEqual(true, false); // Should not reach here
      } catch (error) {
        assert.strictEqual(error.name, "CancellationError");
        assert.strictEqual(error.message, "Test cancellation");
      }
    });

    test("should throw with default message when cancelled without reason", () => {
      cancellationToken.cancel();
      try {
        cancellationToken.throwIfCancelled();
        assert.strictEqual(true, false);
      } catch (error) {
        assert.strictEqual(error.name, "CancellationError");
        assert.strictEqual(error.message, "User requested cancellation");
      }
    });

    test("should not throw when not cancelled", () => {
      assert.doesNotThrow(() => {
        cancellationToken.throwIfCancelled();
      });
    });

    test("should register and call listeners on cancel", () => {
      const listener1 = mock.fn();
      const listener2 = mock.fn();

      cancellationToken.onCancel(listener1);
      cancellationToken.onCancel(listener2);

      cancellationToken.cancel("Test");

      assert.ok(listener1.mock.calls.some(call => { try { assert.deepStrictEqual(call.arguments, ["Test"]); return true; } catch { return false; } }));
      assert.ok(listener2.mock.calls.some(call => { try { assert.deepStrictEqual(call.arguments, ["Test"]); return true; } catch { return false; } }));
    });

    test("should allow unsubscribing from listeners", () => {
      const listener1 = mock.fn();
      const listener2 = mock.fn();

      const unsubscribe1 = cancellationToken.onCancel(listener1);
      cancellationToken.onCancel(listener2);

      unsubscribe1();
      cancellationToken.cancel("Test");

      assert.ok(listener1.mock.callCount() === 0);
      assert.ok(listener2.mock.calls.some(call => { try { assert.deepStrictEqual(call.arguments, ["Test"]); return true; } catch { return false; } }));
    });

    test("should handle multiple unsubscribe calls", () => {
      const listener = mock.fn();
      const unsubscribe = cancellationToken.onCancel(listener);

      unsubscribe();
      unsubscribe(); // Call again, should not error

      cancellationToken.cancel("Test");
      assert.ok(listener.mock.callCount() === 0);
    });
  });
});
