import { strict as assert } from "node:assert";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { TerminalInput } from "../../src/tui/input";
import { TerminalSession, terminalText } from "../../src/tui/terminal";
import { fit } from "../../src/tui/layout";

test("terminal input handles split paste and does not interpret pasted shortcuts", () => {
  const events: { key: string; text?: string }[] = [];
  const input = new TerminalInput(event => events.push(event));
  input.write(Buffer.from("\x1b[20"));
  input.write(Buffer.from("0~q\x03hello"));
  input.write(Buffer.from("\x1b[20"));
  input.write(Buffer.from("1~"));
  input.write(Buffer.from("\x1b[A"));
  input.close();
  assert.deepEqual(events, [{ key: "paste", text: "qhello" }, { key: "up" }]);
});

test("external text cannot send terminal controls and width respects wide characters", () => {
  assert.equal(terminalText("a\x1b[2Jb\u202ec"), "abc");
  assert.equal(fit("日本語", 5), "日本 ");
});

test("terminal session restores raw mode and alternate screen", () => {
  const input = new PassThrough() as PassThrough & NodeJS.ReadStream;
  const output = new PassThrough() as PassThrough & NodeJS.WriteStream;
  Object.assign(input, { isTTY: true, isRaw: false, setRawMode(mode: boolean) { this.isRaw = mode; return this; } });
  Object.assign(output, { isTTY: true, columns: 80, rows: 24 });
  let written = "";
  output.on("data", chunk => { written += chunk.toString(); });
  const terminal = new TerminalSession(input, output);
  terminal.open();
  assert.equal(input.isRaw, true);
  terminal.draw(["hello", "unchanged"]);
  assert.match(written, /\x1b\[\?1049h/);
  written = "";
  terminal.draw(["changed", "unchanged"]);
  assert.match(written, /changed/);
  assert.doesNotMatch(written, /unchanged|\x1b\[2J/);
  terminal.close();
  terminal.close();
  assert.equal(input.isRaw, false);
  assert.match(written, /\x1b\[\?1049l/);
});

test("terminal labels redact secrets without changing the source value", async () => {
  const { setDisplaySecrets } = await import("../../src/tui/layout");
  const value = "album synthetic-secret-value photo";
  setDisplaySecrets(["synthetic-secret-value"]);
  assert.equal(fit(value, 40).trim(), "album *** photo");
  assert.equal(value, "album synthetic-secret-value photo");
  setDisplaySecrets([]);
});
