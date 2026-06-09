// Run: npx tsx tests/socket-check.ts

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import { TestApi as DocmostApi } from "./api-node";
import { SocketIOClient } from "./connections/socket-io";



class Space {
  id: string;
  url: string;
  authToken: string;
  socketIO: SocketIOClient;
  api: DocmostApi;

  constructor(id: string, url: string, authToken: string) {
    this.id = id;
    this.url = url;
    this.authToken = authToken;
    this.socketIO = new SocketIOClient(url, authToken);
    this.socketIO.wait_for_connection().then((status) => {
        console.log(`WebSocket connection status: ${status ? "OK" : "FAILED"}`);
    });
    this.api = new DocmostApi(url, authToken);
  }

  renamePage(pageId: string, newTitle: string, slugId: string | null, parentPageId: string | null, icon: string | null) {
    this.socketIO.rename(this.id, pageId, newTitle, slugId, parentPageId, icon);
    // this.api.updatePageTitle(pageId, newTitle).catch((e) => {
    //   console.log(`API error: ${(e as Error).message}`);
    // });
  }

}




const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_FILE = path.join(__dirname, "..", "data.json");

interface Cfg {
  serverUrl: string;
  authToken: string;
}

function loadCfg(): Cfg {
  const j = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
  if (!j.serverUrl || !j.authToken) throw new Error("data.json missing serverUrl/authToken");
  return j;
}

async function pickFromList<T>(
  rl: readline.Interface,
  label: string,
  items: T[],
  render: (t: T) => string,
): Promise<T | null> {
  console.log(`\n${label}:`);
  items.forEach((it, i) => console.log(`  ${i + 1}. ${render(it)}`));
  const ans = (await rl.question("Pick # (q to quit): ")).trim().toLowerCase();
  if (ans === "q" || ans === "") return null;
  const idx = parseInt(ans, 10) - 1;
  if (Number.isNaN(idx) || idx < 0 || idx >= items.length) {
    console.log("invalid selection");
    return null;
  }
  return items[idx];
}

async function main(): Promise<number> {
  const cfg = loadCfg();

  const api = new DocmostApi(cfg.serverUrl, cfg.authToken);
  
  console.log(`Server: ${cfg.serverUrl}`);
  
  const spaces = await api.listSpaces();
  if (spaces.length === 0) {
    console.log("No spaces visible to this token.");
    return 1;
  }
  const space = spaces[0];
  const spaceClient = new Space(space.id, cfg.serverUrl, cfg.authToken);
  console.log(`First space: ${space.name} (${space.id})`);

  const rl = readline.createInterface({ input, output });

  try {
    for (;;) {
      // Re-list each iteration so titles reflect the previous "a" additions.
      const pages = await api.sidebarPages(space.id);
      if (pages.length === 0) { console.log("No pages in space."); break; }

      const page = await pickFromList(rl, "Pages", pages, (p) => `${p.title} (${p.id})`);
      if (!page) break;

      const initial = (await api.getPageMarkdown(page.id)) as any;
      const slugId = initial.slugId ?? null;
      const parentPageId = initial.parentPageId ?? null;
      const icon = initial.icon ?? null;
      const currentTitle = initial.title;
      const nextTitle = currentTitle + "a";

      spaceClient.renamePage(page.id, nextTitle, slugId, parentPageId, icon);


      await new Promise((r) => setTimeout(r, 400));
      const fresh = await api.getPageMarkdown(page.id);
      const changed = fresh.title !== currentTitle;
      console.log(
        `  emit updateOne title -> ${JSON.stringify(nextTitle)} | server now: ${JSON.stringify(fresh.title)} ${changed ? "CHANGED" : "(unchanged)"}`,
      );
    }
  } finally {
    rl.close();
    try { spaceClient.socketIO.ws.close(); } catch {}
  }
  return 0;
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error(e);
  process.exit(1);
});
