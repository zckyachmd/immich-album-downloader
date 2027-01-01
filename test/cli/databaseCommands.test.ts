import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../../src/app";

describe("legacy unscoped database commands", () => {
  test("are rejected until a verified profile/job state migration exists", async () => {
    for (const args of [
      { "backup-db": "/tmp/never-created.db" },
      { "restore-db": "/tmp/never-read.db" },
      { "cleanup-db": 90 },
      { "list-backups": true },
    ]) {
      assert.strictEqual(await run(args as never), 2);
    }
  });
});
