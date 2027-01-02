import path from "node:path";
import { randomUUID } from "node:crypto";
import { ConfigurationError } from "../lib/errors";
import { existsRegularFile, readPrivateFile, writePrivateFile, removePrivateFile, withPrivateLock, ensurePrivateDirectory } from "./privateFiles";
import { resolveAppPaths, resolveOutputPath, type AppPaths } from "./paths";

export interface Profile {
  id: string;
  name: string;
  baseUrl: string;
  output: string;
}
interface ProfileDocument {
  schemaVersion: 1;
  active: string | null;
  profiles: Profile[];
}

const validName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeBaseUrl(input: string): string {
  try {
    const url = new URL(input);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href.includes("?") || url.href.includes("#")) throw Error();
    return url.href.replace(/\/+$/, "").replace(/\/api$/, "");
  } catch {
    throw new ConfigurationError("Server URL must be an HTTP(S) URL without credentials, query or fragment.");
  }
}

export function validateProfileName(name: string): void {
  if (!validName.test(name)) throw new ConfigurationError("Profile name must contain 1–64 letters, digits, underscores or hyphens.");
}

function validateProfile(profile: Profile): Profile {
  if (!profile || typeof profile.id !== "string" || !validId.test(profile.id) ||
      typeof profile.name !== "string" || typeof profile.baseUrl !== "string" ||
      typeof profile.output !== "string" || !path.isAbsolute(profile.output)) {
    throw new ConfigurationError("Profile configuration is invalid.");
  }
  validateProfileName(profile.name);
  if (normalizeBaseUrl(profile.baseUrl) !== profile.baseUrl) throw new ConfigurationError("Profile URL is not canonical.");
  return { id: profile.id, name: profile.name, baseUrl: profile.baseUrl, output: profile.output };
}

export class ProfileStore {
  constructor(private readonly providedPaths?: AppPaths) {}

  get paths(): AppPaths { return this.providedPaths ?? resolveAppPaths(); }

  private get file(): string { return path.join(this.paths.config, "profiles.json"); }
  private get lock(): string { return path.join(this.paths.config, "profiles.lock"); }
  private secretPath(id: string): string {
    if (!validId.test(id)) throw new ConfigurationError("Invalid profile identity.");
    return path.join(this.paths.config, "credentials", id + ".key");
  }

  read(): ProfileDocument {
    if (!existsRegularFile(this.file)) return { schemaVersion: 1, active: null, profiles: [] };
    let parsed: ProfileDocument;
    try {
      ensurePrivateDirectory(this.paths.config);
      parsed = JSON.parse(readPrivateFile(this.file, 1024 * 1024));
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.profiles) || parsed.profiles.length > 1000) throw Error();
      const profiles = parsed.profiles.map(validateProfile);
      if (new Set(profiles.map(p => p.id)).size !== profiles.length ||
          new Set(profiles.map(p => p.name.toLowerCase())).size !== profiles.length ||
          (parsed.active !== null && !profiles.some(p => p.id === parsed.active))) throw Error();
      return { schemaVersion: 1, active: parsed.active, profiles };
    } catch {
      throw new ConfigurationError("Profile store is invalid or not protected. Use doctor; configuration was not changed.");
    }
  }

  private write(document: ProfileDocument): void {
    writePrivateFile(this.file, JSON.stringify(document, null, 2) + "\n");
  }

  selected(name?: string): Profile | undefined {
    const doc = this.read();
    const selected = name
      ? doc.profiles.find(profile => profile.name.toLowerCase() === name.toLowerCase())
      : doc.profiles.find(profile => profile.id === doc.active);
    if (name && !selected) throw new ConfigurationError("Profile was not found.");
    return selected;
  }

  add(name: string, baseUrl: string, output: string, key?: string): Profile {
    validateProfileName(name);
    return withPrivateLock(this.lock, () => {
      const doc = this.read();
      if (doc.profiles.some(p => p.name.toLowerCase() === name.toLowerCase())) throw new ConfigurationError("Profile name already exists.");
      const profile = validateProfile({ id: randomUUID(), name, baseUrl: normalizeBaseUrl(baseUrl), output: resolveOutputPath(output) });
      if (key !== undefined) this.writeKey(profile.id, key);
      try {
        this.write({ ...doc, active: doc.active ?? profile.id, profiles: [...doc.profiles, profile] });
      } catch (error) {
        if (key !== undefined) removePrivateFile(this.secretPath(profile.id));
        throw error;
      }
      return profile;
    });
  }

  use(name: string): Profile {
    return withPrivateLock(this.lock, () => {
      const profile = this.selected(name)!;
      this.write({ ...this.read(), active: profile.id });
      return profile;
    });
  }

  edit(name: string, changes: Partial<Pick<Profile, "baseUrl" | "output">>): Profile {
    return withPrivateLock(this.lock, () => {
      const doc = this.read();
      const old = this.selected(name)!;
      const baseUrl = changes.baseUrl === undefined ? old.baseUrl : normalizeBaseUrl(changes.baseUrl);
      if (baseUrl !== old.baseUrl && this.hasCredential(old)) {
        throw new ConfigurationError("Log out first before changing a server URL. Credentials are bound to the stored origin.");
      }
      const updated = validateProfile({ ...old, baseUrl, output: changes.output === undefined ? old.output : resolveOutputPath(changes.output) });
      this.write({ ...doc, profiles: doc.profiles.map(p => p.id === old.id ? updated : p) });
      return updated;
    });
  }

  remove(name: string): void {
    withPrivateLock(this.lock, () => {
      const doc = this.read();
      const profile = this.selected(name)!;
      const profiles = doc.profiles.filter(p => p.id !== profile.id);
      removePrivateFile(this.secretPath(profile.id));
      this.write({ ...doc, active: doc.active === profile.id ? (profiles[0]?.id ?? null) : doc.active, profiles });
    });
  }

  hasCredential(profile: Profile): boolean { return existsRegularFile(this.secretPath(profile.id)); }

  getCredential(profile: Profile): string | undefined {
    if (!this.hasCredential(profile)) return undefined;
    if (process.platform === "win32") throw new ConfigurationError("Saved credentials require verified Windows ACL support. Use a session or environment key.");
    ensurePrivateDirectory(path.dirname(this.secretPath(profile.id)));
    return validateApiKey(readPrivateFile(this.secretPath(profile.id), 4097));
  }

  private writeKey(id: string, key: string): void {
    if (process.platform === "win32") {
      throw new ConfigurationError("Protected credential persistence requires verified Windows ACL support. Use a session/environment credential instead.");
    }
    writePrivateFile(this.secretPath(id), validateApiKey(key) + "\n");
  }

  setCredential(profile: Profile, key: string): void {
    withPrivateLock(this.lock, () => {
      const current = this.selected(profile.name);
      if (!current || current.id !== profile.id || current.baseUrl !== profile.baseUrl) throw new ConfigurationError("Profile changed; retry login.");
      this.writeKey(profile.id, key);
    });
  }

  logout(profile: Profile): void {
    withPrivateLock(this.lock, () => {
      const current = this.selected(profile.name);
      if (!current || current.id !== profile.id || current.baseUrl !== profile.baseUrl) throw new ConfigurationError("Profile changed; retry logout.");
      removePrivateFile(this.secretPath(profile.id));
    });
  }
}

export function validateApiKey(input: string): string {
  const key = input.replace(/\r?\n$/, "");
  if (key.length < 10 || key.length > 4096 || /[\s\x00-\x1f\x7f]/.test(key)) {
    throw new ConfigurationError("API key is missing or invalid.");
  }
  return key;
}
