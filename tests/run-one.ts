// Run a single e2e suite: npx tsx --tsconfig tests/tsconfig.json tests/run-one.ts merge
import { summary } from "./harness";

async function main() {
  const name = process.argv[2];
  if (!name) throw new Error("usage: run-one.ts <suite>");
  const mod = await import(`./e2e-${name}.ts`);
  await mod.run();
  const code = summary();
  setTimeout(() => process.exit(code), 500);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
