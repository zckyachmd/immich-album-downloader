import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { ConfigurationError } from "../../src/lib/errors";
import { getFetchOptions } from "../../src/lib/fetchConfig";

describe("fetchConfig", () => {
  test("should return fetch options", () => {
    const options = getFetchOptions({
      headers: { "x-api-key": "test" },
    });

    assert.deepStrictEqual(options.headers, { "x-api-key": "test" });
  });

  test("refuses disabling TLS verification", () => {
    assert.throws(() => getFetchOptions({}, false), ConfigurationError);
  });

  test("should handle empty options", () => {
    const options = getFetchOptions();

    assert.strictEqual(options.headers, undefined);
  });
});
