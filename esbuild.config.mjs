import esbuild from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const prod = process.argv[2] === "production";

const ctx = await esbuild.context({
  entryPoints: ["main.ts"],
  bundle: true,
  // Node builtins are external so they resolve to Electron's bundled Node
  // at runtime — we use node:http/https/crypto to hand-roll the socket.io
  // upgrade ourselves (the `ws` package isn't reachable from the renderer
  // and esbuild's browser-WebSocket shim can't set a Cookie header).
  external: [
    "obsidian",
    "electron",
    "node:http",
    "node:https",
    "node:crypto",
    "@codemirror/*",
    "@lezer/*",
  ],
  format: "cjs",
  target: "es2020",
  platform: "browser",
  mainFields: ["module", "main"],
  conditions: ["import", "module", "browser"],
  alias: {
    yjs: path.resolve(here, "node_modules/yjs/dist/yjs.mjs"),
  },
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  minify: prod,
  outfile: "main.js",
});

if (prod) {
  await ctx.rebuild();
  process.exit(0);
} else {
  await ctx.watch();
}
