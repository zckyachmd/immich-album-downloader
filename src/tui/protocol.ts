export interface WorkerRequest {
  operation: "validate" | "doctor" | "albums" | "preview" | "download" | "resume" | "history" | "verify";
  profile: string;
  baseUrl?: string;
  profileId?: string;
  profileOutput?: string;
  caFile?: string;
  key?: string;
  output?: string;
  albums?: string[];
  jobId?: string;
  concurrency?: number;
  maxRetries?: number;
  timeout?: number;
  offset?: number;
  fingerprint?: string;
}

export type WorkerMessage =
  | { type: "result"; data: unknown }
  | { type: "error"; code: string; message: string; data?: unknown }
  | { type: "log"; text: string }
  | { type: "progress"; jobId?: string; current: number; total: number; downloaded: number; skipped: number; failed: number; downloadedBytes: number; totalBytes: number; conflicts: number; active: { name: string; bytes: number; totalBytes?: number; attempt: number }[] };
