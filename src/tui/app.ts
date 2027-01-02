import path from "node:path";
import { lstatSync, mkdirSync, realpathSync, promises as fs } from "node:fs";
import { X509Certificate } from "node:crypto";
import type { ImmichAlbum } from "../lib/types";
import { ProfileStore, normalizeBaseUrl, validateApiKey, validateProfileName, type Profile } from "../config/profiles";
import { resolveOutputPath } from "../config/paths";
import { explicitCredential } from "../config/credentials";
import { sanitizeForLogging } from "../lib/logger";
import { AlbumSelection } from "./albumSelection";
import { TerminalInput, type InputEvent } from "./input";
import { accent, dim, fit, fitEnd, highlight, panel, wrap, setDisplaySecrets } from "./layout";
import { Operation, WorkerError } from "./operations";
import { hasLanguagePreference, readLanguage, saveLanguage, type Language } from "./preferences";
import { TerminalSession, terminalText } from "./terminal";
import type { WorkerMessage, WorkerRequest } from "./protocol";

type Field = { id: string; label: string; value: string; secret?: boolean };
type Entry = { label: string; action: () => void };
type Menu = { kind: "menu"; title: string; description: string[]; entries: Entry[]; index: number; back: () => void };
type Form = { kind: "form"; title: string; fields: Field[]; index: number; hint: string; submit: (values: Record<string, string>) => void; back: () => void };
type View =
  | { kind: "dashboard" }
  | { kind: "busy"; title: string; logs: string[]; progress?: Extract<WorkerMessage, { type: "progress" }>; cancelling: boolean; showLog: boolean; speed: number; measuredAt: number; measuredBytes: number }
  | { kind: "message"; title: string; lines: string[]; offset: number; back: () => void }
  | Menu | Form;

interface Preview {
  albums: number; planned: number; newFiles: number; verified: number; conflicts: number;
  knownBytes: number; unknownSizes: number; sizeOverflow: boolean; conflictPaths: string[]; fingerprint: string;
}
interface Job {
  id: string; status: string; startedAt: string; planned: number; selectedAlbums: number;
  items: Record<string, number>;
}
interface History { jobs?: Job[]; total: number; offset: number }
interface Report { state: string; total: number; verifiedLocal: number; missing: number; changed: number; unsafe: number; conflicts: number; unresolvedItems: number; issues: { path: string; reason: string }[]; issuesTruncated: boolean }

export class TuiApp {
  private readonly store = new ProfileStore();
  private readonly terminal = new TerminalSession();
  private readonly input = new TerminalInput(event => this.onInput(event));
  private readonly color: boolean;
  private language: Language = readLanguage();
  private profile?: Profile;
  private sessionKey?: string;
  private selection = new AlbumSelection([]);
  private query = "";
  private searching = false;
  private view: View = { kind: "dashboard" };
  private operation?: Operation;
  private preview?: Preview;
  private jobs: Job[] = [];
  private historyOffset = 0;
  private pendingExit = false;
  private lastProgress?: Extract<WorkerMessage, { type: "progress" }>;
  private concurrency?: number;
  private maxRetries?: number;
  private timeout?: number;
  private caFile?: string;
  private returnCode = 0;
  private done?: () => void;
  private closed = false;
  private completing = false;
  private readonly pendingInput: InputEvent[] = [];

  constructor(private readonly profileName?: string, color = true) {
    this.color = color && !process.env.NO_COLOR && process.env.TERM !== "dumb";
  }

  private t(id: string, en: string): string { return this.language === "id" ? id : en; }

