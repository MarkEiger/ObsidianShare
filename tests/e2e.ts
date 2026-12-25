// Runs every e2e suite against the live server from ../data.json.
// Run: npm run test:e2e   (= npx tsx --tsconfig tests/tsconfig.json tests/e2e.ts)

import { summary } from "./harness";

async function main() {
  const suites: Array<[string, () => Promise<{ run: () => Promise<void> }>]> = [
    ["markdown", () => import("./unit-markdown")],
    ["props", () => import("./unit-props")],
    ["api", () => import("./e2e-api")],
    ["socket", () => import("./e2e-socket")],
    ["sync", () => import("./e2e-sync")],
    ["remote", () => import("./e2e-remote")],
    ["vault", () => import("./e2e-vault")],
    ["collab", () => import("./e2e-collab")],
    ["loop", () => import("./e2e-loop")],
    ["merge", () => import("./e2e-merge")],
    ["attachments", () => import("./e2e-attachments")],
    ["cross", () => import("./e2e-cross")],
    ["pagelink", () => import("./e2e-pagelink")],
  ];
  for (const [name, load] of suites) {
    try {
      const mod = await load();
      await mod.run();
    } catch (e) {
      console.error(`\nsuite "${name}" crashed:`, e);
      process.exitCode = 1;
    }
  }
  const code = summary();
  setTimeout(() => process.exit(process.exitCode || code), 500);
}

main();
