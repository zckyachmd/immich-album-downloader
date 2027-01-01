import { runDownloader as download } from "./core/downloader";
import { configureStateScope } from "./config/runtime";
import { resolveOutputPath } from "./config/paths";
import { configureLogging } from "./lib/logger";
import type { AppConfig } from "./lib/config";
import type { CliArgs, DownloadRunResult } from "./lib/types";

export async function runDownloader(args: CliArgs, config: AppConfig): Promise<DownloadRunResult> {
  const effective = { ...config, defaultOutput: resolveOutputPath(args.output ?? config.defaultOutput), saveConfig: false };
  configureStateScope(effective, "library-session");
  configureLogging({ secrets: [effective.apiKey] });
  return download({ ...args, output: effective.defaultOutput }, effective);
}

export { run } from "./app";
