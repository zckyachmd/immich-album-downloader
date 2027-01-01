import path from "node:path";
import { homedir } from "node:os";
import { ConfigurationError } from "../lib/errors";

const APP = "immich-album-downloader";

export interface AppPaths {
  config: string;
  state: string;
  cache: string;
}

export function resolveAppPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  home = homedir()
): AppPaths {
  const base = platform === "darwin"
    ? {
        config: path.join(home, "Library", "Application Support", APP),
        state: path.join(home, "Library", "Application Support", APP, "state"),
        cache: path.join(home, "Library", "Caches", APP),
      }
    : platform === "win32"
      ? {
          config: path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), APP),
          state: path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), APP, "state"),
          cache: path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), APP, "cache"),
        }
      : {
          config: path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), APP),
          state: path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), APP),
          cache: path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), APP),
        };
  const paths = {
    config: env.IMMICH_CONFIG_DIR ?? base.config,
    state: env.IMMICH_STATE_DIR ?? base.state,
    cache: env.IMMICH_CACHE_DIR ?? base.cache,
  };
  for (const location of Object.values(paths)) {
    if (!path.isAbsolute(location) || path.parse(location).root === location) {
      throw new ConfigurationError("Application directory overrides must be absolute, non-root paths.");
    }
  }
  if (new Set(Object.values(paths).map((location) => path.resolve(location))).size !== 3) {
    throw new ConfigurationError("Configuration, state and cache directories must be distinct.");
  }
  return paths;
}

export function resolveOutputPath(input: string): string {
  if (!input.trim()) throw new ConfigurationError("Output path must not be empty.");
  const expanded = input === "~" ? homedir() : input.startsWith("~/") ? path.join(homedir(), input.slice(2)) : input;
  return path.resolve(expanded);
}
