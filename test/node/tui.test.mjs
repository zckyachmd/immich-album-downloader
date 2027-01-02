import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, fork, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
const worker = fileURLToPath(new URL("../../dist/tui-worker.js", import.meta.url));
const project = fileURLToPath(new URL("../../", import.meta.url));
const album = "11111111-1111-4111-8111-111111111111";
const key = "synthetic-tui-key";

function invoke(command, args, env, cwd) {
  return new Promise((resolve, reject) => {
    const process = spawn(command, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    process.stdout.on("data", chunk => output += chunk);
    process.stderr.on("data", chunk => output += chunk);
    process.on("error", reject);
    process.on("close", code => resolve({ code, output }));
  });
}

function runWorker(request, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = fork(worker, [], { env, cwd, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    let response;
    let output = "";
    child.stdout.on("data", chunk => output += chunk);
    child.stderr.on("data", chunk => output += chunk);
    child.on("message", value => { if (value.type === "result" || value.type === "error") response = value; });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0 || !response) reject(new Error(`Worker failed ${code}: ${output}`));
      else resolve({ response, output });
    });
    child.send(request);
  });
}

test("TUI preview checks local proofs and rejects membership changed after confirmation", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "iad-tui-worker-")));
  const contract = JSON.parse(fs.readFileSync(new URL("../contract/fixtures/immich/v2.0.0/responses.json", import.meta.url), "utf8"));
  const server = createServer((req, res) => {
    const json = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.url === "/api/server/version") return json(contract.version);
    if (req.headers["x-api-key"] !== key) return json({}, 401);
    if (req.url === "/api/albums") return json(contract.listing);
    if (req.url.startsWith("/api/albums/")) return json(contract.detail);
    if (req.url.startsWith("/api/assets/") && req.url.endsWith("/original")) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "4" });
      return res.end("test");
    }
    return json({}, 404);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith("IMMICH_") && name !== "DEFAULT_OUTPUT"));
  Object.assign(env, {
    IMMICH_CONFIG_DIR: path.join(root, "config"), IMMICH_STATE_DIR: path.join(root, "state"),
    IMMICH_CACHE_DIR: path.join(root, "cache"), IMMICH_ALLOW_INSECURE_HTTP: "true",
  });
  const output = path.join(root, "media");
  const added = await invoke(process.execPath, [cli, "profile", "add", "home", "--base-url",
    `http://127.0.0.1:${server.address().port}`, "--output", output, "--json", "--non-interactive"], env, root);
  assert.equal(added.code, 0, added.output);
  const base = { profile: "home", key, albums: [album] };
  let otherRequests = 0;
  const other = createServer((_req, res) => { otherRequests++; res.writeHead(500); res.end(); });
  await new Promise(resolve => other.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => other.close(resolve)));
  const crossOrigin = await runWorker({ ...base, operation: "preview", baseUrl: `http://127.0.0.1:${other.address().port}` }, env, root);
  assert.equal(crossOrigin.response.type, "error");
  assert.equal(crossOrigin.response.code, "STATE_PLAN_CHANGED");
  assert.equal(otherRequests, 0);
  const conflictingCredential = await runWorker({ ...base, operation: "preview" }, { ...env, IMMICH_API_KEY: "another-synthetic-key" }, root);
  assert.equal(conflictingCredential.response.type, "error");
  assert.equal(conflictingCredential.response.code, "CONFIG_ERROR");
  const preview = await runWorker({ ...base, operation: "preview" }, env, root);
  assert.equal(preview.response.type, "result");
  assert.deepEqual([preview.response.data.planned, preview.response.data.newFiles, preview.response.data.verified, preview.response.data.conflicts], [2, 2, 0, 0]);
  assert.equal(fs.existsSync(output), false);
  assert.equal(fs.existsSync(path.join(root, "state", "downloads")), false);
  contract.detail.assets[0].originalFileName = "changed.jpg";
  const changed = await runWorker({ ...base, operation: "download", fingerprint: preview.response.data.fingerprint }, env, root);
  assert.equal(changed.response.type, "error");
  assert.equal(changed.response.code, "STATE_PLAN_CHANGED");
  assert.equal(fs.existsSync(output), false);
  contract.detail.assets[0].originalFileName = "fixture-1.jpg";
  const download = await runWorker({ ...base, operation: "download", fingerprint: preview.response.data.fingerprint }, env, root);
  assert.equal(download.response.type, "result", JSON.stringify(download.response));
  assert.equal(download.response.data.downloaded, 2);
  assert.ok(!download.output.includes(key));
  const repeat = await runWorker({ ...base, operation: "preview" }, env, root);
  assert.deepEqual([repeat.response.data.newFiles, repeat.response.data.verified, repeat.response.data.conflicts], [0, 2, 0]);
  const albumDirectory = fs.readdirSync(output).find(name => name !== ".immich-state");
  fs.writeFileSync(path.join(output, albumDirectory, "fixture-1.jpg"), "oops");
  const conflict = await runWorker({ ...base, operation: "preview" }, env, root);
  assert.deepEqual([conflict.response.data.verified, conflict.response.data.conflicts], [1, 1]);
  const conflictRun = await runWorker({ ...base, operation: "download", fingerprint: conflict.response.data.fingerprint }, env, root);
  assert.equal(conflictRun.response.type, "error");
  assert.equal(fs.readFileSync(path.join(output, albumDirectory, "fixture-1.jpg"), "utf8"), "oops");
  const verify = await runWorker({ ...base, operation: "verify" }, env, root);
  assert.equal(verify.response.type, "error");
  assert.equal(verify.response.data.changed, 1);
});

