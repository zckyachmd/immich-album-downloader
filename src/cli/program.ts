import { Command, CommanderError } from "commander";
import { confirm, intro, isCancel, outro, password, text } from "@clack/prompts";
import path from "node:path";
import { checkHealthOrThrow } from "../lib/health";
import { getAlbums } from "../lib/api";
import { CancellationError, ConfigurationError, IncompleteEnumerationError, getErrorCode } from "../lib/errors";
import { configureLogging, redactActiveSecrets } from "../lib/logger";
import { resolveAppPaths, resolveOutputPath } from "../config/paths";
import { normalizeBaseUrl, ProfileStore, validateApiKey, type Profile } from "../config/profiles";
import { explicitCredential, type CredentialOptions } from "../config/credentials";
import { resolveRuntimeConfig, type RuntimeOptions } from "../config/runtime";
import { executeDownload } from "../app";
import { JournalIntegrityError, transferStatus, transferHistory, verifyTransferProofs, exactResumeSelection } from "../lib/journalRead";
import { id as checkedAlbumId } from "../immich/contracts/normalize";
import { migrateLegacyState, backupTransferState, restoreTransferState, listLegacyImports, resetTransferState, listTransferConflicts, acknowledgeTransferConflict } from "../lib/stateMaintenance";
import type { AppConfig } from "../lib/config";
import { parseOutputFileMode, formatOutputFileMode, type OutputFileMode } from "../lib/outputFileMode";
import type { CliArgs } from "../lib/types";

declare const __APP_VERSION__: string;
interface GlobalOptions {
  profile?: string;
  json?: boolean;
  interactive: boolean;
  color: boolean;
  verbose?: boolean;
}

const interactive = (opts: GlobalOptions) => opts.interactive && !opts.json &&
  Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
const globalOptions = (cmd: Command) => cmd.optsWithGlobals<GlobalOptions>();
const allOptions = <T extends object>(cmd: Command) => cmd.optsWithGlobals<GlobalOptions & T>();
const defaultOutput = () => path.resolve("./downloads");

function publicProfile(store: ProfileStore, p: Profile) {
  return { id: p.id, name: p.name, baseUrl: p.baseUrl, output: p.output, credentialStored: store.hasCredential(p), connection: "not-checked" };
}

// Only bounded, non-secret failure descriptors reach the command line. Detailed
// transport messages remain redacted by the logging boundary.
export function exitFor(error: unknown): number {
  if (error instanceof CancellationError) return 130;
  if (error instanceof ConfigurationError || getErrorCode(error) === "VALIDATION_ERROR" || error instanceof CommanderError) return 2;
  const code = getErrorCode(error);
  if (code === "UNSUPPORTED_IMMICH_VERSION") return 4;
  if (code === "IMMICH_INCOMPLETE" || code === "IMMICH_CONTRACT_ERROR" || code === "INTEGRITY_ERROR" || code === "RESUME_SOURCE_CHANGED" || code === "RESUME_POLICY_UNAVAILABLE" || code === "FILE_MODE_FAILED" || code === "STATE_SCOPE_UPGRADE_REQUIRED") return 5;
  if (code === "NETWORK_ERROR") return 6;
  if (code === "API_ERROR") {
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 401 || status === 403) return 3;
  }
  return 1;
}

function labelFor(code: number): string {
  return ({ 1: "Operation failed.", 2: "Invalid configuration or command.", 3: "Access denied; check API key permissions.", 4: "Immich version or contract is unsupported.", 5: "Download incomplete or integrity check failed.", 6: "Connection failed.", 130: "Operation cancelled." } as Record<number, string>)[code] ?? "Operation failed.";
}

function safeResult(data: unknown): unknown {
  if (typeof data === "string") return redactActiveSecrets(data);
  if (Array.isArray(data)) return data.map(safeResult);
  if (data && typeof data === "object") return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, safeResult(value)]));
  return data;
}

