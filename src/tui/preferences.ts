import path from "node:path";
import { existsRegularFile, readPrivateFile, withPrivateLock, writePrivateFile } from "../config/privateFiles";
import { resolveAppPaths } from "../config/paths";

export type Language = "id" | "en";

export function hasLanguagePreference(): boolean {
  return existsRegularFile(path.join(resolveAppPaths().config, "tui.json"));
}

export function readLanguage(): Language {
  const file = path.join(resolveAppPaths().config, "tui.json");
  if (existsRegularFile(file)) {
    try {
      const data = JSON.parse(readPrivateFile(file, 1024)) as { language?: string };
      if (data.language === "id" || data.language === "en") return data.language;
    } catch {
      // A failed preference read does not prevent the user from opening the app.
    }
  }
  return /^(id|in)([_\-.]|$)/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "") ? "id" : "en";
}

export function saveLanguage(language: Language): void {
  const directory = resolveAppPaths().config;
  withPrivateLock(path.join(directory, "tui.lock"), () => {
    writePrivateFile(path.join(directory, "tui.json"), JSON.stringify({ schemaVersion: 1, language }) + "\n");
  });
}
