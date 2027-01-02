import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { WorkerMessage, WorkerRequest } from "./protocol";
import { terminalText } from "./terminal";

export class WorkerError extends Error {
  constructor(readonly code: string, message: string, readonly data?: unknown) {
    super(message);
  }
}

/** Each operation owns its worker, cancellation token and transfer scope. */
export class Operation {
  private child: ChildProcess | undefined;
  private cancelled = false;

  constructor(
    private readonly onLog: (line: string) => void,
    private readonly onProgress: (message: Extract<WorkerMessage, { type: "progress" }>) => void,
  ) {}

  run(request: WorkerRequest): Promise<unknown> {
    if (this.child) throw new Error("An operation is already running.");
    const workerPath = fileURLToPath(new URL("./tui-worker.js", import.meta.url));
    const env = { ...process.env };
    if (request.caFile) env.NODE_EXTRA_CA_CERTS = request.caFile;
    const child = fork(workerPath, [], { stdio: ["ignore", "pipe", "pipe", "ipc"], env, detached: process.platform !== "win32" });
    this.child = child;
    const redact = (text: string) => terminalText(request.key ? text.split(request.key).join("***") : text).slice(0, 2000);
    for (const stream of [child.stdout, child.stderr]) {
      let buffer = "";
      stream?.setEncoding("utf8");
      stream?.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split(/[\r\n]+/);
        buffer = lines.pop()?.slice(-2000) ?? "";
        for (const line of lines) if (line) this.onLog(redact(line));
      });
      stream?.on("end", () => { if (buffer) this.onLog(redact(buffer)); });
    }
    return new Promise((resolve, reject) => {
      let response: WorkerMessage | undefined;
      child.on("message", (message: WorkerMessage) => {
        if (message.type === "progress") this.onProgress(message);
        else if (message.type === "log") this.onLog(redact(message.text));
        else response = message;
      });
      child.once("error", error => {
        this.child = undefined;
        reject(error);
      });
      child.once("close", (code, signal) => {
        this.child = undefined;
        if (response?.type === "result") resolve(response.data);
        else if (response?.type === "error") reject(new WorkerError(response.code, redact(response.message), response.data));
        else reject(new WorkerError(signal ? "CANCELLATION_ERROR" : "WORKER_EXIT", `Operation stopped (${signal ?? code}).`));
      });
      child.send(request, error => {
        if (error) child.kill();
      });
    });
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.child?.kill("SIGINT");
  }
}