function result(command: string, data: unknown, json: boolean): void {
  data = safeResult(data);
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command, status: "success", data }));
  else if (Array.isArray(data)) {
    if (data.length === 0) console.log("No records.");
    else data.forEach((entry) => console.log(JSON.stringify(entry)));
  } else if (data !== undefined) console.log(typeof data === "string" ? data : JSON.stringify(data, null, 2));
}

function fail(command: string, error: unknown, json: boolean): number {
  const code = exitFor(error);
  // ConfigurationError messages are generated locally without credential values.
  const message = redactActiveSecrets(error instanceof ConfigurationError ? error.message : labelFor(code));
  const rawReason = getErrorCode(error);
  const reasonCode = rawReason && /^[A-Z0-9_]{1,64}$/.test(rawReason) ? rawReason : code === 2 ? "INVALID_COMMAND" : "UNEXPECTED_ERROR";
  const outcome = error instanceof JournalIntegrityError ? error.report : error instanceof IncompleteEnumerationError ? error.outcome : undefined;
  const guidance = reasonCode === "DESTINATION_BUSY" ? "Destination is busy. Retry after the current job finishes."
    : reasonCode === "DESTINATION_UNAVAILABLE" ? "Existing destination coordination is unavailable; no state was changed."
    : reasonCode === "STATE_SCOPE_UPGRADE_REQUIRED" ? "Pre-release transfer history uses an older credential scope. It is preserved unchanged; use the pinned previous candidate for read-only verification or choose a new destination and state directory. No automatic migration was attempted."
    : reasonCode === "TRANSFER_STATE" ? "The selected local transfer state cannot be read safely."
    : reasonCode === "TRANSFER_JOB_NOT_FOUND" ? "Job not found in the selected transfer scope."
    : reasonCode === "STATE_SIDECAR_PRESENT" ? "SQLite sidecar present. Use a closed, checkpointed snapshot; nothing was overwritten."
    : reasonCode === "STATE_SCOPE_MISMATCH" ? "Backup belongs to a different profile, credential or destination."
    : reasonCode === "STATE_DESTINATION_EXISTS" ? "Backup path already exists; nothing overwritten."
    : reasonCode === "STATE_PLAN_CHANGED" ? "State changed after preview. Run preview again."
    : reasonCode === "STATE_UNSAFE" ? "State source, destination or schema could not be safely verified."
    : reasonCode === "STATE_IMPORT_NOT_FOUND" ? "Legacy import not found in this scope."
    : reasonCode === "STATE_CONFLICT_NOT_FOUND" ? "Conflict not found in this scope."
    : reasonCode === "RESUME_SOURCE_CHANGED" ? "Original job membership, path or known asset metadata changed. No new transfer started."
    : reasonCode === "RESUME_POLICY_UNAVAILABLE" ? "Original job policy or missing members were not recorded. Start a new explicit selection." : message;
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command, status: "error", code, reasonCode, message: guidance, ...(outcome ? { data: safeResult(outcome) } : {}) }));
  else { console.error(guidance); if(outcome) console.error(JSON.stringify(safeResult(outcome),null,2)); }
  return code;
}

function cancelAware(value: string | symbol): string;
function cancelAware(value: boolean | symbol): boolean;
function cancelAware(value: string | boolean | symbol): string | boolean {
  if (isCancel(value) || typeof value === "symbol") throw new CancellationError();
  return value;
}

function selected(store: ProfileStore, opts: GlobalOptions): Profile {
  const profile = store.selected(opts.profile);
  if (!profile) throw new ConfigurationError("No selected profile. Use profile add or setup.");
  return profile;
}

function requireYes(yes: boolean | undefined): void {
  if (!yes) throw new ConfigurationError("Explicit --yes is required. This changes local saved configuration only; media and download state are preserved.");
}

function baseCommand(cmd: Command): Command {
  return cmd.option("--api-key-file <absolute-path>", "read API key from a private file")
    .option("--api-key-stdin", "read API key from standard input")
    .option("--base-url <url>", "explicit server URL")
    .option("--ephemeral", "do not use a saved profile")
    .option("--output <path>", "media destination");
}

