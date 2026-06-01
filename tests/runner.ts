// Interactive feature tester — runs outside of Obsidian.
// Loads creds from ../data.json, lets you pick a space + page, then exercises
// each write path independently so we can isolate what works.
//
// After every action it re-fetches the page from the server (and re-lists the
// sidebar for the title check) so we report ground truth, not local guesses.
//
// Run:  npm run test:features

import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { TestApi } from "./api-node";
import { DocmostSocket } from "../src/socket";
import { CollabClient, deriveCollabUrl } from "../src/collab";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_FILE = path.join(__dirname, "..", "data.json");

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Cfg {
  serverUrl: string;
  authToken: string;
}

interface SelectedPage {
  id: string;
  title: string;
  content: string;
}

function loadCfg(): Cfg {
  const raw = fs.readFileSync(DATA_FILE, "utf-8");
  const j = JSON.parse(raw);
  if (!j.serverUrl || !j.authToken) {
    throw new Error("data.json missing serverUrl/authToken");
  }
  return j;
}

async function pickFromList<T>(
  rl: readline.Interface,
  label: string,
  items: T[],
  render: (t: T) => string,
): Promise<T> {
  console.log(`\n${label}:`);
  items.forEach((it, i) => console.log(`  ${i + 1}. ${render(it)}`));
  const ans = await rl.question("Pick #: ");
  const idx = parseInt(ans.trim(), 10) - 1;
  if (Number.isNaN(idx) || idx < 0 || idx >= items.length) {
    throw new Error("invalid selection");
  }
  return items[idx];
}

// Always pull current server state — never trust local cache after a write.
async function fetchPage(api: TestApi, pageId: string): Promise<SelectedPage> {
  const p = await api.getPageMarkdown(pageId);
  return { id: p.id, title: p.title, content: p.content };
}

function diff(label: string, before: SelectedPage, after: SelectedPage): void {
  const titleChanged = before.title !== after.title;
  const contentChanged = before.content !== after.content;
  console.log(`  [${label}] title: ${JSON.stringify(before.title)} -> ${JSON.stringify(after.title)} ${titleChanged ? "CHANGED" : "(unchanged)"}`);
  console.log(`  [${label}] content: ${JSON.stringify(before.content)} -> ${JSON.stringify(after.content)} ${contentChanged ? "CHANGED" : "(unchanged)"}`);
}

async function addContentOverCollab(cfg: Cfg, api: TestApi, pageId: string): Promise<void> {
  const collabUrl = deriveCollabUrl(cfg.serverUrl);
  const client = new CollabClient(collabUrl, async () => api.collabToken());
  const session = await client.open(pageId, {
    onRemoteMarkdown: () => {},
    onStatus: (s) => console.log(`  [ws-collab] status=${s}`),
  });
  const start = Date.now();
  while (!session.isSynced() && Date.now() - start < 8000) await sleep(100);
  if (!session.isSynced()) {
    console.log(`  [ws-collab] never synced — bailing`);
    await client.closeAll();
    return;
  }
  const localBefore = session.getMarkdown();
  session.setMarkdown(localBefore + "a");
  console.log(`  [ws-collab] local edit ${JSON.stringify(localBefore)} -> ${JSON.stringify(localBefore + "a")}`);
  await sleep(1500);
  await client.closeAll();
}

async function addContentOverApi(api: TestApi, pageId: string, currentContent: string): Promise<void> {
  await api.updatePageMarkdown(pageId, currentContent + "a");
  console.log(`  [api] sent content update (+ 'a')`);
}

async function addTitleOverSocket(
  cfg: Cfg,
  spaceId: string,
  pageId: string,
  currentTitle: string,
): Promise<void> {
  const sock = new DocmostSocket(cfg.serverUrl, cfg.authToken);
  sock.connect();
  const start = Date.now();
  while (!sock.isConnected() && Date.now() - start < 5000) await sleep(50);
  if (!sock.isConnected()) {
    console.log(`  [ws-socket] never connected within 5s, bailing`);
    sock.disconnect();
    return;
  }
  const nextTitle = currentTitle + "a";
  const ok = sock.emitUpdateOne(spaceId, pageId, { title: nextTitle });
  console.log(`  [ws-socket] emitUpdateOne title -> ${JSON.stringify(nextTitle)} (connected=${ok})`);
  await sleep(800);
  sock.disconnect();
}

async function addTitleOverApi(api: TestApi, pageId: string, currentTitle: string): Promise<void> {
  await api.updatePageTitle(pageId, currentTitle + "a");
  console.log(`  [api] sent title update (+ 'a')`);
}

async function main() {
  const cfg = loadCfg();
  const api = new TestApi(cfg.serverUrl, cfg.authToken);
  const rl = readline.createInterface({ input, output });

  console.log(`Server: ${cfg.serverUrl}`);

  let space = await pickFromList(rl, "Spaces", await api.listSpaces(), (s) => `${s.name} (${s.id})`);
  let pageList = await api.sidebarPages(space.id);
  if (pageList.length === 0) {
    console.log("No pages in this space.");
    rl.close();
    return;
  }
  const picked = await pickFromList(rl, "Pages", pageList, (p) => `${p.title} (${p.id})`);
  let page: SelectedPage = await fetchPage(api, picked.id);

  for (;;) {
    console.log(
      `\n--- selected (server state) ---\n  space: ${space.name} (${space.id})\n  page:  ${JSON.stringify(page.title)} (${page.id})\n  content: ${JSON.stringify(page.content)}`,
    );
    console.log("  1) add 'a' to content over WebSocket (Hocuspocus collab)");
    console.log("  2) add 'a' to content over API");
    console.log("  3) add 'a' to title over WebSocket (socket.io updateOne)");
    console.log("  4) add 'a' to title over API");
    console.log("  r) refresh from server");
    console.log("  s) reselect space + page");
    console.log("  p) reselect page");
    console.log("  q) quit");
    const ans = (await rl.question("> ")).trim().toLowerCase();

    try {
      if (ans === "1") {
        const before = page;
        await addContentOverCollab(cfg, api, page.id);
        page = await fetchPage(api, page.id);
        diff("ws-collab", before, page);
      } else if (ans === "2") {
        const before = page;
        await addContentOverApi(api, page.id, page.content);
        page = await fetchPage(api, page.id);
        diff("api", before, page);
      } else if (ans === "3") {
        const before = page;
        await addTitleOverSocket(cfg, space.id, page.id, page.title);
        page = await fetchPage(api, page.id);
        diff("ws-socket", before, page);
      } else if (ans === "4") {
        const before = page;
        await addTitleOverApi(api, page.id, page.title);
        page = await fetchPage(api, page.id);
        diff("api", before, page);
      } else if (ans === "r") {
        page = await fetchPage(api, page.id);
      } else if (ans === "s") {
        space = await pickFromList(rl, "Spaces", await api.listSpaces(), (s) => `${s.name} (${s.id})`);
        pageList = await api.sidebarPages(space.id);
        const sel = await pickFromList(rl, "Pages", pageList, (p) => `${p.title} (${p.id})`);
        page = await fetchPage(api, sel.id);
      } else if (ans === "p") {
        pageList = await api.sidebarPages(space.id);
        const sel = await pickFromList(rl, "Pages", pageList, (p) => `${p.title} (${p.id})`);
        page = await fetchPage(api, sel.id);
      } else if (ans === "q" || ans === "") {
        break;
      } else {
        console.log("?");
      }
    } catch (e) {
      console.error("  ERROR:", (e as Error).message);
    }
  }

  rl.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
