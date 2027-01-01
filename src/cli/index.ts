import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { commonOptions } from "./options";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import type { CliArgs } from "../lib/types";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Read version from package.json
declare const __APP_VERSION__: string;
const packageVersion = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf-8")).version;

const brand = [
  "  ██╗███╗   ███╗███╗   ███╗██╗ ██████╗██╗  ██╗",
  "  ██║████╗ ████║████╗ ████║██║██╔════╝██║  ██║",
  "  ██║██╔████╔██║██╔████╔██║██║██║     ███████║",
  "  ██║██║╚██╔╝██║██║╚██╔╝██║██║██║     ██╔══██║",
  "  ██║██║ ╚═╝ ██║██║ ╚═╝ ██║██║╚██████╗██║  ██║",
  "  ╚═╝╚═╝     ╚═╝╚═╝     ╚═╝╚═╝ ╚═════╝╚═╝  ╚═╝",
  "",
  "  Immich Album Downloader",
].join("\n");

export const parseArgs = (): CliArgs => {
  return yargs(hideBin(process.argv))
    .scriptName("immich-album-downloader")
    .usage(`${brand}\n\nUsage: $0 [options]`)
    .options(commonOptions)
    .strict()
    .help("help")
    .version(packageVersion)
    .alias("V", "version")
    .wrap(null)
    .parseSync() as unknown as CliArgs;
};