interface DownloadOptions extends RuntimeOptions {
  all?: boolean; album?: string[]; only?: string; exclude?: string;
  dryRun?: boolean; limitSize?: number; fileMode?: OutputFileMode; force?: boolean; resumeFailed?: boolean;
}

function downloadArgs(o: GlobalOptions & DownloadOptions): CliArgs {
  const args = {
    _: [], $0: "immich-album-downloader", all: Boolean(o.all), album: o.album,
    concurrency: o.concurrency, exclude: o.exclude, "dry-run": Boolean(o.dryRun),
    "limit-size": o.limitSize, "file-mode": o.fileMode, "max-retries": o.maxRetries, only: o.only,
    output: o.output, interactive: interactive(o), "reset-config": false,
    "save-config": false, force: Boolean(o.force), "resume-failed": Boolean(o.resumeFailed),
    verbose: Boolean(o.verbose), "cleanup-db-all": false, "list-backups": false, help: false,
  };
  return args;
}

function positive(raw: string): number {
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new ConfigurationError("Expected an integer.");
  return Number(raw);
}

async function maskedKey(opts: GlobalOptions & CredentialOptions): Promise<string> {
  const supplied = await explicitCredential(opts);
  if (supplied) return supplied;
  if (!interactive(opts)) throw new ConfigurationError("Supply a key via private file, environment or standard input.");
  return validateApiKey(cancelAware(await password({ message: "Immich API key" })));
}

async function validateConnection(config: AppConfig): Promise<void> {
  configureLogging({ secrets: [config.apiKey] });
  await checkHealthOrThrow(config);
}

async function setupWizard(store: ProfileStore, opts: GlobalOptions): Promise<void> {
  if (!interactive(opts)) throw new ConfigurationError("Setup requires a terminal. Use profile add and login in scripts.");
  intro("Immich Album Downloader");
  const name = cancelAware(await text({ message: "Profile name", placeholder: "home" }));
  const baseUrl = normalizeBaseUrl(cancelAware(await text({ message: "Immich server URL", placeholder: "https://photos.example.test" })));
  const key = validateApiKey(cancelAware(await password({ message: "Immich API key" })));
  const output = resolveOutputPath(cancelAware(await text({ message: "Download destination", initialValue: defaultOutput() })));
  if (new URL(baseUrl).protocol === "http:" && process.env.IMMICH_ALLOW_INSECURE_HTTP !== "true") throw new ConfigurationError("HTTPS is required unless explicitly configured for local HTTP.");
  await validateConnection({ apiKey: key, baseUrl, defaultOutput: output, sslVerify: true, maxRetries: 3, concurrency: 5, downloadTimeout: 30000 });
  const save = cancelAware(await confirm({ message: "Save the API key in a private local file? (not encrypted)", initialValue: false }));
  if (!cancelAware(await confirm({ message: "Create this profile?", initialValue: true }))) throw new CancellationError();
  store.add(name, baseUrl, output, save ? key : undefined);
  outro("Profile created.");
}

