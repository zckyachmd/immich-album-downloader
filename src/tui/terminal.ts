import { stripVTControlCharacters } from "node:util";

export interface TerminalSize {
  columns: number;
  rows: number;
}

/** Remove terminal control characters from text received from external sources. */
export function terminalText(value: string): string {
  return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}

/**
 * Owns terminal modes for a single TUI session. Call close from a finally block.
 * Output remains under caller control so an operation can restore the terminal
 * before displaying an error.
 */
export class TerminalSession {
  private started = false;
  private wasRaw = false;
  private pendingFrame: string[] | undefined;
  private lastLines: string[] | undefined;
  private lastColumns = 0;
  private lastRows = 0;
  private blocked = false;

  constructor(
    private readonly input: NodeJS.ReadStream = process.stdin,
    private readonly output: NodeJS.WriteStream = process.stdout,
  ) {}

  get size(): TerminalSize {
    return { columns: this.output.columns || 80, rows: this.output.rows || 24 };
  }

  open(): void {
    if (this.started) return;
    if (!this.input.isTTY || !this.output.isTTY || typeof this.input.setRawMode !== "function") {
      throw new Error("TUI requires an interactive terminal.");
    }
    this.wasRaw = Boolean(this.input.isRaw);
    try {
      this.input.setRawMode(true);
      this.started = true;
      this.input.resume();
      this.output.write("\u001b[?1049h\u001b[?25l\u001b[?2004h");
    } catch (error) {
      this.close();
      throw error;
    }
  }

  draw(lines: readonly string[]): void {
    if (!this.started) throw new Error("Terminal session is not open.");
    const visible = lines.slice(0, Math.max(0, this.size.rows - 1));
    if (this.blocked) {
      this.pendingFrame = visible;
      return;
    }
    this.writeFrame(visible);
  }

  private writeFrame(lines: string[]): void {
    const { columns, rows } = this.size;
    const resized = columns !== this.lastColumns || rows !== this.lastRows;
    const previous = resized ? undefined : this.lastLines;
    let frame = previous ? "" : "\u001b[H\u001b[2J";
    const count = Math.max(lines.length, previous?.length ?? 0);
    for (let index = 0; index < count; index++) {
      if (previous && previous[index] === lines[index]) continue;
      frame += `\u001b[${index + 1};1H` + (lines[index] ?? "") + "\u001b[K";
    }
    this.lastLines = lines;
    this.lastColumns = columns;
    this.lastRows = rows;
    if (frame && !this.output.write(frame)) {
      this.blocked = true;
      this.output.once("drain", this.drain);
    }
  }

  private readonly drain = (): void => {
    this.blocked = false;
    const frame = this.pendingFrame;
    this.pendingFrame = undefined;
    if (this.started && frame) this.writeFrame(frame);
  };

  close(): void {
    if (!this.started) return;
    this.started = false;
    this.output.off("drain", this.drain);
    this.pendingFrame = undefined;
    this.lastLines = undefined;
    this.blocked = false;
    try {
      this.output.write("\u001b[?2004l\u001b[?25h\u001b[?1049l");
    } finally {
      this.input.setRawMode(this.wasRaw);
      if (!this.wasRaw) this.input.pause();
    }
  }
}
