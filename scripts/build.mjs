import { build } from "esbuild";
import fs from "node:fs";
const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
await build({
  entryPoints: { main: "src/main.ts", index: "src/index.ts", "tui-worker": "src/tui/worker.ts" },
  outdir: "dist",
  platform: "node",
  target: "node24",
  format: "esm",
  bundle: true,
  packages: "external",
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  legalComments: "linked",
});
fs.chmodSync("dist/main.js", 0o755);