export async function runProgram(raw = process.argv.slice(2)): Promise<number> {
  const json = raw.includes("--json");
  const denied = raw.some(arg => /^--(?:api-key|save-config|reset-config|backup-db|restore-db|cleanup-db|cleanup-db-all|list-backups)(?:=|$)/.test(arg));
  if (denied) return fail("arguments", new ConfigurationError("Unsafe legacy credential/config/state option is not available. Use profile, login, logout and reset. State maintenance requires the verified migration phase."), json);
  const store = new ProfileStore();
  let command = "help";
  let completed = false;
  let tuiExitCode: number | undefined;
  configureLogging({ machine: json, secrets: [] });
  const program = new Command()
    .name(path.basename(process.argv[1] ?? "") === "iad" ? "iad" : "immich-album-downloader")
    .description("Read-only Immich album downloader")
    .version(__APP_VERSION__)
    .option("--profile <name>", "select a saved profile")
    .option("--json", "structured command result")
    .option("--non-interactive", "disable prompts")
    .option("--no-interactive", "disable prompts (legacy alias)")
    .option("--no-color", "plain text output")
    .option("-v, --verbose", "verbose diagnostics")
    .exitOverride()
    .configureOutput({ writeErr: () => {} });
  // Commander treats --non-interactive as an independently named option; map it
  // at the argument boundary so both historical and canonical spellings agree.
  const argv = raw.map(arg => arg === "--non-interactive" ? "--no-interactive" : arg);
  if (raw.includes("--no-color")) process.env.NO_COLOR = "1";

  const execute = (name: string, handler: () => Promise<unknown> | unknown) => async () => {
    command = name;
    const data = await handler();
    result(name, data, json);
    completed = true;
  };
  const profiles = program.command("profile").description("Manage saved server connections");
  profiles.command("list").action(execute("profile list", () => {
    const doc = store.read();
    return doc.profiles.map(p => ({ ...publicProfile(store, p), active: p.id === doc.active }));
  }));
  profiles.command("add <name>").requiredOption("--base-url <url>").option("--output <path>")
    .action(async (name: string, opts: { baseUrl: string; output?: string }) => execute("profile add", () => publicProfile(store, store.add(name, opts.baseUrl, opts.output ?? defaultOutput())))());
  profiles.command("use <name>").action(async (name: string) => execute("profile use", () => publicProfile(store, store.use(name)))());
  profiles.command("edit <name>").option("--base-url <url>").option("--output <path>")
    .action(async (name: string, opts: { baseUrl?: string; output?: string }) => execute("profile edit", () => {
      if (!opts.baseUrl && !opts.output) throw new ConfigurationError("Provide --base-url or --output.");
      return publicProfile(store, store.edit(name, opts));
    })());
  profiles.command("remove <name>").option("--yes", "confirm local profile and credential removal")
    .action(async (name: string, opts: { yes?: boolean }) => execute("profile remove", () => {
      requireYes(opts.yes); store.remove(name); return "Profile and its saved credential removed. Downloaded media and state preserved.";
    })());

  program.command("tui").description("Open the interactive terminal interface").action(async (_opts, cmd) => {
    const opts = globalOptions(cmd);
    command = "tui";
    if (!interactive(opts)) throw new ConfigurationError("TUI requires an interactive terminal.");
    const { runTui } = await import("../tui/app");
    const code = await runTui(opts.profile, opts.color);
    tuiExitCode = code;
    completed = true;
  });
  program.command("setup").action(async (_opts, cmd) => {
    command = "setup";
    await setupWizard(store, globalOptions(cmd)); completed = true;
  });
  const login = program.command("login").description("Validate and save a local profile API key")
    .option("--api-key-file <absolute-path>").option("--api-key-stdin").option("--save", "explicitly allow writing the private credential");
  login.action(async (_opts, cmd) => execute("login", async () => {
    const opts = allOptions<CredentialOptions & { save?: boolean }>(cmd);
    if (!opts.save) throw new ConfigurationError("Use --save to explicitly allow writing a private credential.");
    const profile = selected(store, opts);
    if (process.env.IMMICH_BASE_URL && normalizeBaseUrl(process.env.IMMICH_BASE_URL) !== profile.baseUrl) throw new ConfigurationError("Environment server URL does not match the selected profile.");
    const key = await maskedKey(opts);
    if (new URL(profile.baseUrl).protocol === "http:" && process.env.IMMICH_ALLOW_INSECURE_HTTP !== "true") throw new ConfigurationError("HTTPS is required unless explicitly configured for local HTTP.");
    await validateConnection({ apiKey: key, baseUrl: profile.baseUrl, defaultOutput: profile.output, sslVerify: true, maxRetries: 3, concurrency: 5, downloadTimeout: 30000 });
    store.setCredential(profile, key);
    return "Connection validated; local credential saved.";
  })());
  program.command("logout").action(async (_opts, cmd) => execute("logout", () => {
    store.logout(selected(store, globalOptions(cmd))); return "Saved credential removed. Profile, state and media preserved.";
  })());
  baseCommand(program.command("status").description("Show profile or exact local transfer state; no network"))
    .option("--transfers","inspect the selected scoped journal without writing state")
    .action(async (_opts, cmd) => execute("status", async () => {
      const opts = allOptions<RuntimeOptions & {transfers?:boolean}>(cmd);
      if(!opts.transfers) return publicProfile(store,selected(store,opts));
      const config=await resolveRuntimeConfig(opts,store);
      configureLogging({secrets:[config.apiKey]});
      return transferStatus(config.defaultOutput);
    })());
  baseCommand(program.command("history [job-id]").description("List local transfer jobs, or inspect one job; no network"))
    .option("--limit <n>","records per page (1–100)",positive,20)
    .option("--offset <n>","record offset",positive,0)
    .action(async (jobId:string|undefined,_opts,cmd)=>execute("history",async()=>{
      const opts=allOptions<RuntimeOptions & {limit:number;offset:number}>(cmd);
      if(jobId&&!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(jobId))throw new ConfigurationError("A valid transfer job UUID is required.");
      if(opts.limit<1||opts.limit>100||opts.offset>1_000_000)throw new ConfigurationError("Invalid history pagination.");
      const config=await resolveRuntimeConfig(opts,store);
      configureLogging({secrets:[config.apiKey]});
      return transferHistory(config.defaultOutput,jobId,{limit:opts.limit,offset:opts.offset});
    })());
  baseCommand(program.command("verify").description("Re-hash exact recorded local originals; no remote checks or file changes"))
    .option("--album <id>","limit verification to one album UUID")
    .action(async (_opts,cmd)=>execute("verify",async()=>{
      const opts=allOptions<RuntimeOptions & {album?:string}>(cmd);
      let albumId:string|undefined;
      if(opts.album){try{albumId=checkedAlbumId(opts.album,"album ID");}catch{throw new ConfigurationError("A valid album UUID is required.");}}
      const config=await resolveRuntimeConfig(opts,store);
      configureLogging({secrets:[config.apiKey]});
      return verifyTransferProofs(config.defaultOutput,albumId);
    })());
  baseCommand(program.command("doctor").description("Check runtime, paths and optionally server connection"))
    .option("--check-connection").action(async (_opts, cmd) => execute("doctor", async () => {
      const opts = allOptions<RuntimeOptions & { checkConnection?: boolean }>(cmd);
      const paths = resolveAppPaths();
      const info = { node: process.version, paths, profile: store.selected(opts.profile)?.name ?? null, connection: "not-checked" };
      if (opts.checkConnection) {
        const configuration = await resolveRuntimeConfig(opts, store);
        await validateConnection(configuration);
        info.connection = "validated";
      }
      return info;
    })());
  baseCommand(program.command("albums").description("List accessible albums"))
    .option("--search <text>").action(async (_opts, cmd) => execute("albums", async () => {
      const opts = allOptions<RuntimeOptions & { search?: string }>(cmd);
      const config = await resolveRuntimeConfig(opts, store);
      configureLogging({ secrets: [config.apiKey] });
      const albums = await getAlbums(config);
      return albums.filter(a => !opts.search || a.albumName.toLowerCase().includes(opts.search.toLowerCase()))
        .map(a => ({ id: a.id, name: a.albumName, assetCount: a.assetCount }));
    })());
  baseCommand(program.command("download").description("Download explicitly selected albums"))
    .option("-a, --all").option("--album <id...>").option("--only <name>").option("-e, --exclude <name>")
    .option("-d, --dry-run").option("-c, --concurrency <n>", "", positive).option("-r, --max-retries <n>", "", positive)
    .option("-l, --limit-size <mb>", "", positive).option("--file-mode <mode>", "new completed originals only: 0600 (default), 0640 or 0644", parseOutputFileMode).option("-f, --force").option("-R, --resume-failed")
    .action(async (_opts, cmd) => execute("download", async () => {
      const opts = allOptions<DownloadOptions>(cmd);
      if (!interactive(opts) && !opts.all && !opts.album?.length && !opts.only && !opts.exclude) throw new ConfigurationError("Choose --all or --album <id> for unattended download.");
      const config = await resolveRuntimeConfig(opts, store);
      configureLogging({ secrets: [config.apiKey] });
      return executeDownload(downloadArgs({ ...opts, output: config.defaultOutput }), config);
    })());
  baseCommand(program.command("resume <job-id>").description("Resume only the unresolved originals from an exact prior transfer job"))
    .option("-c, --concurrency <n>","",positive).option("-r, --max-retries <n>","",positive)
    .action(async (jobId:string,_opts,cmd)=>execute("resume",async()=>{
      const opts=allOptions<DownloadOptions>(cmd);
      if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(jobId))throw new ConfigurationError("A valid transfer job UUID is required.");
      const config=await resolveRuntimeConfig(opts,store);configureLogging({secrets:[config.apiKey]});
      const plan=await exactResumeSelection(config.defaultOutput,jobId);
      if(!plan.planned)return {mode:"resume-job",status:"complete",resumedFrom:jobId,fileMode:formatOutputFileMode(plan.fileMode),planned:0,downloaded:0,skipped:0,failed:0,selectedAlbums:0,processedAlbums:0,completedAlbums:0,remainingAlbums:0,membershipCount:0,filtered:0,localVerified:0,localOnlyDownloaded:0};
      return executeDownload({...downloadArgs({...opts,album:plan.albumIds,output:config.defaultOutput}),"resume-job":jobId},config);
    })());
  const state=program.command("state").description("Explicit local transfer-state maintenance; media preserved");
  baseCommand(state.command("migrate").description("Preview or explicitly import old SQLite history, never file proofs"))
    .requiredOption("--from <absolute-file>","closed private legacy downloads.db")
    .option("--apply","apply the exact reviewed preview").option("--yes").option("--plan-hash <sha256>")
    .action(async (_opts,cmd)=>execute("state migrate",async()=>{
      const opts=allOptions<RuntimeOptions & {from:string;apply?:boolean;yes?:boolean;planHash?:string}>(cmd);
      const config=await resolveRuntimeConfig(opts,store);configureLogging({secrets:[config.apiKey]});
      return migrateLegacyState(config.defaultOutput,opts.from,opts);
    })());
  baseCommand(state.command("imports [source-hash]").description("List explicit imported historical records (unverified)"))
    .option("--limit <n>","records per page (1–100)",positive,20).option("--offset <n>","record offset",positive,0)
    .action(async (sourceHash:string|undefined,_opts,cmd)=>execute("state imports",async()=>{
      const opts=allOptions<RuntimeOptions & {limit:number;offset:number}>(cmd);
      const config=await resolveRuntimeConfig(opts,store);configureLogging({secrets:[config.apiKey]});
      return listLegacyImports(config.defaultOutput,sourceHash,opts.limit,opts.offset);
    })());
  baseCommand(state.command("backup").description("Publish a consistent verified local journal backup, never overwrite"))
    .requiredOption("--to <absolute-file>")
    .action(async (_opts,cmd)=>execute("state backup",async()=>{
      const opts=allOptions<RuntimeOptions & {to:string}>(cmd);
      const config=await resolveRuntimeConfig(opts,store);configureLogging({secrets:[config.apiKey]});
      return backupTransferState(config.defaultOutput,opts.to);
    })());
  baseCommand(state.command("restore").description("Preview or explicitly restore a verified same-scope backup; never touch media"))
    .requiredOption("--from <absolute-file>").option("--apply").option("--yes").option("--plan-hash <sha256>")
    .option("--pre-backup <absolute-file>","new verified backup required before replacing existing state")
    .action(async (_opts,cmd)=>execute("state restore",async()=>{
      const opts=allOptions<RuntimeOptions & {from:string;apply?:boolean;yes?:boolean;planHash?:string;preBackup?:string}>(cmd);
      const config=await resolveRuntimeConfig(opts,store);configureLogging({secrets:[config.apiKey]});
      return restoreTransferState(config.defaultOutput,opts.from,opts);
    })());
  baseCommand(state.command("reset").description("Preview or explicitly archive and reset only local transfer state"))
    .option("--apply").option("--yes").option("--plan-hash <sha256>").option("--backup-to <absolute-file>","independent verified backup required")
    .action(async (_opts,cmd)=>execute("state reset",async()=>{
      const opts=allOptions<RuntimeOptions & {apply?:boolean;yes?:boolean;planHash?:string;backupTo?:string}>(cmd);
      const config=await resolveRuntimeConfig(opts,store);configureLogging({secrets:[config.apiKey]});
      return resetTransferState(config.defaultOutput,opts);
    })());
  baseCommand(state.command("conflicts").description("List journal conflicts; no file mutation"))
    .option("--limit <n>","records per page",positive,20).option("--offset <n>","offset",positive,0)
    .action(async (_opts,cmd)=>execute("state conflicts",async()=>{
      const opts=allOptions<RuntimeOptions & {limit:number;offset:number}>(cmd);
      const config=await resolveRuntimeConfig(opts,store);configureLogging({secrets:[config.apiKey]});
      return listTransferConflicts(config.defaultOutput,opts.limit,opts.offset);
    })());
  baseCommand(state.command("acknowledge-conflict <intent-id>").description("Acknowledge only a journal block; preserve files and leave proof unverified"))
    .option("--apply").option("--yes").option("--plan-hash <sha256>")
    .action(async (id:string,_opts,cmd)=>execute("state acknowledge-conflict",async()=>{
      const opts=allOptions<RuntimeOptions & {apply?:boolean;yes?:boolean;planHash?:string}>(cmd);
      const config=await resolveRuntimeConfig(opts,store);configureLogging({secrets:[config.apiKey]});
      return acknowledgeTransferConflict(config.defaultOutput,id,opts);
    })());
  program.command("reset <scope>").option("--yes").action(async (scope: string, _opts, cmd) => execute("reset", () => {
    if (scope !== "config") throw new ConfigurationError("Use state reset for scoped transfer history only. Cache/all reset remains disabled. No files changed.");
    const opts = allOptions<{ yes?: boolean }>(cmd);
    requireYes(opts.yes);
    store.remove(selected(store, opts).name);
    return "Selected configuration and credential removed. Media and download state preserved.";
  })());

  try {
    if (!argv.length) {
      if (process.stdin.isTTY && process.stdout.isTTY && !process.env.CI) {
        const { runTui } = await import("../tui/app");
        return await runTui();
      }
      program.outputHelp();
      return 0;
    }
    const legacyFlags = ["--all", "-a", "--only", "--exclude", "-e", "--dry-run", "-d", "--resume-failed", "-R"];
    const explicit = ["tui", "profile", "setup", "login", "logout", "status", "history", "verify", "doctor", "albums", "download", "resume", "state", "reset"];
    const input = argv[0].startsWith("-") && argv.some(a => legacyFlags.includes(a)) && !argv.some(a => explicit.includes(a))
      ? ["download", ...argv] : argv;
    await program.parseAsync(input, { from: "user" });
    if (!completed) {
      if (json) return fail(command, new ConfigurationError("Select an explicit command."), json);
      program.outputHelp();
    }
    return tuiExitCode ?? 0;
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) return 0;
    return fail(command, error, json);
  } finally {
    configureLogging({ machine: false, secrets: [] });
  }
}
