import fs from "fs";
import path from "path";
import readline from "readline";
import { formatFileSize, formatDuration } from "./helpers";
import { ensurePrivateDirectory } from "../config/privateFiles";
import { resolveAppPaths } from "../config/paths";

let machineOutput = false;
let secretValues: string[] = [];
export function configureLogging(options: { machine?: boolean; secrets?: string[] }): void {
  machineOutput = options.machine ?? machineOutput;
  if (options.secrets) secretValues = options.secrets.filter(Boolean);
}

function appendPrivateLog(line: string): void {
  if (process.platform === "win32") return; // ACL validation for persistent logs is not certified yet.
  try {
    const dir = path.join(resolveAppPaths().state, "logs");
    ensurePrivateDirectory(dir);
    const file = path.join(dir, "immich-album-downloader.log");
    if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)) return;
      if (stat.size > 1024 * 1024) {
        const previous = file + ".1";
        if (fs.existsSync(previous) && (!fs.lstatSync(previous).isFile() || fs.lstatSync(previous).isSymbolicLink())) return;
        fs.renameSync(file, previous);
      }
    }
    const fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || ((stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()))) return;
      fs.writeFileSync(fd, line + "\n", "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Logging must not change the outcome of a transfer, nor disclose a filesystem/secret error.
  }
}

type LogLevel = "info" | "warn" | "error";
type LogMessage = string | string[];

interface LogOptions {
  verbose?: boolean;
  silent?: boolean;
}

interface ProgressStats {
  downloaded?: number;
  skipped?: number;
  failed?: number;
  downloadedBytes?: number;
  totalBytes?: number;
}

export function redactActiveSecrets(value: string): string {
  let sanitized = value;
  for (const secret of secretValues) sanitized = sanitized.split(secret).join("***");
  return sanitized;
}

