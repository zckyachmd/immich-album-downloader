import stringWidth from "string-width";
import { terminalText } from "./terminal";

let displaySecrets: string[] = [];

export function setDisplaySecrets(secrets: string[]): void {
  displaySecrets = secrets.filter(Boolean);
}

function safeDisplay(value: string): string {
  let text = terminalText(value);
  for (const secret of displaySecrets) text = text.split(secret).join("***");
  return text;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function fit(value: string, width: number): string {
  const safe = safeDisplay(value);
  let result = "";
  let used = 0;
  for (const { segment } of segmenter.segment(safe)) {
    const size = stringWidth(segment);
    if (used + size > width) break;
    result += segment;
    used += size;
  }
  return result + " ".repeat(Math.max(0, width - used));
}

export function highlight(value: string, enabled: boolean): string {
  return enabled ? "\x1b[30;48;5;215m" + value + "\x1b[0m" : "> " + value.slice(2);
}

export function accent(value: string, enabled: boolean): string {
  return enabled ? "\x1b[38;5;215m" + value + "\x1b[0m" : value;
}

export function dim(value: string, enabled: boolean): string {
  return enabled ? "\x1b[38;5;103m" + value + "\x1b[0m" : value;
}

export function panel(value: string, enabled: boolean): string {
  return enabled ? "\x1b[48;5;235m" + value + "\x1b[0m" : value;
}

export function wrap(value: string, width: number): string[] {
  const lines: string[] = [];
  let current = "";
  let used = 0;
  for (const { segment } of segmenter.segment(safeDisplay(value))) {
    const size = stringWidth(segment);
    if (used + size > width && current) {
      lines.push(current);
      current = "";
      used = 0;
    }
    if (size <= width) { current += segment; used += size; }
  }
  lines.push(current);
  return lines;
}

export function fitEnd(value: string, width: number): string {
  const safe = safeDisplay(value);
  if (stringWidth(safe) <= width) return fit(safe, width);
  let result = "";
  let used = 1;
  const parts = [...segmenter.segment(safe)].map(part => part.segment);
  for (let index = parts.length - 1; index >= 0; index--) {
    const size = stringWidth(parts[index]);
    if (used + size > width) break;
    result = parts[index] + result;
    used += size;
  }
  return fit("…" + result, width);
}
