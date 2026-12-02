// Conflict resolution (src/merge.ts + SyncEngine.reconcileFile) — unit
// checks of the Yjs-backed 3-way merge, then live-server scenarios:
// offline edits vs concurrent remote edits, remote delete vs local edit,
// and title conflicts.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/e2e-merge.ts

import WebSocket from "ws";
(globalThis as any).WebSocket = WebSocket;

import { App } from "obsidian";
import { DocmostApi } from "../src/api";
import { CollabClient, CollabSession, deriveCollabUrl } from "../src/collab";
import { diffHunks, merge3, mergeViaCollab, reconcile, waitFor } from "../src/merge";
import { RECOVERY_DIR, SyncEngine, hash } from "../src/sync";
import { DEFAULT_SETTINGS, DocmostSettings, SpaceMapping } from "../src/types";
import { loadCfg, suite, test, assert, assertEq, createTestSpace, deleteTestSpace, eventually, sleep } from "./harness";

const BASE = `# Plan

First paragraph about apples.

Second paragraph about pears.

Third paragraph about plums.`;

export async function run(): Promise<void> {
  suite("merge: 3-way merge (unit)");

  await test("diffHunks reproduces the new text", () => {
    const a = "the quick brown fox jumps";
    const b = "the slow brown cat jumps high";
    let out = a;
    for (const h of diffHunks(a, b).reverse()) out = out.slice(0, h.from) + h.text + out.slice(h.to);
    assertEq(out, b, "patched");
  });

  await test("edits to different blocks both survive", () => {
    const local = BASE.replace("apples", "green apples");
    const remote = BASE.replace("plums", "ripe plums");
    const m = merge3(BASE, local, remote);
    assert(m.includes("green apples"), "local edit kept");
    assert(m.includes("ripe plums"), "remote edit kept");
    assertEq(m, BASE.replace("apples", "green apples").replace("plums", "ripe plums"), "exact");
  });

  await test("edits to different words of the same paragraph both survive", () => {
    const local = BASE.replace("First paragraph", "Opening paragraph");
    const remote = BASE.replace("about apples", "about red apples");
    assertEq(
      merge3(BASE, local, remote),
      BASE.replace("First paragraph", "Opening paragraph").replace("about apples", "about red apples"),
      "merged",
    );
  });

  await test("concurrent inserts at the same spot are both kept (remote first)", () => {
    const local = BASE.replace("pears.", "pears. LOCAL");
    const remote = BASE.replace("pears.", "pears. REMOTE");
    const m = merge3(BASE, local, remote);
    assert(m.includes("REMOTE") && m.includes("LOCAL"), m);
    assert(m.indexOf("REMOTE") < m.indexOf("LOCAL"), "deterministic order");
  });

  await test("same edit on both sides is applied once", () => {
    const both = BASE.replace("plums", "cherries");
    assertEq(merge3(BASE, both, both), both, "identical");
    const local = both.replace("apples", "figs");
    assertEq(merge3(BASE, local, both), local, "shared edit not duplicated");
  });

  await test("delete on one side, edit elsewhere on the other", () => {
    const local = BASE.replace("\n\nSecond paragraph about pears.", "");
    const remote = BASE.replace("plums", "damsons");
    assertEq(merge3(BASE, local, remote), local.replace("plums", "damsons"), "merged");
  });

  await test("reconcile picks the side that changed", () => {
    assertEq(reconcile(BASE, BASE, "x", false).kind, "remote", "remote only");
    assertEq(reconcile(BASE, "x", BASE, true).kind, "pushed", "local only");
    assertEq(reconcile(undefined, "a", "b", false).kind, "remote", "no base, clean file");
    assertEq(reconcile(undefined, "a", "b", true).kind, "no-base", "no base, both changed");
    assertEq(reconcile(undefined, "a", "", true).kind, "pushed", "no base, empty page");
  });

  suite("merge: live server");

  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);
  const space = await createTestSpace(api as any, "Merge");
  const spaceCfg: SpaceMapping = { spaceId: space.id, spaceName: space.name, folder: "Docs", enabled: true };
  const collabUrl = deriveCollabUrl(cfg.serverUrl);
  // "Obsidian" side merges through its own Hocuspocus client …
  const mergeClient = new CollabClient(collabUrl, () => api.collabToken());
  // … while a "Docmost web user" edits live through another.
  const webClient = new CollabClient(collabUrl, () => api.collabToken());

  const app = new App();
  const settings: DocmostSettings = { ...DEFAULT_SETTINGS, spaces: [spaceCfg] };
  const engine = new SyncEngine(app as any, api, settings, null);
  await engine.load();
  engine.setMerger((pageId, base, local, dirty) => mergeViaCollab(mergeClient, pageId, base, local, dirty));

  async function webEdit(pageId: string, fn: (md: string) => string): Promise<string> {
    const s: CollabSession = await webClient.open(pageId, { onRemoteMarkdown: () => {}, onStatus: () => {} });
    await waitFor(() => s.isSynced(), 10000, "web sync");
    s.setMarkdown(fn(s.getMarkdown()));
    await waitFor(() => !s.hasUnsyncedChanges(), 10000, "web ack");
    const md = s.getMarkdown();
    s.close();
    return md;
  }

  async function serverMarkdown(pageId: string): Promise<string> {
    const s = await webClient.open(pageId, { onRemoteMarkdown: () => {}, onStatus: () => {} });
    await waitFor(() => s.isSynced(), 10000, "read sync");
    const md = s.getMarkdown();
    s.close();
    return md;
  }

  try {
    await engine.pullSpace(space.id, "Docs"); // empty space; sets up folder
    const page = await api.createPage({ spaceId: space.id, title: "Plan", content: "" });
    // seed through Yjs so base = the document's own rendering
    const seeded = await webEdit(page.id, () => BASE);
    await engine.pullSpace(space.id, "Docs");
    const path = "Docs/Plan.md";
    // the file pulled over REST; align it and the base with the doc
    const f0 = app.vault.getAbstractFileByPath(path) as any;
    assert(f0, "pulled file exists");
    await app.vault.modify(f0, seeded);
    engine.markSynced(engine.getMapping(path)!, seeded);

    await test("offline edits to different blocks merge with remote edits", async () => {
      const f = app.vault.getAbstractFileByPath(path) as any;
      await app.vault.modify(f, seeded.replace("apples", "green apples"));
      await webEdit(page.id, (md) => md.replace("plums", "ripe plums"));
      const r = await engine.reconcileFile(f);
      assertEq(r, "merged", "result");
      const local = app.vault.files.get(path)!;
      assert(local.includes("green apples") && local.includes("ripe plums"), `file: ${local}`);
      const remote = await serverMarkdown(page.id);
      assertEq(remote, local, "server equals file");
      assertEq(engine.getBase(page.id), local, "base advanced");
      assertEq(engine.getMapping(path)!.lastSyncedHash, hash(local), "hash advanced");
    });

    await test("offline edits to the same block merge at word level", async () => {
      const f = app.vault.getAbstractFileByPath(path) as any;
      const cur = app.vault.files.get(path)!;
      await app.vault.modify(f, cur.replace("Second paragraph", "Second LOCAL paragraph"));
      await webEdit(page.id, (md) => md.replace("about pears", "about REMOTE pears"));
      const r = await engine.reconcileFile(f);
      assertEq(r, "merged", "result");
      const local = app.vault.files.get(path)!;
      assert(local.includes("Second LOCAL paragraph about REMOTE pears."), `file: ${local}`);
      assertEq(await serverMarkdown(page.id), local, "server equals file");
    });

    await test("local-only edit is pushed via Yjs, not REST replace", async () => {
      const f = app.vault.getAbstractFileByPath(path) as any;
      const cur = app.vault.files.get(path)!;
      await app.vault.modify(f, cur + "\n\nNew closing line.");
      assertEq(await engine.reconcileFile(f), "pushed", "result");
      assert((await serverMarkdown(page.id)).endsWith("New closing line."), "on server");
    });

    await test("remote-only edit is pulled", async () => {
      const f = app.vault.getAbstractFileByPath(path) as any;
      await webEdit(page.id, (md) => md.replace("# Plan", "# Plan v2"));
      assertEq(await engine.reconcileFile(f), "pulled", "result");
      assert(app.vault.files.get(path)!.startsWith("# Plan v2"), "file updated");
    });

    await test("syncAll merges instead of 'local wins'", async () => {
      const f = app.vault.getAbstractFileByPath(path) as any;
      const cur = app.vault.files.get(path)!;
      await app.vault.modify(f, cur.replace("green apples", "green LOCAL apples"));
      await webEdit(page.id, (md) => md.replace("ripe plums", "ripe REMOTE plums"));
      await engine.syncAll([spaceCfg]);
      const local = app.vault.files.get(path)!;
      assert(local.includes("green LOCAL apples") && local.includes("ripe REMOTE plums"), `file: ${local}`);
    });

    await test("live attach (resolveInitial) merges offline file edits on first sync", async () => {
      const base = await serverMarkdown(page.id);
      const local = base.replace("Third paragraph", "Third OFFLINE paragraph");
      await webEdit(page.id, (md) => md.replace("First paragraph", "First WEB paragraph"));
      const live = new CollabClient(collabUrl, () => api.collabToken());
      let fileText = "";
      const s = await live.open(page.id, {
        onStatus: () => {},
        onRemoteMarkdown: (md) => {
          fileText = md;
        },
        resolveInitial: (remoteMd) => reconcile(base, local, remoteMd, true).markdown,
      });
      try {
        await waitFor(() => s.isSynced() && fileText !== "", 10000, "attach");
        assert(fileText.includes("Third OFFLINE paragraph") && fileText.includes("First WEB paragraph"), fileText);
        await waitFor(() => !s.hasUnsyncedChanges(), 10000, "ack");
      } finally {
        await live.closeAll();
      }
      assertEq(await serverMarkdown(page.id), fileText, "server has the merge");
      // re-align the engine's view for the following tests
      const f = app.vault.getAbstractFileByPath(path) as any;
      await app.vault.modify(f, fileText);
      engine.markSynced(engine.getMapping(path)!, fileText);
    });

    await test("title conflict: last write wins on the server, local mapping follows", async () => {
      // Obsidian side renamed the note (title filenames mode) …
      const f = app.vault.getAbstractFileByPath(path) as any;
      await app.fileManager.renameFile(f, "Docs/Plan Local.md");
      engine.renameMapping(path, "Docs/Plan Local.md");
      // … then a web user renames it later → web wins.
      await engine.pushTitleIfChanged(app.vault.getAbstractFileByPath("Docs/Plan Local.md") as any, engine.getMapping("Docs/Plan Local.md")!);
      await api.updatePageTitle(page.id, "Plan Web");
      await engine.applyRemoteRename(page.id, "Plan Web");
      const info = await api.getPageMarkdown(page.id);
      assertEq(info.title, "Plan Web", "server keeps the later title");
      assert(app.vault.getAbstractFileByPath("Docs/Plan Web.md"), "local file follows server title");
    });

    await test("remote delete vs local edit keeps a recovery copy", async () => {
      const p2 = await api.createPage({ spaceId: space.id, title: "Doomed", content: "keep me" });
      await engine.pullSpace(space.id, "Docs");
      const p2path = "Docs/Doomed.md";
      const f = app.vault.getAbstractFileByPath(p2path) as any;
      assert(f, "pulled");
      await app.vault.modify(f, "keep me\n\nunsynced local work");
      await api.deletePage(p2.id);
      await engine.applyRemoteDelete(p2.id);
      assert(!app.vault.getAbstractFileByPath(p2path), "original removed like on server");
      const rec = [...app.vault.files.keys()].filter((k) => k.startsWith(RECOVERY_DIR + "/Doomed"));
      assertEq(rec.length, 1, `recovery files: ${JSON.stringify(rec)}`);
      assertEq(app.vault.files.get(rec[0]), "keep me\n\nunsynced local work", "recovery content");
    });

    await test("remote delete of a clean file leaves no recovery copy", async () => {
      const p3 = await api.createPage({ spaceId: space.id, title: "Clean", content: "nothing local" });
      await engine.pullSpace(space.id, "Docs");
      await api.deletePage(p3.id);
      await engine.applyRemoteDelete(p3.id);
      const rec = [...app.vault.files.keys()].filter((k) => k.startsWith(RECOVERY_DIR + "/Clean"));
      assertEq(rec.length, 0, "no recovery copy");
    });

    await test("edit to a trashed page is kept aside (server is read-only)", async () => {
      const p4 = await api.createPage({ spaceId: space.id, title: "Trashed", content: "" });
      const md = await webEdit(p4.id, () => "original text");
      await engine.pullSpace(space.id, "Docs");
      const p4path = "Docs/Trashed.md";
      const f = app.vault.getAbstractFileByPath(p4path) as any;
      await app.vault.modify(f, md);
      engine.markSynced(engine.getMapping(p4path)!, md);
      await app.vault.modify(f, md + " plus offline edit");
      await api.deletePage(p4.id); // socket event missed while offline
      const r = await engine.reconcileFile(f);
      assertEq(r, "recovered", "result");
      const rec = [...app.vault.files.keys()].filter((k) => k.startsWith(RECOVERY_DIR + "/Trashed"));
      assertEq(rec.length, 1, "recovery copy");
      assertEq(app.vault.files.get(rec[0]), md + " plus offline edit", "recovery content");
    });
  } finally {
    await mergeClient.closeAll();
    await webClient.closeAll();
    await sleep(200);
    await deleteTestSpace(api as any, space.id);
  }
  void eventually;
}