test("TUI setup, session key, selection, transfer and verify through a terminal", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py")], process.env, project);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /EXIT 0 key_leaked False/);
});

test("TUI can cancel and resume a transfer in the same session", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--cancel"], process.env, project);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /EXIT 0 key_leaked False/);
});

test("private CA is scoped to the worker and hostname verification remains active", {
  skip: spawnSync("openssl", ["version"]).status !== 0,
}, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "iad-tui-ca-")));
  const cert = path.join(root, "ca.pem");
  const privateKey = path.join(root, "key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", privateKey, "-out", cert, "-days", "1", "-subj", "/CN=test-ca",
    "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:TRUE"], { stdio: "ignore" });
  const contract = JSON.parse(fs.readFileSync(new URL("../contract/fixtures/immich/v2.0.0/responses.json", import.meta.url), "utf8"));
  const server = createHttpsServer({ key: fs.readFileSync(privateKey), cert: fs.readFileSync(cert) }, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/api/server/version" ? contract.version : contract.listing));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith("IMMICH_") && !["DEFAULT_OUTPUT", "NODE_EXTRA_CA_CERTS", "NODE_OPTIONS"].includes(name)));
  env.NODE_OPTIONS = "--dns-result-order=ipv4first";
  const base = { operation: "validate", profile: "", key, output: path.join(root, "media") };
  const rejected = await runWorker({ ...base, baseUrl: `https://127.0.0.1:${server.address().port}` }, env, root);
  assert.equal(rejected.response.type, "error");
  const trusted = await runWorker({ ...base, baseUrl: `https://127.0.0.1:${server.address().port}` }, { ...env, NODE_EXTRA_CA_CERTS: cert }, root);
  assert.equal(trusted.response.type, "result", JSON.stringify(trusted.response));
  const wrongHost = await runWorker({ ...base, baseUrl: `https://localhost:${server.address().port}` }, { ...env, NODE_EXTRA_CA_CERTS: cert }, root);
  assert.equal(wrongHost.response.type, "error");
});

test("TUI main workflow fits a 40-column terminal", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--narrow"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("interrupted job resumes after the TUI is restarted", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--restart"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("private CA can be configured in setup and used for downloads", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0 || spawnSync("openssl", ["version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--ca"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("color focus and resizing keep the workflow usable", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--color", "--resize"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("explicit TUI requires a terminal and preserves JSON error output", async () => {
  const result = await invoke(process.execPath, [cli, "tui", "--json", "--non-interactive"], process.env, project);
  assert.equal(result.code, 2);
  const response = JSON.parse(result.output);
  assert.equal(response.command, "tui");
  assert.equal(response.reasonCode, "CONFIG_ERROR");
});

test("SIGTERM restores terminal modes and the interrupted job can resume", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--signal"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("DEFAULT_OUTPUT supplies the initial TUI destination", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--default-output"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("Indonesian setup, download and verification are usable", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--indonesian"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("folder browser can create and select a destination", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--browse"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("focused setup fields remain reachable in a 40 by 12 terminal", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--short"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("search can be cleared without losing the album selection", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--search"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("transfer settings and profile destination can be changed through the TUI", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--settings", "--edit-profile"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("Ctrl+A selects search results while the search field is active", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--ctrl-a"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("server-echoed credentials never appear in terminal labels or progress", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--secret-echo"], process.env, project);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /key_leaked False/);
});

test("saved profile history and verification remain available when the server is offline", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--offline"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

for (const [name, option] of [
  ["process-group SIGINT preserves the interrupted job", "--group-signal"],
  ["folder browser rejects a symlink destination", "--symlink"],
]) {
  test(name, {
    skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
    timeout: 60000,
  }, async () => {
    const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), option], process.env, project);
    assert.equal(result.code, 0, result.output);
  });
}

test("group SIGINT during partial bytes preserves an exact resumable job", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--group-signal", "--partial"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("profile switch never sends an environment key to a different origin", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-cross-profile.py")], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("long duplicate labels and hidden selections remain visible at 40 by 12", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-duplicates.py"), "--short"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("removing the active saved key returns to login and clears the session", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--remove-key"], process.env, project);
  assert.equal(result.code, 0, result.output);
});

test("cancellation before job creation never offers an unrelated older job", {
  skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0,
  timeout: 60000,
}, async () => {
  const result = await invoke("python3", [path.join(project, "test/fixtures/tui-workflow.py"), "--cancel", "--old-job"], process.env, project);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /PASS no unrelated job offered/);
});
