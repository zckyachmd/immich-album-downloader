import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";

const cli = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
const albumId = "11111111-1111-4111-8111-111111111111";
const albumName = "Synthetic issue 15";
const key = "synthetic-issue-15-key";
const pageSize = 125;

function asset(index) {
  return {
    id: "22222222-2222-4222-8222-" + String(index).padStart(12, "0"),
    originalFileName: "fixture-" + String(index).padStart(4, "0") + ".jpg",
    type: "IMAGE",
    fileCreatedAt: "2025-01-01T00:00:00.000Z",
    exifInfo: { fileSizeInByte: 4 },
  };
}

async function fixture(t, count) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), "immich-issue15-"));
  const output = path.join(root, "media");
  const albumPath = path.join(output, albumName + "--" + albumId);
  const statePath = path.join(root, "state");
  const requests = [];
  let assets = Array.from({ length: count }, (_, index) => asset(index + 1));
  let revision = "2025-01-01T00:00:00.000Z";
  const detail = () => ({ id: albumId, albumName, assetCount: assets.length, updatedAt: revision });
  const server = createServer((req, res) => {
    void (async () => {
      let body = ""; for await (const chunk of req) body += chunk;
      const json = (data, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      const url = new URL(req.url, "http://127.0.0.1");
      requests.push({ method: req.method, path: url.pathname, auth: req.headers["x-api-key"] });
      if (url.pathname === "/api/server/version") {
        assert.equal(req.headers["x-api-key"], undefined);
        return json({ major: 4, minor: 0, patch: 1, prerelease: null, featureLevel: 1 });
      }
      if (req.headers["x-api-key"] !== key) return json({ error: "denied" }, 401);
      if (url.pathname === "/api/albums") return json([detail()]);
      if (url.pathname === "/api/albums/" + albumId) return json(detail());
      if (url.pathname === "/api/search/metadata") {
        assert.equal(req.method, "POST");
        const payload = JSON.parse(body);
        assert.deepEqual(payload.filter?.albumIds?.any, [albumId]);
        const cursor = payload.cursor;
        const offset = cursor === undefined ? 0 : Number(cursor.replace(/^page-/, ""));
        assert.ok(Number.isSafeInteger(offset) && offset >= 0 && offset < assets.length);
        const items = assets.slice(offset, offset + pageSize);
        const next = offset + items.length;
        requests.at(-1).cursor = cursor ?? null;
        return json({ assets: { count: items.length, items, nextPage: null,
          nextCursor: next < assets.length ? "page-" + next : null } });
      }
      const original = url.pathname.match(/^\/api\/assets\/([^/]+)\/original$/);
      if (original && assets.some(item => item.id === original[1])) {
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": 4 });
        return res.end("test");
      }
      return json({ error: "not found" }, 404);
    })().catch(() => { if (!res.headersSent) res.statusCode = 500; res.end(); });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith("IMMICH_") && name !== "DEFAULT_OUTPUT"));
  Object.assign(env, {
    IMMICH_CONFIG_DIR: path.join(root, "config"), IMMICH_STATE_DIR: statePath,
    IMMICH_CACHE_DIR: path.join(root, "cache"), IMMICH_API_KEY: key,
    IMMICH_BASE_URL: "http://127.0.0.1:" + server.address().port,
    IMMICH_ALLOW_INSECURE_HTTP: "true", DEFAULT_OUTPUT: output,
    IMMICH_MAX_RETRIES: "0", IMMICH_CONCURRENCY: "5", CI: "true", NO_COLOR: "1",
  });
  async function invoke(...options) {
    const child = spawn(process.execPath, [cli, "download", "--album", albumId, ...options,
      "--json", "--non-interactive"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => stdout += chunk);
    child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => stderr += chunk);
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(Error("Synthetic CLI timeout")); }, 60000);
      timer.unref();
      child.once("error", reject);
      child.once("close", code => { clearTimeout(timer); resolve(code); });
    });
    assert.ok(!stdout.includes(key) && !stderr.includes(key));
    assert.equal(stdout.trim().split("\n").length, 1, stderr);
    return { code, result: JSON.parse(stdout) };
  }
  function extend(total) {
    assets = Array.from({ length: total }, (_, index) => asset(index + 1));
    revision = "2025-01-02T00:00:00.000Z";
  }
  async function job(id) {
    const base = path.join(statePath, "downloads");
    const scopes = await fs.readdir(base);
    assert.equal(scopes.length, 1);
    const db = new DatabaseSync(path.join(base, scopes[0], "transfer-journal.sqlite"), { readOnly: true });
    try {
      const row = db.prepare("SELECT status, planned_count FROM jobs WHERE id=?").get(id);
      const items = db.prepare("SELECT asset_id, status, error_code FROM items WHERE job_id=? ORDER BY asset_id").all(id);
      const proofs = db.prepare("SELECT count(*) AS n FROM proofs").get().n;
      return { row, items, proofs };
    } finally { db.close(); }
  }
  return { root, output, albumPath, statePath, requests, invoke, extend, job, assets: () => assets };
}
const originals = f => f.requests.filter(r => r.path.endsWith("/original"));
const cursors = f => f.requests.filter(r => r.path === "/api/search/metadata").map(r => r.cursor);
function assertComplete(data, count, downloaded, skipped) {
  assert.deepEqual([data.status, data.membershipCount, data.planned, data.downloaded, data.skipped,
    data.localVerified, data.failed, data.completedAlbums, data.remainingAlbums],
  ["complete", count, count, downloaded, skipped, skipped, 0, 1, 0]);
}