  async run(): Promise<number> {
    this.terminal.open();
    const onData = (data: Buffer) => this.input.write(data);
    const onResize = () => this.render();
    const stopForSignal = (code: number) => {
      this.returnCode = code;
      if (this.operation) {
        this.pendingExit = true;
        this.cancelOperation();
      } else this.done?.();
    };
    const onInterrupt = () => stopForSignal(130);
    const onTerminate = () => stopForSignal(143);
    process.stdin.on("data", onData);
    process.stdout.on("resize", onResize);
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onTerminate);
    try {
      const finished = new Promise<void>(resolve => { this.done = resolve; });
      this.profile = this.store.selected(this.profileName);
      const proceed = () => {
        if (this.profile) void this.openProfile(this.profile);
        else this.setup();
      };
      if (!hasLanguagePreference()) {
        this.menu(this.t("Pilih bahasa", "Choose language"), [
          { label: "Bahasa Indonesia", action: () => this.chooseInitialLanguage("id", proceed) },
          { label: "English", action: () => this.chooseInitialLanguage("en", proceed) },
        ], () => this.quit());
        if (this.view.kind === "menu") this.view.index = this.language === "id" ? 0 : 1;
      } else proceed();
      this.render();
      await finished;
      return this.returnCode;
    } finally {
      this.closed = true;
      this.pendingInput.length = 0;
      process.stdin.off("data", onData);
      process.stdout.off("resize", onResize);
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
      this.input.close();
      this.sessionKey = undefined;
      setDisplaySecrets([]);
      this.terminal.close();
    }
  }

  private menu(title: string, entries: Entry[], back: () => void, description: string[] = []): void {
    this.view = { kind: "menu", title, entries, index: 0, back, description };
    this.render();
  }

  private form(title: string, fields: Field[], submit: Form["submit"], back: () => void, hint = ""): void {
    this.view = { kind: "form", title, fields, index: 0, submit, back, hint };
    this.render();
  }

  private message(title: string, lines: string[], back: () => void): void {
    this.view = { kind: "message", title, lines, offset: 0, back };
    this.render();
  }

  private dashboard = (): void => {
    this.searching = false;
    this.view = { kind: "dashboard" };
    this.render();
  };

  private async start(request: WorkerRequest, title: string): Promise<unknown> {
    if (this.operation) throw new Error("Another operation is active");
    const busy: Extract<View, { kind: "busy" }> = { kind: "busy", title, logs: [], cancelling: false, showLog: false, speed: 0, measuredAt: Date.now(), measuredBytes: 0 };
    this.view = busy;
    this.lastProgress = undefined;
    const operation = new Operation(line => {
      busy.logs.push(line);
      if (busy.logs.length > 200) busy.logs.shift();
      if (this.view === busy) this.render();
    }, progress => {
      const now = Date.now();
      const elapsed = (now - busy.measuredAt) / 1000;
      if (elapsed >= 0.5) {
        const delta = progress.downloadedBytes - busy.measuredBytes;
        if (delta >= 0) busy.speed = delta / elapsed;
        busy.measuredAt = now;
        busy.measuredBytes = progress.downloadedBytes;
      }
      busy.progress = progress;
      this.lastProgress = progress;
      if (this.view === busy) this.render();
    });
    this.operation = operation;
    this.render();
    try {
      return await operation.run(request);
    } finally {
      this.operation = undefined;
      if (this.pendingExit) {
        this.done?.();
      }
    }
  }

  private request(operation: WorkerRequest["operation"]): WorkerRequest {
    if (!this.profile) throw new Error("No profile selected");
    return { operation, profile: this.profile.name, profileId: this.profile.id, baseUrl: this.profile.baseUrl,
      profileOutput: this.profile.output, output: this.profile.output,
      key: this.sessionKey, concurrency: this.concurrency, maxRetries: this.maxRetries, timeout: this.timeout, caFile: this.caFile };
  }

  private error(error: unknown, back: () => void): void {
    if (this.pendingExit) return;
    const code = error instanceof WorkerError ? error.code : "";
    const descriptions: Record<string, [string, string]> = {
      NETWORK_ERROR: ["Koneksi gagal. Periksa URL dan jaringan.", "Connection failed. Check the URL and network."],
      API_ERROR: ["Server menolak permintaan. Periksa API key dan izinnya.", "Server rejected the request. Check the API key and permissions."],
      UNSUPPORTED_IMMICH_VERSION: ["Versi Immich belum didukung.", "This Immich version is not supported."],
      STATE_PLAN_CHANGED: ["Data berubah sejak pratinjau. Muat ulang dan periksa lagi.", "Data changed since preview. Reload and review again."],
      DESTINATION_BUSY: ["Folder tujuan sedang digunakan.", "The destination is busy."],
      DESTINATION_EXISTS: ["File tujuan sudah ada dan dipertahankan.", "The destination file already exists and is preserved."],
      CANCELLATION_ERROR: ["Operasi dihentikan.", "Operation stopped."],
    };
    const translated = descriptions[code];
    const message = translated ? this.t(translated[0], translated[1])
      : error instanceof Error ? sanitizeForLogging(error.message) : this.t("Operasi gagal", "Operation failed");
    this.message(this.t("Operasi gagal", "Operation failed"), [code, terminalText(message)], back);
  }

  private cancelOperation(): void {
    if (!this.operation) return;
    this.operation.cancel();
    if (this.view.kind === "busy") this.view.cancelling = true;
    this.render();
  }

  private setup(initial: Record<string, string> = {}): void {
    const existing = new Set(this.store.read().profiles.map(profile => profile.name.toLowerCase()));
    let suggestion = "home";
    for (let suffix = 2; existing.has(suggestion.toLowerCase()); suffix++) suggestion = `home-${suffix}`;
    const previous = () => this.profile ? this.profiles() : this.quit();
    this.form(this.t("Hubungkan ke Immich", "Connect to Immich"), [
      { id: "url", label: this.t("URL server", "Server URL"), value: initial.url ?? "" },
      { id: "key", label: "API key", value: initial.key ?? "", secret: true },
      { id: "output", label: this.t("Folder tujuan", "Destination"), value: initial.output ?? resolveOutputPath(process.env.DEFAULT_OUTPUT ?? "./downloads") },
      { id: "name", label: this.t("Nama profil", "Profile name"), value: initial.name ?? suggestion },
    ], values => void this.validateSetup(values), previous,
    this.t("Tab pindah · Ctrl+F folder · Ctrl+E sertifikat CA", "Tab next · Ctrl+F folder · Ctrl+E CA certificate"));
  }

  private async validateSetup(values: Record<string, string>): Promise<void> {
    try {
      const baseUrl = normalizeBaseUrl(values.url);
      const key = validateApiKey(values.key);
      const output = resolveOutputPath(values.output);
      validateProfileName(values.name);
      if (this.store.read().profiles.some(profile => profile.name.toLowerCase() === values.name.toLowerCase())) {
        throw new Error(this.t("Nama profil sudah digunakan.", "Profile name is already in use."));
      }
      const checked = await this.start({ operation: "validate", profile: "", baseUrl, key, output, caFile: this.caFile },
        this.t("Memeriksa koneksi", "Checking connection")) as { albums: ImmichAlbum[]; serverInfo: string };
      const { albums } = checked;
      this.menu(this.t("Simpan API key?", "Save API key?"), [
        { label: this.t("Gunakan untuk sesi ini", "Use for this session"), action: () => this.finishSetup(values.name, baseUrl, output, key, false, albums) },
        { label: this.t("Simpan di perangkat", "Save on this device"), action: () => this.finishSetup(values.name, baseUrl, output, key, true, albums) },
      ], () => this.setup(values), [
        this.t("Terhubung", "Connected") + checked.serverInfo + ` · ${albums.length} ` + this.t("album", "albums"),
        this.t("Key tersimpan dalam file privat tanpa enkripsi.", "Saved keys use a private, unencrypted file."),
      ]);
    } catch (error) { this.error(error, () => this.setup(values)); }
  }

  private finishSetup(name: string, url: string, output: string, key: string, save: boolean, albums: ImmichAlbum[]): void {
    try {
      const profile = this.store.add(name, url, output, save ? key : undefined);
      this.store.use(profile.name);
      this.profile = profile;
      this.sessionKey = key;
      setDisplaySecrets([key]);
      this.selection = new AlbumSelection(albums);
      this.query = "";
      void this.loadLatest();
    } catch (error) { this.error(error, () => this.setup({ name, url, output, key })); }
  }

  private async openProfile(profile: Profile): Promise<void> {
    if (this.profile?.id !== profile.id) this.caFile = undefined;
    this.profile = profile;
    this.sessionKey = undefined;
    setDisplaySecrets([]);
    this.selection = new AlbumSelection([]);
    this.query = "";
    this.preview = undefined;
    this.jobs = [];
    try {
      const explicit = await explicitCredential({});
      if (explicit && (!process.env.IMMICH_BASE_URL || normalizeBaseUrl(process.env.IMMICH_BASE_URL) !== profile.baseUrl)) {
        throw new Error(this.t("Kredensial environment memerlukan URL server yang cocok.", "Environment credentials require a matching server URL."));
      }
      const available = explicit ?? this.store.getCredential(profile);
      if (available) setDisplaySecrets([available]);
      if (!available) { this.login(); return; }
      await this.refreshAlbums();
    } catch (error) { this.error(error, () => this.login()); }
  }

  private login(initial = ""): void {
    if (!this.profile) { this.setup(); return; }
    const profile = this.profile;
    this.form(this.t("Masukkan API key", "Enter API key"), [
      { id: "key", label: profile.name + " · API key", value: initial, secret: true },
    ], values => void this.validateLogin(values.key), () => this.profiles(),
    this.t("Key dipakai untuk sesi ini.", "The key is used for this session."));
  }

  private async validateLogin(value: string): Promise<void> {
    try {
      const key = validateApiKey(value);
      const profile = this.profile!;
      const checked = await this.start({ operation: "validate", profile: profile.name, baseUrl: profile.baseUrl,
        output: profile.output, key, caFile: this.caFile }, this.t("Memeriksa koneksi", "Checking connection")) as { albums: ImmichAlbum[]; serverInfo: string };
      const { albums } = checked;
      this.menu(this.t("Simpan API key?", "Save API key?"), [
        { label: this.t("Gunakan untuk sesi ini", "Use for this session"), action: () => this.finishLogin(key, false, albums) },
        { label: this.t("Simpan di perangkat", "Save on this device"), action: () => this.finishLogin(key, true, albums) },
      ], () => this.login(), [this.t("Key tersimpan dalam file privat tanpa enkripsi.", "Saved keys use a private, unencrypted file.")]);
    } catch (error) { this.error(error, () => this.login(value)); }
  }

  private finishLogin(key: string, save: boolean, albums: ImmichAlbum[]): void {
    try {
      if (save) this.store.setCredential(this.profile!, key);
      this.sessionKey = key;
      setDisplaySecrets([key]);
      this.selection.replace(albums);
      void this.loadLatest();
    } catch (error) { this.error(error, () => this.login()); }
  }

  private async refreshAlbums(): Promise<void> {
    try {
      const albums = await this.start(this.request("albums"), this.t("Memuat album", "Loading albums")) as ImmichAlbum[];
      const removed = this.selection.replace(albums);
      if (removed.length) this.message(this.t("Daftar diperbarui", "Albums refreshed"), [
        `${removed.length} ` + this.t("album pilihan tidak lagi tersedia.", "selected albums are no longer available."),
      ], this.dashboard);
      else void this.loadLatest();
    } catch (error) {
      this.error(error, () => this.menu(this.t("Koneksi", "Connection"), [
        { label: this.t("Coba lagi", "Retry"), action: () => void this.refreshAlbums() },
        { label: this.t("Masukkan API key", "Enter API key"), action: () => this.login() },
        { label: this.t("Ganti profil", "Change profile"), action: () => this.profiles() },
        { label: this.t("Riwayat lokal", "Local history"), action: () => void this.history() },
        { label: this.t("Verifikasi lokal", "Local verification"), action: () => void this.verify() },
        { label: this.t("Sertifikat CA", "CA certificate"), action: () => this.caSettings(() => void this.refreshAlbums()) },
      ], () => this.profiles()));
    }
  }

  private async loadLatest(): Promise<void> {
    if (this.operation || !this.profile) return;
    try {
      const history = await this.start(this.request("history"), this.t("Memuat riwayat", "Loading history")) as History;
      this.jobs = history.jobs ?? [];
      this.dashboard();
    } catch { this.dashboard(); }
  }

  private previewSelection(): void {
    if (!this.selection.selectedIds.length) {
      this.message(this.t("Pilih album", "Select albums"), [this.t("Pilih setidaknya satu album.", "Select at least one album.")], this.dashboard);
      return;
    }
    void this.loadPreview();
  }

  private async loadPreview(): Promise<void> {
    try {
      const result = await this.start({ ...this.request("preview"), albums: this.selection.selectedIds },
        this.t("Menyiapkan pratinjau", "Preparing preview")) as Preview;
      this.preview = result;
      const lines = [
        this.request("preview").output ?? "",
        `${result.albums} ${this.t("album", "albums")} · ${result.planned} ${this.t("file", "files")}`,
        `${this.t("Baru", "New")} ${result.newFiles}  ·  ${this.t("Terverifikasi", "Verified")} ${result.verified}  ·  ${this.t("Konflik", "Conflicts")} ${result.conflicts}`,
        `${this.t("Ukuran diketahui", "Known size")} ${result.sizeOverflow ? "≥ " : ""}${formatBytes(result.knownBytes)} · ${result.unknownSizes} ${this.t("ukuran tidak diketahui", "unknown sizes")}`,
      ];
      const entries: Entry[] = [];
      if (result.conflicts) entries.push({ label: this.t("Lihat konflik", "View conflicts"), action: () => this.showConflicts(result, lines) });
      entries.push({ label: this.t("Mulai unduhan", "Start download"), action: () => void this.download() });
      this.showPreview(result, lines, entries);
    } catch (error) { this.error(error, this.dashboard); }
  }

  private showConflicts(result: Preview, lines: string[]): void {
    const output = this.request("preview").output ?? "";
    this.message(this.t("Konflik", "Conflicts"), [
      this.t("File lokal dipertahankan. Periksa file berikut.", "Local files are preserved. Inspect these files."),
      ...result.conflictPaths.map(relative => path.join(output, relative)),
      ...(result.conflicts > result.conflictPaths.length ? [this.t("Daftar dipotong setelah 100 file.", "List truncated after 100 files.")] : []),
    ], () => this.showPreview(result, lines));
  }

  private showPreview(result: Preview, lines: string[], entries?: Entry[]): void {
    this.menu(this.t("Pratinjau", "Preview"), entries ?? [
      { label: this.t("Mulai unduhan", "Start download"), action: () => void this.download() },
      ...(result.conflicts ? [{ label: this.t("Lihat konflik", "View conflicts"), action: () => this.showConflicts(result, lines) }] : []),
    ], this.dashboard, lines);
  }

  private async download(jobId?: string): Promise<void> {
    try {
      if (jobId) this.preview = undefined;
      const result = await this.start({ ...this.request(jobId ? "resume" : "download"), jobId,
        albums: jobId ? undefined : this.selection.selectedIds, fingerprint: jobId ? undefined : this.preview?.fingerprint },
      jobId ? this.t("Melanjutkan unduhan", "Resuming download") : this.t("Mengunduh", "Downloading"));
      this.resultScreen(result, this.t("Unduhan selesai", "Download complete"));
    } catch (error) {
      if (this.pendingExit) return;
      if (error instanceof WorkerError && error.data) this.resultScreen(error.data, this.t("Unduhan belum selesai", "Download incomplete"));
      else if (error instanceof WorkerError && error.code === "CANCELLATION_ERROR") void this.stopped(this.lastProgress?.jobId);
      else this.error(error, () => this.history());
    }
  }

  private async stopped(jobId?: string): Promise<void> {
    try {
      const history = await this.start(this.request("history"), this.t("Memuat riwayat", "Loading history")) as History;
      const job = jobId ? history.jobs?.find(item => item.id === jobId && item.status !== "complete") : undefined;
      const entries: Entry[] = [];
      if (job) entries.push({ label: this.t("Lanjutkan unduhan", "Resume download"), action: () => void this.download(job.id) });
      entries.push({ label: this.t("Riwayat", "History"), action: () => void this.history() });
      entries.push({ label: this.t("Kembali ke album", "Back to albums"), action: this.dashboard });
      const finished = job ? (job.items.committed ?? 0) + (job.items.local_verified ?? 0) + (job.items.filtered ?? 0) : 0;
      this.menu(this.t("Unduhan dihentikan", "Download stopped"), entries, this.dashboard,
        job ? [job.id, `${finished} / ${job.planned} ` + this.t("file selesai", "files complete")] : []);
    } catch (error) { this.error(error, this.dashboard); }
  }

  private resultScreen(data: unknown, title: string): void {
    const result = data as Record<string, unknown>;
    const lines = [
      `${this.t("Direncanakan", "Planned")} ${result.planned ?? 0} · ${this.t("Berhasil", "Downloaded")} ${result.downloaded ?? 0}`,
      `${this.t("Dilewati", "Skipped")} ${result.skipped ?? 0} · ${this.t("Gagal", "Failed")} ${Math.max(0, Number(result.failed ?? 0) - (this.lastProgress?.conflicts ?? 0))} · ${this.t("Konflik", "Conflicts")} ${this.lastProgress?.conflicts ?? 0}`,
      this.profile ? this.request("history").output ?? "" : "",
    ];
    this.menu(title, [
      ...(result.status === "incomplete" && typeof result.jobId === "string"
        ? [{ label: this.t("Lanjutkan unduhan", "Resume download"), action: () => void this.download(result.jobId as string) }] : []),
      { label: this.t("Verifikasi file lokal", "Verify local files"), action: () => void this.verify() },
      { label: this.t("Riwayat", "History"), action: () => void this.history() },
      { label: this.t("Kembali ke album", "Back to albums"), action: this.dashboard },
    ], this.dashboard, lines);
  }

  private async history(offset = 0): Promise<void> {
    try {
      const history = await this.start({ ...this.request("history"), offset }, this.t("Memuat riwayat", "Loading history")) as History;
      this.jobs = history.jobs ?? [];
      this.historyOffset = offset;
      const entries: Entry[] = this.jobs.map(job => ({
        label: `${job.startedAt.slice(0, 16).replace("T", " ")}  ${job.status}  ${job.planned} ${this.t("file", "files")}`,
        action: () => this.jobDetail(job),
      }));
      if (offset > 0) entries.push({ label: this.t("← Halaman sebelumnya", "← Previous page"), action: () => void this.history(Math.max(0, offset - 20)) });
      if (offset + 20 < history.total) entries.push({ label: this.t("Halaman berikutnya →", "Next page →"), action: () => void this.history(offset + 20) });
      if (!entries.length) entries.push({ label: this.t("Belum ada pekerjaan", "No jobs yet"), action: this.dashboard });
      this.menu(this.t("Riwayat", "History"), entries, this.dashboard, [`${history.total} ${this.t("pekerjaan", "jobs")}`]);
    } catch (error) { this.error(error, this.dashboard); }
  }

  private jobDetail(job: Job): void {
    this.menu(this.t("Detail pekerjaan", "Job details"), [
      { label: this.t("Lanjutkan pekerjaan", "Resume job"), action: () => void this.download(job.id) },
      { label: this.t("Lihat file", "View files"), action: () => void this.jobItems(job.id) },
      { label: this.t("Pengaturan transfer", "Transfer settings"), action: () => this.transferSettings(() => this.jobDetail(job)) },
    ], () => void this.history(this.historyOffset), [
      job.id, `${job.status} · ${job.planned} ${this.t("file", "files")}`,
      Object.entries(job.items).map(([key, value]) => `${key}: ${value}`).join("  "),
    ]);
  }

  private async jobItems(jobId: string, offset = 0): Promise<void> {
    try {
      const data = await this.start({ ...this.request("history"), jobId, offset }, this.t("Memuat detail", "Loading details")) as { items: { path: string; status: string; errorCode?: string }[]; total: number };
      const entries: Entry[] = data.items.map(item => ({
        label: `${item.status}  ${item.path}`,
        action: () => this.message(this.t("Detail file", "File details"), [
          item.path, item.status, item.errorCode ?? "",
          ...(item.status === "conflict" || item.errorCode === "DESTINATION_EXISTS"
            ? [this.t("Periksa file di folder tujuan. File lokal dipertahankan.", "Inspect the destination file. The local file is preserved.")] : []),
        ], () => void this.jobItems(jobId, offset)),
      }));
      if (offset > 0) entries.push({ label: this.t("← Halaman sebelumnya", "← Previous page"), action: () => void this.jobItems(jobId, Math.max(0, offset - 20)) });
      if (offset + 20 < data.total) entries.push({ label: this.t("Halaman berikutnya →", "Next page →"), action: () => void this.jobItems(jobId, offset + 20) });
      if (!entries.length) entries.push({ label: this.t("Tidak ada file", "No files"), action: () => void this.history(this.historyOffset) });
      this.menu(this.t("File pekerjaan", "Job files"), entries, () => void this.history(this.historyOffset), [
        `${offset + 1}–${Math.min(offset + data.items.length, data.total)} / ${data.total}`,
      ]);
    } catch (error) { this.error(error, () => void this.history(this.historyOffset)); }
  }

  private async doctor(): Promise<void> {
    try {
      const result = await this.start(this.request("doctor"), this.t("Memeriksa koneksi", "Checking connection")) as {
        destination: string; output: string; serverInfo?: string; albumCount: number;
      };
      const destination = {
        available: this.t("Tersedia", "Available"),
        "not-created": this.t("Belum dibuat", "Not created"),
        invalid: this.t("Tidak valid", "Invalid"),
        unavailable: this.t("Tidak dapat diakses", "Unavailable"),
      }[result.destination] ?? result.destination;
      this.message(this.t("Diagnostik", "Diagnostics"), [
        this.t("Server terhubung", "Server connected") + (result.serverInfo ?? ""),
        `${result.albumCount} ${this.t("album dapat diakses", "accessible albums")}`,
        `${this.t("Folder tujuan", "Destination")}  ${destination}`, result.output,
      ], this.dashboard);
    } catch (error) { this.error(error, this.dashboard); }
  }

  private async verify(): Promise<void> {
    try {
      const report = await this.start(this.request("verify"), this.t("Memeriksa file lokal", "Verifying local files")) as Report;
      this.verifyResult(report);
    } catch (error) {
      if (error instanceof WorkerError && error.data) this.verifyResult(error.data as Report);
      else this.error(error, this.dashboard);
    }
  }

  private verifyResult(report: Report): void {
    this.message(this.t("Verifikasi lokal", "Local verification"), [
      `${this.t("Diperiksa", "Checked")} ${report.total} · ${this.t("Cocok", "Verified")} ${report.verifiedLocal}`,
      `${this.t("Hilang", "Missing")} ${report.missing} · ${this.t("Berubah", "Changed")} ${report.changed} · ${this.t("Tidak aman", "Unsafe")} ${report.unsafe}`,
      `${this.t("Konflik", "Conflicts")} ${report.conflicts} · ${this.t("Belum selesai", "Unresolved")} ${report.unresolvedItems}`,
      ...report.issues.map(issue => `${issue.reason}  ${issue.path}`),
      ...(report.issuesTruncated ? [this.t("Daftar masalah dipotong.", "Issue list truncated.")] : []),
      ...(report.state === "no-proofs" ? [this.t("Tidak ada bukti file.", "No file proofs found.")] : []),
    ], this.dashboard);
  }

  private profiles(): void {
    try {
      const profiles = this.store.read().profiles;
      const entries = profiles.map(profile => ({
        label: `${profile.id === this.profile?.id ? "●" : "○"}  ${profile.name}  ·  ${profile.baseUrl}`,
        action: () => this.profileActions(profile),
      }));
      entries.push({ label: this.t("+ Tambah profil", "+ Add profile"), action: () => this.setup() });
      this.menu(this.t("Profil", "Profiles"), entries, this.profile ? this.dashboard : () => this.quit());
    } catch (error) { this.error(error, () => this.quit()); }
  }

  private profileActions(profile: Profile): void {
    this.menu(profile.name, [
      { label: this.t("Gunakan profil", "Use profile"), action: () => { this.store.use(profile.name); void this.openProfile(profile); } },
      { label: this.t("Edit profil", "Edit profile"), action: () => this.editProfile(profile) },
      { label: this.t("Hapus API key tersimpan", "Remove saved API key"), action: () => this.confirm(
        this.t("Hapus API key tersimpan?", "Remove saved API key?"), () => {
          this.store.logout(profile);
          if (this.profile?.id === profile.id) {
            this.sessionKey = undefined;
            setDisplaySecrets([]);
            this.selection = new AlbumSelection([]);
            this.login();
          } else this.profiles();
        }, () => this.profileActions(profile)) },
      { label: this.t("Hapus profil", "Remove profile"), action: () => this.confirm(
        this.t("Hapus profil dan API key?", "Remove profile and saved key?"), () => {
          this.store.remove(profile.name);
          if (this.profile?.id === profile.id) { this.profile = undefined; this.sessionKey = undefined; }
          this.profiles();
        }, () => this.profileActions(profile),
        [this.t("Media dan riwayat tetap tersimpan.", "Media and history are preserved.")]) },
    ], () => this.profiles(), [profile.baseUrl, profile.output]);
  }

  private editProfile(profile: Profile): void {
    this.form(this.t("Edit profil", "Edit profile"), [
      { id: "url", label: this.t("URL server", "Server URL"), value: profile.baseUrl },
      { id: "output", label: this.t("Folder tujuan", "Destination"), value: profile.output },
    ], values => {
      try {
        const updated = this.store.edit(profile.name, { baseUrl: values.url, output: values.output });
        if (this.profile?.id === updated.id) {
          this.preview = undefined;
          if (updated.baseUrl !== profile.baseUrl) {
            this.sessionKey = undefined;
            void this.openProfile(updated);
            return;
          }
          this.profile = updated;
          this.jobs = [];
        }
        this.profiles();
      } catch (error) { this.error(error, () => this.editProfile(profile)); }
    }, () => this.profileActions(profile), this.t("Keluar sebelum mengubah URL. Ctrl+F pilih folder.", "Log out before changing URL. Ctrl+F browses folders."));
  }

  private settings(): void {
    const current = [
      `${this.t("Paralel", "Concurrency")}  ${this.concurrency ?? process.env.IMMICH_CONCURRENCY ?? 5}`,
      `${this.t("Retry", "Retries")}  ${this.maxRetries ?? process.env.IMMICH_MAX_RETRIES ?? 3}`,
      `Timeout  ${(this.timeout ?? Number(process.env.IMMICH_DOWNLOAD_TIMEOUT || 180000)) / 1000}s`,
      `CA  ${this.caFile ?? process.env.NODE_EXTRA_CA_CERTS ?? this.t("Sistem", "System")}`,
    ];
    this.menu(this.t("Pengaturan", "Settings"), [
      { label: this.t("Transfer", "Transfers"), action: () => this.transferSettings() },
      { label: this.t("Folder tujuan", "Destination"), action: () => this.destinationSettings() },
      { label: this.t("Sertifikat CA", "CA certificate"), action: () => this.caSettings(() => this.settings()) },
      { label: this.t("Bahasa", "Language"), action: () => this.languageMenu() },
      { label: this.t("Diagnostik", "Diagnostics"), action: () => void this.doctor() },
      { label: this.t("Kembalikan default sesi", "Reset session overrides"), action: () => {
        this.concurrency = undefined; this.maxRetries = undefined; this.timeout = undefined; this.caFile = undefined; this.settings();
      } },
    ], this.dashboard, current);
  }

  private destinationSettings(): void {
    if (!this.profile) return;
    const profile = this.profile;
    this.form(this.t("Folder tujuan", "Destination"), [
      { id: "output", label: this.t("Folder tujuan", "Destination"), value: profile.output },
    ], values => {
      try {
        this.profile = this.store.edit(profile.name, { output: values.output });
        this.preview = undefined;
        this.jobs = [];
        this.settings();
      } catch (error) { this.error(error, () => this.destinationSettings()); }
    }, () => this.settings(), this.t("Ctrl+F pilih folder", "Ctrl+F browse folders"));
  }

  private transferSettings(back: () => void = () => this.settings()): void {
    this.form(this.t("Pengaturan transfer", "Transfer settings"), [
      { id: "concurrency", label: this.t("Paralel (1–50)", "Concurrency (1–50)"), value: String(this.concurrency ?? process.env.IMMICH_CONCURRENCY ?? 5) },
      { id: "retries", label: this.t("Retry (0–10)", "Retries (0–10)"), value: String(this.maxRetries ?? process.env.IMMICH_MAX_RETRIES ?? 3) },
      { id: "timeout", label: this.t("Timeout detik (5–600)", "Timeout seconds (5–600)"), value: String((this.timeout ?? Number(process.env.IMMICH_DOWNLOAD_TIMEOUT || 180000)) / 1000) },
    ], values => {
      const concurrency = Number(values.concurrency), retries = Number(values.retries), seconds = Number(values.timeout);
      if (!/^\d+$/.test(values.concurrency) || !/^\d+$/.test(values.retries) || !/^\d+$/.test(values.timeout)
        || concurrency < 1 || concurrency > 50 || retries < 0 || retries > 10 || seconds < 5 || seconds > 600) {
        this.message(this.t("Nilai tidak valid", "Invalid value"), [this.t("Periksa batas angka pada setiap field.", "Check the range of each field.")], () => this.transferSettings(back));
        return;
      }
      this.concurrency = concurrency; this.maxRetries = retries; this.timeout = seconds * 1000; back();
    }, back);
  }

  private caSettings(back: () => void, checkCurrent = true): void {
    this.form(this.t("Sertifikat CA privat", "Private CA certificate"), [
      { id: "path", label: this.t("Path file PEM, kosong untuk sistem", "PEM path, empty for system"), value: this.caFile ?? "" },
    ], values => void this.setCA(values.path, back, checkCurrent), back);
  }

  private async setCA(value: string, back: () => void, checkCurrent: boolean): Promise<void> {
    const previous = this.caFile;
    try {
      if (!value.trim()) { this.caFile = undefined; back(); return; }
      const file = path.resolve(value.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
      const data = await fs.readFile(file, "utf8");
      if (data.length > 1_000_000) throw new Error("Certificate file too large");
      const certificates = data.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
      if (!certificates?.length) throw new Error("No PEM certificates found");
      certificates.forEach(certificate => {
        if (!new X509Certificate(certificate).ca) throw new Error("Certificate is not a CA");
      });
      this.caFile = file;
      if (checkCurrent && this.profile) await this.start(this.request("albums"), this.t("Memeriksa koneksi", "Checking connection"));
      back();
    } catch (error) { this.caFile = previous; this.error(error, () => this.caSettings(back, checkCurrent)); }
  }

  private languageMenu(): void {
    this.menu(this.t("Bahasa", "Language"), [
      { label: "Bahasa Indonesia", action: () => this.setLanguage("id") },
      { label: "English", action: () => this.setLanguage("en") },
    ], () => this.settings());
  }

  private chooseInitialLanguage(language: Language, proceed: () => void): void {
    this.language = language;
    try { saveLanguage(language); proceed(); }
    catch (error) { this.error(error, proceed); }
  }

  private setLanguage(language: Language): void {
    this.language = language;
    try { saveLanguage(language); this.settings(); }
    catch (error) { this.error(error, () => this.settings()); }
  }

  private async completeFolder(view: Form, field: Field): Promise<void> {
    const original = field.value;
    try {
      const target = resolveOutputPath(original);
      try {
        const info = await fs.stat(target);
        if (info.isDirectory()) {
          if (this.view === view && view.fields[view.index] === field && field.value === original) {
            view.index = (view.index + 1) % view.fields.length;
            this.render();
          }
          return;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const parent = path.dirname(target);
      const prefix = path.basename(target).toLowerCase();
      const entries = (await fs.readdir(parent, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && entry.name.toLowerCase().startsWith(prefix))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (this.view !== view || view.fields[view.index] !== field || field.value !== original) return;
      if (entries.length === 1) {
        field.value = path.join(parent, entries[0].name);
        this.render();
      } else if (entries.length > 1) {
        this.menu(this.t("Lengkapi folder", "Complete folder"), entries.map(entry => ({
          label: entry.name + "/",
          action: () => { field.value = path.join(parent, entry.name); this.view = view; this.render(); },
        })), () => { this.view = view; this.render(); }, [parent]);
      } else {
        view.index = (view.index + 1) % view.fields.length;
        this.render();
      }
    } catch (error) {
      if (this.view === view) this.error(error, () => { this.view = view; this.render(); });
    }
  }

  private async browseFolder(location: string, select: (folder: string) => void, back: () => void): Promise<void> {
    try {
      let current = resolveOutputPath(location || ".");
      while (true) {
        try {
          const info = await fs.lstat(current);
          if (info.isSymbolicLink()) throw new Error("Folder cannot be a symbolic link.");
          if (!info.isDirectory()) current = path.dirname(current);
          else { current = await fs.realpath(current); break; }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          const parent = path.dirname(current);
          if (parent === current) throw error;
          current = parent;
        }
      }
      const entries = await fs.readdir(current, { withFileTypes: true });
      const directories = entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
        .sort((a, b) => a.name.localeCompare(b.name));
      const actions: Entry[] = [
        { label: this.t("Pilih folder ini", "Select this folder"), action: () => select(current) },
        { label: "..", action: () => void this.browseFolder(path.dirname(current), select, back) },
        { label: this.t("+ Folder baru", "+ New folder"), action: () => this.newFolder(current, select, back) },
        ...directories.map(entry => ({ label: entry.name + "/", action: () => void this.browseFolder(path.join(current, entry.name), select, back) })),
      ];
      this.menu(this.t("Pilih folder", "Choose folder"), actions, back, [current]);
    } catch (error) { this.error(error, back); }
  }

  private newFolder(parent: string, select: (folder: string) => void, back: () => void): void {
    const parentInfo = lstatSync(parent);
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || realpathSync(parent) !== parent) {
      throw new Error("Folder parent is unsafe.");
    }
    this.form(this.t("Folder baru", "New folder"), [{ id: "name", label: this.t("Nama folder", "Folder name"), value: "" }], values => {
      const name = values.name.trim();
      if (!name || name === "." || name === ".." || path.basename(name) !== name || /[\\/\x00-\x1f]/.test(name)) {
        this.message(this.t("Nama tidak valid", "Invalid name"), [], () => this.newFolder(parent, select, back)); return;
      }
      const directory = path.join(parent, name);
      this.confirm(this.t("Buat folder?", "Create folder?"), () => {
        const current = lstatSync(parent);
        if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== parentInfo.dev
            || current.ino !== parentInfo.ino || realpathSync(parent) !== parent) throw new Error("Folder parent changed.");
        mkdirSync(directory, { mode: 0o700 });
        select(directory);
      }, () => this.newFolder(parent, select, back), [directory]);
    }, () => void this.browseFolder(parent, select, back));
  }

  private confirm(title: string, yes: () => void, back: () => void, description: string[] = []): void {
    this.menu(title, [
      { label: this.t("Batal", "Cancel"), action: back },
      { label: this.t("Ya, lanjutkan", "Yes, continue"), action: () => { try { yes(); } catch (error) { this.error(error, back); } } },
    ], back, description);
  }

  private help(): void {
    this.message(this.t("Bantuan keyboard", "Keyboard help"), [
      "/      " + this.t("Cari album", "Search albums"),
      "Space  " + this.t("Pilih album", "Select album"),
      "Ctrl+A " + this.t("Pilih hasil pencarian", "Select search results"),
      "A      " + this.t("Pilih seluruh koleksi", "Select all albums"),
      "I      " + this.t("Detail album", "Album details"),
      "P      " + this.t("Profil", "Profiles") + "      H  " + this.t("Riwayat", "History"),
      "S      " + this.t("Pengaturan", "Settings") + "  V  " + this.t("Verifikasi", "Verify"),
      "R      " + this.t("Muat ulang", "Refresh") + "  Q  " + this.t("Keluar", "Quit"),
      "J      " + this.t("Pekerjaan terakhir", "Latest job") + "   D  " + this.t("Diagnostik", "Diagnostics"),
    ], this.dashboard);
  }

  private detail(): void {
    const album = this.selection.focused;
    if (!album) return;
    this.message(album.albumName || this.t("Tanpa nama", "Untitled"), [
      album.id, `${album.assetCount} ${this.t("aset", "assets")}`,
      ...(album.updatedAt ? [`${this.t("Diperbarui", "Updated")}  ${album.updatedAt}`] : []),
    ], this.dashboard);
  }

  private quit(): void {
    if (this.operation) { this.pendingExit = true; this.cancelOperation(); }
    else this.done?.();
  }

  private onInput(event: InputEvent): void {
    if (this.closed) return;
    try {
      if (event.key === "ctrl-c") {
        if (this.operation) this.cancelOperation();
        else { this.returnCode = 130; this.quit(); }
        return;
      }
      if (this.completing) {
        if (this.pendingInput.length < 100) this.pendingInput.push(event);
        return;
      }
      const view = this.view;
      if (view.kind === "busy") {
        if (event.key === "escape") this.confirmCancel(view);
        else if (event.key === "text" && event.text?.toLowerCase() === "l") {
          view.showLog = !view.showLog;
          this.render();
        }
        return;
      }
      if (view.kind === "message") {
        if (event.key === "escape" || event.key === "enter") view.back();
        else if (event.key === "up") view.offset = Math.max(0, view.offset - 1);
        else if (event.key === "down") {
          const width = Math.max(1, this.terminal.size.columns - 3);
          const length = view.lines.flatMap(line => wrap(line, width)).length;
          view.offset = Math.min(Math.max(0, length - 1), view.offset + 1);
        }
        this.render();
        return;
      }
      if (view.kind === "menu") {
        if (event.key === "up") view.index = Math.max(0, view.index - 1);
        else if (event.key === "down") view.index = Math.min(view.entries.length - 1, view.index + 1);
        else if (event.key === "enter") view.entries[view.index]?.action();
        else if (event.key === "escape") view.back();
        this.render(); return;
      }
      if (view.kind === "form") {
        const field = view.fields[view.index];
        if (field.id === "url" && ["backspace", "ctrl-u", "text", "paste"].includes(event.key)) {
          const secret = view.fields.find(item => item.id === "key");
          if (secret) secret.value = "";
        }
        if (event.key === "ctrl-f" && field.id === "output") {
          void this.browseFolder(field.value, directory => { field.value = directory; this.view = view; this.render(); }, () => { this.view = view; this.render(); });
        } else if (event.key === "ctrl-e") {
          this.caSettings(() => { this.view = view; this.render(); }, false);
        } else if (event.key === "tab" && field.id === "output") {
          this.completing = true;
          void this.completeFolder(view, field).finally(() => {
            this.completing = false;
            while (!this.completing && this.pendingInput.length) this.onInput(this.pendingInput.shift()!);
          });
        } else if (event.key === "tab" || event.key === "down") view.index = (view.index + 1) % view.fields.length;
        else if (event.key === "up") view.index = (view.index + view.fields.length - 1) % view.fields.length;
        else if (event.key === "escape") view.back();
        else if (event.key === "backspace") field.value = Array.from(field.value).slice(0, -1).join("");
        else if (event.key === "ctrl-u") field.value = "";
        else if (event.key === "enter") {
          if (view.index < view.fields.length - 1) view.index++;
          else view.submit(Object.fromEntries(view.fields.map(item => [item.id, item.value])));
        } else if ((event.key === "text" || event.key === "paste") && event.text) field.value = (field.value + event.text).slice(0, 4096);
        this.render(); return;
      }
      if (this.searching) {
        if (event.key === "ctrl-a") {
          this.selection.selectVisible();
          this.searching = false;
          this.render();
          return;
        }
        if (event.key === "escape") { this.query = ""; this.searching = false; }
        else if (event.key === "enter") this.searching = false;
        else if (event.key === "backspace") this.query = Array.from(this.query).slice(0, -1).join("");
        else if (event.key === "ctrl-u") this.query = "";
        else if ((event.key === "text" || event.key === "paste") && event.text) this.query = (this.query + event.text).slice(0, 256);
        this.selection.search(this.query); this.render(); return;
      }
      if (event.key === "escape" && this.query) { this.query = ""; this.selection.search(""); }
      else if (event.key === "up") this.selection.move(-1);
      else if (event.key === "down") this.selection.move(1);
      else if (event.key === "ctrl-a") this.selection.selectVisible();
      else if (event.key === "enter") this.previewSelection();
      else if (event.key === "text") {
        const key = event.text?.toLowerCase();
        if (key === " ") this.selection.toggleFocused();
        else if (key === "/") this.searching = true;
        else if (key === "a") this.confirm(this.t("Pilih seluruh koleksi?", "Select all albums?"), () => { this.selection.selectAll(); this.dashboard(); }, this.dashboard);
        else if (key === "p") this.profiles();
        else if (key === "h") void this.history();
        else if (key === "j") {
          const job = this.jobs.find(item => item.status !== "complete");
          if (job) this.jobDetail(job);
        }
        else if (key === "s") this.settings();
        else if (key === "v") void this.verify();
        else if (key === "r") void this.refreshAlbums();
        else if (key === "d") void this.doctor();
        else if (key === "i") this.detail();
        else if (key === "?") this.help();
        else if (key === "q") this.quit();
      }
      this.render();
    } catch (error) { this.error(error, this.dashboard); }
  }

  private confirmCancel(busy: Extract<View, { kind: "busy" }>): void {
    this.menu(this.t("Hentikan operasi?", "Stop operation?"), [
      { label: this.t("Lanjutkan", "Continue"), action: () => { this.view = busy; this.render(); } },
      { label: this.t("Hentikan", "Stop"), action: () => { this.view = busy; this.cancelOperation(); } },
    ], () => { this.view = busy; this.render(); });
  }

  private render(): void {
    if (this.closed) return;
    const { columns, rows } = this.terminal.size;
    const width = Math.max(1, columns - 1);
    if (columns < 40 || rows < 12) {
      this.terminal.draw([this.t("Perbesar terminal ke 40 × 12. Ctrl+C keluar.", "Resize terminal to 40 × 12. Ctrl+C exits.")]);
      return;
    }
    const profileWidth = Math.min(20, Math.floor(width / 4));
    const profileLabel = this.profile ? this.profile.name + (columns >= 80 && this.view.kind === "dashboard" ? " · ●" : "") : "";
    const header = accent(fit(" Immich  /  " + this.title(), width - profileWidth), this.color)
      + dim(fit(profileLabel, profileWidth), this.color);
    const lines = [header, dim("─".repeat(width), this.color)];
    const available = Math.max(1, rows - 5);
    if (this.view.kind === "dashboard") this.renderDashboard(lines, width, available);
    else if (this.view.kind === "menu") {
      const view = this.view;
      for (const line of view.description) lines.push("  " + fit(line, width - 2));
      if (view.description.length) lines.push("");
      const room = Math.max(1, available - view.description.length - 1);
      const start = Math.max(0, Math.min(view.index - room + 1, view.entries.length - room));
      view.entries.slice(start, start + room).forEach((entry, i) => {
        const text = fit("  " + (start + i === view.index ? "›  " : "   ") + entry.label, width);
        lines.push(start + i === view.index ? highlight(text, this.color) : text);
      });
    } else if (this.view.kind === "form") {
      const view = this.view;
      const setup = width >= 79 && view.fields.some(field => field.id === "url")
        && view.fields.some(field => field.id === "key");
      const formWidth = setup ? 47 : width;
      const sideWidth = width - formWidth;
      const side = [
        this.t("API key Immich", "Immich API key"), "",
        this.t("Izin yang diperlukan", "Required permissions"),
        "album.read", "asset.download", "asset.read  (Immich v3+)", "",
        this.t("Kunci hanya untuk membaca", "Read-only permissions"),
        this.t("album dan mengunduh aset.", "and downloading originals."),
      ];
      const formLines: string[] = [];
      const visibleFields = Math.max(1, Math.floor(available / 3));
      const start = Math.max(0, Math.min(view.index - visibleFields + 1, view.fields.length - visibleFields));
      for (const [offset, field] of view.fields.slice(start, start + visibleFields).entries()) {
        const index = start + offset;
        formLines.push(dim("  " + fit(field.label, formWidth - 2), this.color));
        const value = field.secret && field.value ? "•".repeat(Math.min(field.value.length, 20)) : field.value;
        const text = "  " + fitEnd(value + (index === view.index ? "▏" : ""), formWidth - 2);
        formLines.push(index === view.index ? highlight(text, this.color) : text);
        formLines.push(fit("", formWidth));
      }
      for (const [index, line] of formLines.entries()) {
        lines.push(line + (setup ? panel(fit("  " + (side[index] ?? ""), sideWidth), this.color) : ""));
      }
      if (view.hint && lines.length < rows - 3) lines.push(dim("  " + fit(view.hint, width - 2), this.color));
    } else if (this.view.kind === "busy") {
      lines.push("  " + this.view.title + (this.view.cancelling ? " …" : ""));
      if (this.view.progress) {
        const p = this.view.progress;
        const n = p.total ? Math.min(100, Math.floor(p.current * 100 / p.total)) : 0;
        lines.push("", "  " + fit(`[${"█".repeat(Math.floor(n / 5))}${"░".repeat(20 - Math.floor(n / 5))}]  ${n}%  ${p.current}/${p.total}`, width - 2));
        if (p.active.length || p.skipped || p.failed || this.view.title !== this.t("Memeriksa file lokal", "Verifying local files")) {
          lines.push("  " + fit(`${this.t("Berhasil", "Downloaded")} ${p.downloaded}   ${this.t("Dilewati", "Skipped")} ${p.skipped}   ${this.t("Gagal", "Failed")} ${p.failed - p.conflicts}   ${this.t("Konflik", "Conflicts")} ${p.conflicts}`, width - 2));
        }
        if (this.view.speed > 0) {
          const bytesRemaining = this.preview && this.preview.verified === 0 && this.preview.conflicts === 0 && this.preview.unknownSizes === 0 && !this.preview.sizeOverflow
            ? this.preview.knownBytes - p.downloadedBytes : 0;
          const eta = bytesRemaining > 0 ? Math.ceil(bytesRemaining / this.view.speed) : 0;
          lines.push("  " + fit(`${formatBytes(this.view.speed)}/s${eta > 0 ? `   ${this.t("Sisa", "Remaining")} ≈ ${eta}s` : ""}`, width - 2));
        }
        for (const file of p.active.slice(0, 3)) {
          const size = file.totalBytes ? `${formatBytes(file.bytes)} / ${formatBytes(file.totalBytes)}` : formatBytes(file.bytes);
          lines.push("  " + fit(`${file.name}   ${size}${file.attempt > 1 ? `  #${file.attempt}` : ""}`, width - 2));
        }
      }
      lines.push("");
      const room = Math.max(0, available - lines.length);
      if (this.view.showLog && room) {
        for (const line of this.view.logs.slice(-room)) lines.push(dim("  " + fit(line, width - 2), this.color));
      }
    } else {
      const wrapped = this.view.lines.flatMap(line => wrap(line, width - 2));
      for (const line of wrapped.slice(this.view.offset, this.view.offset + available)) lines.push("  " + fit(line, width - 2));
    }
    if (lines.length > rows - 3) lines.length = rows - 3;
    while (lines.length < rows - 3) lines.push("");
    lines.push(dim("─".repeat(width), this.color), fit(this.footer(), width));
    this.terminal.draw(lines);
  }

  private title(): string {
    switch (this.view.kind) {
      case "dashboard": return this.t("Album", "Albums");
      case "busy": return this.view.title;
      case "menu": case "form": case "message": return this.view.title;
    }
  }

  private footer(): string {
    switch (this.view.kind) {
      case "dashboard": return this.searching ? " Enter  OK   Esc  " + this.t("Kembali", "Back") : " ↑↓  " + this.t("Navigasi", "Navigate") + "   Space  " + this.t("Pilih", "Select") + "   Enter  " + this.t("Pratinjau", "Preview") + "   ?  " + this.t("Bantuan", "Help");
      case "busy": return " L  " + this.t("Aktivitas", "Activity") + "   Esc  " + this.t("Batalkan", "Cancel") + "   Ctrl+C  " + this.t("Hentikan", "Stop");
      case "form": return " Tab  " + this.t("Pindah", "Next") + "   Enter  " + this.t("Lanjut", "Continue") + "   Ctrl+U  " + this.t("Hapus", "Clear") + "   Esc  " + this.t("Kembali", "Back");
      case "menu": return " ↑↓  " + this.t("Navigasi", "Navigate") + "   Enter  " + this.t("Pilih", "Select") + "   Esc  " + this.t("Kembali", "Back");
      case "message": return " ↑↓  " + this.t("Gulir", "Scroll") + "   Enter / Esc  " + this.t("Kembali", "Back");
    }
  }

  private renderDashboard(lines: string[], width: number, available: number): void {
    const visible = this.selection.visible;
    const focus = this.selection.focused;
    const wide = width >= 79;
    const left = wide ? 47 : width;
    const right = width - left;
    const duplicates = new Map<string, number>();
    for (const album of visible) duplicates.set(album.albumName, (duplicates.get(album.albumName) ?? 0) + 1);
    const focusIndex = Math.max(0, visible.findIndex(album => album.id === focus?.id));
    const count = Math.max(1, available - 4);
    const start = Math.max(0, Math.min(focusIndex - count + 1, visible.length - count));
    const detail = [
      focus ? (focus.albumName || this.t("Tanpa nama", "Untitled")) : this.t("Tidak ada album", "No albums"),
      focus ? `${focus.assetCount} ${this.t("aset", "assets")}` : "",
      focus?.updatedAt ? focus.updatedAt.slice(0, 10) : "",
      "",
      this.t("Pilihan", "Selection"),
      `${this.selection.selectedIds.length} ${this.t("album", "albums")}`,
      ...this.selection.selectedAlbums.slice(0, 2).map(album => `${album.albumName || this.t("Tanpa nama", "Untitled")} · ${album.assetCount}`),
      ...(this.selection.hiddenCount ? [`${this.selection.hiddenCount} ${this.t("di luar filter", "outside filter")}`] : []),
      "",
      this.t("Tujuan", "Destination"),
      this.profile ? this.request("history").output ?? "" : "",
      "",
      this.t("Enter  Pratinjau", "Enter  Preview"),
      "P  " + this.t("Profil", "Profiles") + "   H  " + this.t("Riwayat", "History"),
    ];
    const pending = this.jobs.find(job => job.status !== "complete");
    if (pending) {
      const completed = (pending.items.committed ?? 0) + (pending.items.local_verified ?? 0) + (pending.items.filtered ?? 0);
      lines.push(accent(fit(" J  " + this.t("Lanjutkan pekerjaan", "Resume job") + `  ·  ${completed}/${pending.planned}`, width), this.color));
    }
    lines.push(dim(fit(" / " + this.query + (this.searching ? "▏" : ""), left), this.color) + (wide ? dim(fit("  " + this.t("Detail", "Details"), right), this.color) : ""));
    lines.push(dim(fit("  " + this.t("Nama", "Name"), left), this.color) + (wide ? fit("", right) : ""));
    for (let i = 0; i < count; i++) {
      const album = visible[start + i];
      let leftLine = fit("", left);
      if (!album && !visible.length && i === 0) {
        leftLine = fit("  " + (this.query ? this.t("Tidak ada hasil.", "No matching albums.") : this.t("Belum ada album.", "No albums found.")), left);
      } else if (!album && !visible.length && i === 1) {
        leftLine = fit("  " + (this.query ? this.t("Esc hapus pencarian", "Esc clears search") : this.t("R muat ulang · P profil", "R refresh · P profiles")), left);
      }
      if (album) {
        const selected = this.selection.isSelected(album.id) ? "■" : "□";
        let duplicate = "";
        if ((duplicates.get(album.albumName) ?? 0) > 1) {
          const peers = visible.filter(item => item.albumName === album.albumName && item.id !== album.id);
          let length = 8;
          while (length < album.id.length && peers.some(item => item.id.slice(0, length) === album.id.slice(0, length))) length++;
          duplicate = " · " + album.id.slice(0, length);
        }
        const label = album.albumName || this.t("Tanpa nama", "Untitled");
        const countText = String(album.assetCount);
        const availableName = Math.max(1, left - 7 - countText.length);
        const suffixWidth = Math.min(duplicate.length, Math.max(0, availableName - 1));
        const name = fit(label, availableName - suffixWidth) + fitEnd(duplicate, suffixWidth);
        leftLine = "  " + selected + " " + name + " " + countText;
        leftLine = fit(leftLine, left);
        if (album.id === focus?.id) leftLine = highlight(leftLine, this.color);
      }
      const rightLine = wide ? panel(fit("  " + (detail[i] ?? ""), right), this.color) : "";
      lines.push(leftLine + rightLine);
    }
    lines.push(dim(fit(` ${this.selection.selectedIds.length} ${this.t("dipilih", "selected")} · ${visible.length} ${this.t("ditampilkan", "shown")}${this.selection.hiddenCount ? ` · ${this.selection.hiddenCount} ${this.t("tersembunyi", "hidden")}` : ""}`, left), this.color));
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

export async function runTui(profile?: string, color = true): Promise<number> {
  return new TuiApp(profile, color).run();
}
