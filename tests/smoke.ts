import { DocmostApi } from "../src/api";
import { loadCfg } from "./harness";

async function main() {
  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);
  console.log("login ok, token tail:", api.token.slice(-8));
  const spaces = await api.listSpaces();
  console.log("spaces:", spaces.map((s) => `${s.name} (${s.id})`).join(", "));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