test("issue #15: 976 paginated originals dry-run at concurrency five has exhaustive count and no writes", async t => {
  const f = await fixture(t, 976);
  const { code, result } = await f.invoke("--dry-run");
  assert.equal(code, 0, JSON.stringify(result));
  assert.deepEqual([result.data.status, result.data.membershipCount, result.data.planned,
    result.data.downloaded, result.data.skipped, result.data.failed], ["planned", 976, 976, 0, 0, 0]);
  assert.deepEqual(cursors(f), [null, "page-125", "page-250", "page-375", "page-500", "page-625", "page-750", "page-875"]);
  assert.equal(originals(f).length, 0);
  await assert.rejects(fs.lstat(f.output), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(f.statePath, "downloads")), { code: "ENOENT" });
});

test("issue #15: 976 existing files with empty state are all inspected, reported incomplete and never overwritten", async t => {
  const f = await fixture(t, 976);
  await fs.mkdir(f.albumPath, { recursive: true });
  // Same size as the server's fixture, but no local proof. Size alone must never be trusted.
  for (const item of f.assets()) await fs.writeFile(path.join(f.albumPath, item.originalFileName), "old!");
  await assert.rejects(fs.lstat(f.statePath), { code: "ENOENT" });
  const { code, result } = await f.invoke();
  assert.equal(code, 5, JSON.stringify(result));
  assert.equal(result.reasonCode, "IMMICH_INCOMPLETE");
  assert.deepEqual([result.data.status, result.data.membershipCount, result.data.planned,
    result.data.downloaded, result.data.skipped, result.data.localVerified, result.data.failed,
    result.data.completedAlbums, result.data.remainingAlbums], ["incomplete", 976, 976, 0, 0, 0, 976, 0, 0]);
  assert.equal(originals(f).length, 0);
  assert.equal(cursors(f).length, 8);
  const { row, items, proofs } = await f.job(result.data.jobId);
  assert.equal(row.status, "incomplete");
  assert.equal(row.planned_count, 976);
  assert.equal(proofs, 0);
  assert.deepEqual(items.map(item => item.asset_id), f.assets().map(item => item.id));
  assert.ok(items.every(item => item.status === "failed" && item.error_code === "DESTINATION_EXISTS"));
  const filenames = (await fs.readdir(f.albumPath)).sort();
  assert.deepEqual(filenames, f.assets().map(item => item.originalFileName).sort());
  for (const name of filenames) assert.equal(await fs.readFile(path.join(f.albumPath, name), "utf8"), "old!");
});

test("issue #15: verified skips drain beyond five workers and later new originals still download", async t => {
  const f = await fixture(t, 12);
  const first = await f.invoke();
  assert.equal(first.code, 0, JSON.stringify(first.result));
  assertComplete(first.result.data, 12, 12, 0);
  assert.equal(originals(f).length, 12);
  const skipped = await f.invoke();
  assert.equal(skipped.code, 0, JSON.stringify(skipped.result));
  assertComplete(skipped.result.data, 12, 0, 12);
  assert.equal(originals(f).length, 12);
  const verifiedJob = await f.job(skipped.result.data.jobId);
  assert.equal(verifiedJob.row.status, "complete");
  assert.equal(verifiedJob.row.planned_count, 12);
  assert.equal(verifiedJob.items.length, 12);
  assert.ok(verifiedJob.items.every(item => item.status === "local_verified"));
  f.extend(17);
  const mixed = await f.invoke();
  assert.equal(mixed.code, 0, JSON.stringify(mixed.result));
  assertComplete(mixed.result.data, 17, 5, 12);
  assert.deepEqual(originals(f).slice(12).map(r => r.path).sort(),
    f.assets().slice(12).map(item => "/api/assets/" + item.id + "/original").sort());
  const mixedJob = await f.job(mixed.result.data.jobId);
  assert.equal(mixedJob.row.status, "complete");
  assert.equal(mixedJob.row.planned_count, 17);
  assert.equal(mixedJob.items.filter(item => item.status === "local_verified").length, 12);
  assert.equal(mixedJob.items.filter(item => item.status === "committed").length, 5);
  assert.equal(mixedJob.proofs, 17);
  const files = (await fs.readdir(f.albumPath)).sort();
  assert.deepEqual(files, f.assets().map(item => item.originalFileName).sort());
  for (const name of files) assert.equal(await fs.readFile(path.join(f.albumPath, name), "utf8"), "test");
});