export function sanitizeForLogging(message: unknown): string {
  let sanitized = redactActiveSecrets(typeof message === "string" ? message : String(message));
  sanitized = sanitized.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
  // Remove API keys
  sanitized = sanitized.replace(/IMMICH_API_KEY\s*[=:]\s*[^\s&"']+/gi, "IMMICH_API_KEY=***");

  // Remove API keys in URLs
  sanitized = sanitized.replace(/[?&]api[_-]?key\s*=\s*[^\s&"']+/gi, "api_key=***");

  // Remove x-api-key headers
  sanitized = sanitized.replace(/x-api-key\s*:\s*[^\s"']+/gi, "x-api-key: ***");

  // Remove potential tokens
  sanitized = sanitized.replace(/(token|auth|password|secret)\s*[=:]\s*[^\s&"']+/gi, "$1=***");

  return sanitized;
}

export const log = (message: LogMessage, level: LogLevel = "info", options: LogOptions = {}): void => {
  const { verbose = false, silent = false } = options;
  const timestamp = new Date().toISOString();
  const levelUpper = level.toUpperCase();

  const sanitize = (text: unknown): string => {
    const input = sanitizeForLogging(text).toString();
    let output = "";
    let pendingSpace = false;

    for (const char of input) {
      if (char.trim() === "") {
        pendingSpace = output.length > 0;
        continue;
      }

      if (pendingSpace) output += " ";
      output += char;
      pendingSpace = false;
    }

    return output;
  };

  const printToConsole = (text: string, level: LogLevel): void => {
    const importantLevels: LogLevel[] = ["info", "warn", "error"];
    const isImportant = importantLevels.includes(level);
    const shouldPrint = !silent && (verbose || isImportant);

    if (!shouldPrint) return;

    const lines = text
      .toString()
      .split("\n")
      .map((line) => line.trim());

    lines.forEach((line) => {
      if (line !== "") (machineOutput ? console.error : console.log)(sanitizeForLogging(line));
    });
  };

  const cleanedMessage = Array.isArray(message)
    ? message.map(sanitize).join(" ")
    : sanitize(message);

  const logLine = `[${timestamp}] [${levelUpper}] ${cleanedMessage}`;

  if (Array.isArray(message)) {
    message.forEach((msg) => printToConsole(msg, level));
  } else {
    printToConsole(message, level);
  }

  appendPrivateLog(logLine);
};

// Track last progress update time for rate limiting
let lastProgressUpdate = 0;
const PROGRESS_UPDATE_INTERVAL = 250; // At most four redraws per second

// Track download speed calculation
let speedHistory: number[] = [];
const SPEED_HISTORY_SIZE = 10; // Keep last 10 measurements
let startTime: number | null = null;
let lastBytesDownloaded = 0;
let lastUpdateTime: number | null = null;

export function resetProgressTracking(): void {
  speedHistory = [];
  startTime = null;
  lastBytesDownloaded = 0;
  lastUpdateTime = null;
}

export function logProgress(current: number, total: number, stats: ProgressStats = {}): void {
  if (total <= 0) return;

  // Rate limit progress updates to avoid flickering
  const now = Date.now();
  if (now - lastProgressUpdate < PROGRESS_UPDATE_INTERVAL && current < total) {
    return;
  }
  lastProgressUpdate = now;

  // Initialize tracking
  if (startTime === null) {
    startTime = now;
    lastUpdateTime = now;
    lastBytesDownloaded = stats.downloadedBytes || 0;
  }

  current = Math.min(current, total);
  const percent = Math.floor((current / total) * 100);
  const barWidth = 20;
  const filled = Math.floor((percent / 100) * barWidth);
  const bar = "█".repeat(filled) + "░".repeat(barWidth - filled);
  const { downloaded = 0, skipped = 0, failed = 0, totalBytes = 0 } = stats;

  // Calculate download speed
  let speed = 0;
  let eta = Infinity;

  if (lastUpdateTime && stats.downloadedBytes !== undefined) {
    const timeDelta = (now - lastUpdateTime) / 1000; // seconds
    const bytesDelta = stats.downloadedBytes - lastBytesDownloaded;

    if (timeDelta > 0 && bytesDelta > 0) {
      const currentSpeed = bytesDelta / timeDelta; // bytes per second
      speedHistory.push(currentSpeed);

      // Keep only recent history
      if (speedHistory.length > SPEED_HISTORY_SIZE) {
        speedHistory.shift();
      }

      // Calculate average speed
      if (speedHistory.length > 0) {
        speed = speedHistory.reduce((a, b) => a + b, 0) / speedHistory.length;
      }

      // Calculate ETA
      if (speed > 0 && totalBytes > 0) {
        const remainingBytes = totalBytes - stats.downloadedBytes;
        eta = (remainingBytes / speed) * 1000; // milliseconds
      }
    }

    lastBytesDownloaded = stats.downloadedBytes;
    lastUpdateTime = now;
  }

  const output = machineOutput ? process.stderr : process.stdout;
  const interactiveOutput = !machineOutput && Boolean(output.isTTY);
  if (interactiveOutput) {
    readline.clearLine(output, 0);
    readline.cursorTo(output, 0);
  }

  // Build progress line with size and speed info
  // Compact format to avoid terminal width issues
  let progressLine = `[${bar}] Processed ${percent}% (${current}/${total}) | ✅${downloaded} ⏩${skipped} ❌${failed}`;

  // Add size information if available (compact format)
  // Show size even if totalBytes is 0 (we'll track from actual downloads)
  const downloadedSize = stats.downloadedBytes || 0;
  if (totalBytes > 0) {
    const totalSize = formatFileSize(totalBytes);
    progressLine += ` | ${formatFileSize(downloadedSize)}/${totalSize}`;
  } else if (downloadedSize > 0) {
    // If totalBytes not available, still show downloaded size
    progressLine += ` | ${formatFileSize(downloadedSize)}`;
  }

  // Add speed and ETA if available (compact format)
  if (speed > 0) {
    const speedStr = formatFileSize(speed);
    progressLine += ` | ${speedStr}/s`;
    // Only show ETA if more than 5 seconds and less than 24 hours
    // And if we have totalBytes to calculate remaining
    if (eta !== Infinity && eta > 5000 && eta < 86400000 && totalBytes > 0) {
      const etaStr = formatDuration(eta);
      progressLine += ` | ETA:${etaStr}`;
    }
  }

  output.write(progressLine + (interactiveOutput ? "" : "\n"));
}

export const logError = (message: LogMessage, options: LogOptions = {}): void =>
  log(message, "error", options);
export const logWarn = (message: LogMessage, options: LogOptions = {}): void =>
  log(message, "warn", options);
