// Cross-feature check: formatting (markdown.ts) + attachments + merge.
// An offline Obsidian edit that adds an image meets a concurrent edit by a
// Docmost web user; reconcileFile must upload the image first, merge both
// edits through the live Yjs document, leave a native image node on the
// server, and keep the vault-form (local path) link in the file.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/run-one.ts cross

import WebSocket from "ws";
(globalThis as any).WebSocket = WebSocket;

import { App } from "obsidian";
import { DocmostApi } from "../src/api";
import { CollabClient, CollabSession, deriveCollabUrl } from "../src/collab";
import { mergeViaCollab, waitFor } from "../src/merge";
import { fragmentToPm } from "../src/markdown";
import { SyncEngine } from "../src/sync";
import { AttachmentManager } from "../src/attachments";
import { DEFAULT_SETTINGS, DocmostSettings, SpaceMapping } from "../src/types";
import { loadCfg, suite, test, assert, assertEq, createTestSpace, deleteTestSpace, sleep } from "./harness";

const PNG = (() => {
  const u = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
})();

function nodes(doc: any, type: string): any[] {
  const out: any[] = [];
  const walk = (n: any) => {
    if (!n) return;
    if (n.type === type) out.push(n);
    for (const c of n.content ?? []) walk(c);
  };
  walk(doc);
  return out;
}

export async function run(): Promise<void> {
  suite("cross: offline image add + concurrent remote edit");

  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);
  const space = await createTestSpace(api as any, "Cross");
  const spaceCfg: SpaceMapping = { spaceId: space.id, spaceName: space.name, folder: "Docs", enabled: true };
  const collabUrl = deriveCollabUrl(cfg.serverUrl);
  const mergeClient = new CollabClient(collabUrl, () => api.collabToken());
  const webClient = new CollabClient(collabUrl, () => api.collabToken());

  const app = new App();
  const settings: DocmostSettings = { ...DEFAULT_SETTINGS, spaces: [spaceCfg] };
  const engine = new SyncEngine(app as any, api, settings, null);
  await engine.load();
  const att = new AttachmentManager({ app: app as any, settings, api: () => api, suppress: () => {} });
  await att.load();
  engine.setAttachments(att);
  engine.setMerger((pageId, base, local, dirty) => mergeViaCollab(mergeClient, pageId, base, local, dirty));

  async function webSession(pageId: string): Promise<CollabSession> {
    const s = await webClient.open(pageId, { onRemoteMarkdown: () => {}, onStatus: () => {} });
    await waitFor(() => s.isSynced(), 10000, "web sync");
    return s;
  }

  try {
    const page = await api.createPage({ spaceId: space.id, title: "Trip", content: "" });
    const seed = await webSession(page.id);
    seed.setMarkdown("# Trip\n\nDay one in the hills.\n\nDay two by the sea.");
    await waitFor(() => !seed.hasUnsyncedChanges(), 10000, "seed ack");
    const seeded = seed.getMarkdown();
    seed.close();
    await engine.pullSpace(space.id, "Docs");
    const path = "Docs/Trip.md";
    const f = app.vault.getAbstractFileByPath(path) as any;
    // REST content lags the collab document (the server persists it
    // debounced): align file and base with the live document, as a live
    // session would.
    await app.vault.modify(f, seeded);
    engine.markSynced(engine.getMapping(path)!, seeded);

    await test("file is in sync with the server document", async () => {
      assert(f, "pulled");
      assertEq(await engine.reconcileFile(f), "unchanged", "no spurious change");
    });

    // offline: user drops an image into the vault and embeds it, editing day one
    await app.vault.createBinary("Docs/photo.png", PNG);
    const cur = app.vault.files.get(path) as string;
    await app.vault.modify(
      f,
      cur.replace("Day one in the hills.", "Day one in the GREEN hills.\n\n![photo](Docs/photo.png)"),
    );
    // meanwhile a Docmost web user edits day two
    const web = await webSession(page.id);
    web.setMarkdown(web.getMarkdown().replace("by the sea", "by the BLUE sea"));
    await waitFor(() => !web.hasUnsyncedChanges(), 10000, "web ack");
    web.close();

    let result = "";
    await test("reconcileFile merges both edits", async () => {
      result = await engine.reconcileFile(f);
      assertEq(result, "merged", "result");
      const local = app.vault.files.get(path) as string;
      assert(local.includes("GREEN hills") && local.includes("BLUE sea"), `file:\n${local}`);
    });

    await test("Obsidian file keeps the local image path", async () => {
      const local = app.vault.files.get(path) as string;
      assert(local.includes("![photo](Docs/photo.png)"), `file:\n${local}`);
      assert(!local.includes("/api/files/"), "no server URL in the file");
      assert(![...app.vault.files.keys()].some((k) => k.startsWith("Docs/_attachments/")), "no duplicate download");
    });

    await test("Docmost sees a native image node backed by the uploaded file", async () => {
      // the live Yjs document is what Docmost web editors render (REST JSON
      // lags until the server persists it)
      const s = await webSession(page.id);
      const doc = fragmentToPm(s.fragment);
      s.close();
      const imgs = nodes(doc, "image");
      assertEq(imgs.length, 1, "one image node");
      assert(String(imgs[0].attrs.src).startsWith("/api/files/"), `src: ${imgs[0].attrs.src}`);
      assert(imgs[0].attrs.attachmentId, "attachmentId set");
      const bytes = await api.downloadFile(imgs[0].attrs.src);
      assert(Buffer.from(bytes).equals(Buffer.from(PNG)), "uploaded bytes match");
      const text = JSON.stringify(doc);
      assert(text.includes("GREEN hills") && text.includes("BLUE sea"), "both edits on the server");
    });

    await test("server document renders to exactly the file (canonical form)", async () => {
      const s = await webSession(page.id);
      const md = s.getMarkdown();
      s.close();
      assertEq(md, app.vault.files.get(path), "server markdown == file");
      assertEq(engine.getBase(page.id), md, "merge base == file");
    });
  } finally {
    engine.setAttachments(null);
    await mergeClient.closeAll();
    await webClient.closeAll();
    await sleep(200);
    await deleteTestSpace(api as any, space.id);
  }
}
