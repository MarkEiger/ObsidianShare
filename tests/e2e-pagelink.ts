// Live check for title-based page links (the overlay header, not the uuid)
// round-tripping to real Docmost page mentions, with Obsidian alias
// frontmatter, in idAsFilename mode.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/run-one.ts pagelink

import WebSocket from "ws";
(globalThis as any).WebSocket = WebSocket;

import { App, TFile } from "obsidian";
import { DocmostApi } from "../src/api";
import { CollabClient, CollabSession, deriveCollabUrl } from "../src/collab";
import { mergeViaCollab, waitFor } from "../src/merge";
import { fragmentToPm } from "../src/markdown";
import { SyncEngine, hash } from "../src/sync";
import { AttachmentManager } from "../src/attachments";
import { bodyOf } from "../src/frontmatter";
import { DEFAULT_SETTINGS, DocmostSettings, SpaceMapping } from "../src/types";
import { loadCfg, suite, test, assert, assertEq, createTestSpace, deleteTestSpace } from "./harness";

function mentions(doc: any): any[] {
  const out: any[] = [];
  const walk = (n: any) => {
    if (!n) return;
    if (n.type === "mention") out.push(n);
    for (const c of n.content ?? []) walk(c);
  };
  walk(doc);
  return out;
}

export async function run(): Promise<void> {
  suite("pagelink: [[Title]] <-> Docmost page mention (id mode)");

  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);
  const space = await createTestSpace(api as any, "PageLink");
  const spaceCfg: SpaceMapping = { spaceId: space.id, spaceName: space.name, folder: "Docs", enabled: true };
  const collabUrl = deriveCollabUrl(cfg.serverUrl);
  const mergeClient = new CollabClient(collabUrl, () => api.collabToken());
  const webClient = new CollabClient(collabUrl, () => api.collabToken());

  // Read the live Yjs document (what Docmost web editors render); REST JSON
  // lags until the server persists collab edits.
  async function liveDoc(pageId: string): Promise<any> {
    const s: CollabSession = await webClient.open(pageId, { onRemoteMarkdown: () => {}, onStatus: () => {} });
    await waitFor(() => s.isSynced(), 10000, "web sync");
    const doc = fragmentToPm(s.fragment);
    s.close();
    return doc;
  }

  const app = new App();
  const settings: DocmostSettings = { ...DEFAULT_SETTINGS, spaces: [spaceCfg], idAsFilename: true };
  const engine = new SyncEngine(app as any, api, settings, null);
  await engine.load();
  const att = new AttachmentManager({ app: app as any, settings, api: () => api, suppress: () => {} });
  await att.load();
  engine.setAttachments(att);
  engine.setMerger((pageId, base, local, dirty) => mergeViaCollab(mergeClient, pageId, base, local, dirty));

  try {
    // Two pages on the server; "Source" mentions "Target".
    const target = await api.createPage({ spaceId: space.id, title: "Target Page", content: "I am the target." });
    const source = await api.createPage({ spaceId: space.id, title: "Source Page", content: "" });
    const mentionDoc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "go to " },
            {
              type: "mention",
              attrs: {
                id: "m1",
                entityType: "page",
                entityId: target.id,
                slugId: (target as any).slugId,
                label: "Target Page",
              },
            },
          ],
        },
      ],
    };
    // write the mention via the JSON update path
    await (api as any).request("/pages/update", {
      pageId: source.id,
      content: mentionDoc,
      format: "json",
      operation: "replace",
    });

    await engine.pullSpace(space.id, "Docs");
    const srcPath = `Docs/${source.id}.md`;
    const tgtPath = `Docs/${target.id}.md`;

    await test("pulled Source links Target by TITLE, not uuid", () => {
      const raw = app.vault.files.get(srcPath) as string;
      assert(raw != null, "source pulled");
      assert(bodyOf(raw).includes("[[Target Page]]"), `body links by title:\n${bodyOf(raw)}`);
      assert(!bodyOf(raw).includes(target.id), "uuid not in the link");
    });

    await test("Target file carries its title as an Obsidian alias", () => {
      const raw = app.vault.files.get(tgtPath) as string;
      assert(/aliases:\s*\n\s*-\s*"Target Page"/.test(raw), `alias present:\n${raw}`);
    });

    await test("alias frontmatter does not count as body content (no churn)", async () => {
      const raw = app.vault.files.get(srcPath) as string;
      const m = engine.getMapping(srcPath)!;
      // the stored hash is of the BODY only
      assertEq(m.lastSyncedHash, hash(bodyOf(raw)), "hash is body-only");
      // reconciling an untouched file reports no change
      const f = app.vault.getAbstractFileByPath(srcPath) as TFile;
      assertEq(await engine.reconcileFile(f), "unchanged", "no spurious change from frontmatter");
    });

    await test("typing [[Target Page]] in Obsidian pushes a real page mention", async () => {
      // user edits Target's note to link back to Source by title
      const f = app.vault.getAbstractFileByPath(tgtPath) as TFile;
      const raw = app.vault.files.get(tgtPath) as string;
      await app.vault.modify(f, raw.replace("I am the target.", "I am the target. see [[Source Page]]"));
      const r = await engine.reconcileFile(f);
      assert(r === "merged" || r === "pushed", `reconcile result: ${r}`);

      const doc = await liveDoc(target.id);
      const men = mentions(doc);
      assertEq(men.length, 1, "one mention on the server");
      assertEq(men[0].attrs.entityType, "page", "page mention");
      assertEq(men[0].attrs.entityId, source.id, "points at Source's pageId");
    });

    await test("unknown [[title]] stays plain text on push", async () => {
      const f = app.vault.getAbstractFileByPath(srcPath) as TFile;
      const raw = app.vault.files.get(srcPath) as string;
      await app.vault.modify(f, raw + "\n\nlink to [[No Such Page]] here");
      await engine.reconcileFile(f);
      const doc = await liveDoc(source.id);
      assert(JSON.stringify(doc).includes("No Such Page"), "kept as text somewhere");
      // and it did not become a mention
      assert(!mentions(doc).some((m) => m.attrs?.label === "No Such Page"), "not a mention");
    });
  } finally {
    await deleteTestSpace(api as any, space.id);
  }
}

if (process.argv[1] && /e2e-pagelink/.test(process.argv[1])) {
  run();
}
