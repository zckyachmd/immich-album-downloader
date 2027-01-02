import type { OutputFileMode } from "./outputFileMode";

export interface CliArgs {
  _: (string | number)[];
  $0: string;
  all: boolean;
  album?: string[];
  concurrency?: number;
  exclude?: string;
  "dry-run": boolean;
  "limit-size"?: number;
  "file-mode"?: OutputFileMode;
  "max-retries"?: number;
  only?: string;
  output?: string;
  "base-url"?: string;
  "api-key"?: string;
  interactive: boolean;
  "reset-config": boolean;
  "save-config": boolean;
  force: boolean;
  "resume-failed": boolean;
  "resume-job"?: string;
  expectedMembership?: string;
  verbose: boolean;
  "cleanup-db"?: number;
  "cleanup-db-all": boolean;
  "backup-db"?: string;
  "restore-db"?: string;
  "list-backups": boolean;
  help: boolean;
}

export type ImmichAssetType = "IMAGE" | "VIDEO" | "AUDIO" | "OTHER";

export interface ImmichAsset {
  id: string;
  type?: ImmichAssetType;
  fileCreatedAt?: string;
  checksumAlgorithm?: "unknown";
  originalFileName?: string;
  checksum?: string;
  exifInfo?: { fileSizeInByte?: number };
  size?: number;
  fileSize?: number;
  originalSize?: number;
}

export interface ImmichAlbum {
  id: string;
  albumName: string;
  assetCount: number;
  updatedAt?: string;
  assets?: ImmichAsset[];
}

/** Counts describe selected album memberships, not unique server assets. */
export interface DownloadRunResult {
  mode: "dry-run" | "download" | "resume-failed" | "resume-job";
  jobId?:string;
  resumedFrom?:string;
  fileMode?: string;
  status: "planned" | "complete" | "incomplete";
  selectedAlbums: number;
  processedAlbums: number;
  completedAlbums: number;
  remainingAlbums: number;
  membershipCount: number;
  planned: number;
  downloaded: number;
  skipped: number;
  failed: number;
  filtered: number;
  localVerified: number;
  localOnlyDownloaded: number;
}

export interface DownloadProgress {
  jobId?: string;
  current: number;
  total: number;
  downloaded: number;
  skipped: number;
  failed: number;
  downloadedBytes: number;
  totalBytes: number;
  conflicts: number;
  active: { name: string; bytes: number; totalBytes?: number; attempt: number }[];
}
