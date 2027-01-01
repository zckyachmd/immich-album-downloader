import { describe, expect, test } from "bun:test";
import { run } from "../../src/app";

describe("legacy unscoped database commands", () => {
  test("are rejected until a verified profile/job state migration exists", async () => {
    for (const args of [
      { "backup-db": "/tmp/never-created.db" },
      { "restore-db": "/tmp/never-read.db" },
      { "cleanup-db": 90 },
      { "list-backups": true },
    ]) {
      await expect(run(args as never)).resolves.toBe(2);
    }
  });
});
