import { StringDecoder } from "node:string_decoder";
import { terminalText } from "./terminal";

export interface InputEvent {
  key: string;
  text?: string;
}

/** Decode a terminal byte stream, including paste sequences split across chunks. */
export class TerminalInput {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private paste = false;
  private pasteText = "";
  private escapeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly receive: (event: InputEvent) => void) {}

  write(data: Buffer): void {
    if (this.escapeTimer) clearTimeout(this.escapeTimer);
    this.escapeTimer = undefined;
    this.buffer += this.decoder.write(data);
    this.parse();
  }

  close(): void {
    if (this.escapeTimer) clearTimeout(this.escapeTimer);
    this.escapeTimer = undefined;
    this.buffer = "";
    this.pasteText = "";
  }

  private parse(): void {
    while (this.buffer.length) {
      if (this.paste) {
        const end = this.buffer.indexOf("\x1b[201~");
        if (end < 0) {
          const take = Math.max(0, this.buffer.length - 5);
          this.pasteText = (this.pasteText + this.buffer.slice(0, take)).slice(0, 4096);
          this.buffer = this.buffer.slice(take);
          return;
        }
        this.pasteText = (this.pasteText + this.buffer.slice(0, end)).slice(0, 4096);
        this.buffer = this.buffer.slice(end + 6);
        this.paste = false;
        this.receive({ key: "paste", text: terminalText(this.pasteText) });
        this.pasteText = "";
        continue;
      }
      if (this.buffer.startsWith("\x1b")) {
        const sequence = /^\x1b\[([0-9;]*)([A-Za-z~])/.exec(this.buffer);
        if (sequence) {
          this.buffer = this.buffer.slice(sequence[0].length);
          if (sequence[1] === "200" && sequence[2] === "~") { this.paste = true; continue; }
          const keys: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };
          const key = keys[sequence[2]];
          if (key) this.receive({ key });
          continue;
        }
        if (this.buffer.length === 1 || /^\x1b\[[0-9;]*$/.test(this.buffer)) {
          this.escapeTimer = setTimeout(() => {
            this.escapeTimer = undefined;
            this.buffer = "";
            this.receive({ key: "escape" });
          }, this.buffer.length === 1 ? 60 : 1000);
          return;
        }
        this.buffer = this.buffer.slice(1);
        this.receive({ key: "escape" });
        continue;
      }
      const point = this.buffer.codePointAt(0)!;
      const char = String.fromCodePoint(point);
      this.buffer = this.buffer.slice(char.length);
      const controls: Record<number, string> = { 1: "ctrl-a", 3: "ctrl-c", 5: "ctrl-e", 6: "ctrl-f", 9: "tab", 10: "enter", 13: "enter", 21: "ctrl-u", 127: "backspace", 8: "backspace" };
      if (controls[point]) this.receive({ key: controls[point] });
      else if (point >= 32 && point !== 127) this.receive({ key: "text", text: terminalText(char) });
    }
  }
}
