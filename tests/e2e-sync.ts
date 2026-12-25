// End-to-end test of src/sync.ts (SyncEngine) with the mock vault against
// the live Docmost server.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/e2e-sync.ts

import { App, TFile, TFolder } from "obsidian";
import { DocmostApi } from "../src/api";
import { SyncEngine, hash } from "../src/sync";
import { DocmostSettings, DEFAULT_SETTINGS, SpaceMapping } from "../src/types";
import { loadCfg, suite, test, assert, assertEq, createTestSpace, deleteTestSpace, summary } from "./harness";

function makeEngine(api: DocmostApi, spaces: SpaceMapping[], opts: Partial<DocmostSettings> = {}) {
  const app = new App();
  const settings: DocmostSettings = { ...DEFAULT_SETTINGS, ...opts, spaces };
  const engine = new SyncEngine(app as any, api, settings, null);
  return { app, engine, settings };
}

export async function run(): Promise<void> {
  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);

  const space = await createTestSpace(api as any, "Sync");
  const spaceCfg: SpaceMapping = {
    spaceId: space.id,
    spaceName: space.name,
    folder: "Docs",
    enabled: true,
  };

  try {
    // remote fixture tree:
    //   Root A            (content "alpha")
    //     Child A1        (content "alpha-one")
    //       Grand A1a     (content "deep")
    //   Root B            (content "beta")
    const rootA = await api.createPage({ spaceId: space.id, title: "Root A", content: "alpha" });
    const childA1 = await api.createPage({ spaceId: space.id, title: "Child A1", parentPageId: rootA.id, content: "alpha-one" });
    const grandA1a = await api.createPage({ spaceId: space.id, title: "Grand A1a", parentPageId: childA1.id, content: "deep" });
    const rootB = await api.createPage({ spaceId: space.id, title: "Root B", content: "beta" });

    suite("sync: pullSpace (title filenames)");

    const { app, engine } = makeEngine(api, [spaceCfg]);
    await engine.load();

    await test("pulls the whole tree into the space folder", async () => {
      const n = await engine.pullSpace(space.id, "Docs");
      assertEq(n, 4, "page count");
      assert(app.vault.files.has("Docs/Root A.md"), "Root A file");
      assert(app.vault.files.has("Docs/Root A/Child A1.md"), "Child A1 nested file");
      assert(app.vault.files.has("Docs/Root A/Child A1/Grand A1a.md"), "Grand file");
      assert(app.vault.files.has("Docs/Root B.md"), "Root B file");
      assertEq(app.vault.files.get("Docs/Root A.md"), "alpha", "Root A content");
      assertEq(app.vault.files.get("Docs/Root A/Child A1/Grand A1a.md"), "deep", "grand content");
    });

    await test("mappings carry pageId, spaceId, title and hash", async () => {
      const m = engine.getMapping("Docs/Root A.md");
      assert(m, "mapping exists");
      assertEq(m!.pageId, rootA.id, "pageId");
      assertEq(m!.spaceId, space.id, "spaceId");
      assertEq(m!.title, "Root A", "title");
      assertEq(m!.lastSyncedHash, hash("alpha"), "hash");
    });

    await test("folder for a page with children is mapped to the same pageId", async () => {
      const m = engine.getMapping("Docs/Root A");
      assert(m, "dir mapping exists");
      assertEq(m!.pageId, rootA.id, "dir pageId");
    });

    suite("sync: pushFile");

    await test("new local file creates a remote page under the right parent", async () => {
      const f = await app.vault.create("Docs/Root A/New Note.md", "fresh content");
      await engine.pushFile(f as any, space.id, "Docs");
      const m = engine.getMapping("Docs/Root A/New Note.md");
      assert(m, "mapping created");
      const remote = await api.getPageMarkdown(m!.pageId);
      assertEq(remote.title, "New Note", "remote title");
      assert(remote.content.includes("fresh content"), "remote content");
      assertEq(remote.parentPageId ?? null, rootA.id, "parent is Root A");
    });

    await test("pushFile on a mapped file updates content remotely", async () => {
      const f = app.vault.getAbstractFileByPath("Docs/Root B.md") as TFile;
      await app.vault.modify(f as any, "beta v2");
      await engine.pushFile(f as any, space.id, "Docs");
      const m = engine.getMapping("Docs/Root B.md")!;
      const remote = await api.getPageMarkdown(m.pageId);
      assert(remote.content.includes("beta v2"), "remote updated");
      assertEq(remote.title, "Root B", "title untouched");
    });

    await test("pushFile creates ancestor folder-pages for a deep new path", async () => {
      await app.vault.createFolder("Docs/Brand New Folder/Inner");
      const f = await app.vault.create("Docs/Brand New Folder/Inner/Leaf.md", "leaf");
      await engine.pushFile(f as any, space.id, "Docs");
      const folderM = engine.getMapping("Docs/Brand New Folder");
      const innerM = engine.getMapping("Docs/Brand New Folder/Inner");
      const leafM = engine.getMapping("Docs/Brand New Folder/Inner/Leaf.md");
      assert(folderM && innerM && leafM, "all three mappings exist");
      const leaf = await api.getPageMarkdown(leafM!.pageId);
      assertEq(leaf.parentPageId ?? null, innerM!.pageId, "leaf parented to Inner page");
      const inner = await api.getPageMarkdown(innerM!.pageId);
      assertEq(inner.parentPageId ?? null, folderM!.pageId, "Inner parented to folder page");
    });

    suite("sync: syncAll");

    await test("local edit is pushed", async () => {
      const f = app.vault.getAbstractFileByPath("Docs/Root A.md") as TFile;
      await app.vault.modify(f as any, "alpha local-edit");
      const { pushed } = await engine.syncAll([spaceCfg]);
      assert(pushed >= 1, `pushed ${pushed}`);
      const remote = await api.getPageMarkdown(rootA.id);
      assert(remote.content.includes("alpha local-edit"), "remote has local edit");
    });

    await test("remote edit is pulled", async () => {
      await api.updatePageMarkdown(rootB.id, "beta remote-edit");
      const { pulled } = await engine.syncAll([spaceCfg]);
      assert(pulled >= 1, `pulled ${pulled}`);
      assert(
        (app.vault.files.get("Docs/Root B.md") ?? "").includes("beta remote-edit"),
        "local file has remote edit",
      );
    });

    await test("conflict resolves local-wins", async () => {
      const f = app.vault.getAbstractFileByPath("Docs/Root B.md") as TFile;
      await app.vault.modify(f as any, "beta LOCAL");
      await api.updatePageMarkdown(rootB.id, "beta REMOTE");
      await engine.syncAll([spaceCfg]);
      const remote = await api.getPageMarkdown(rootB.id);
      assert(remote.content.includes("beta LOCAL"), "local won remotely");
      assert((app.vault.files.get("Docs/Root B.md") ?? "").includes("beta LOCAL"), "local kept");
    });

    suite("sync: re-pull reconciliation");

    await test("remote rename re-pull moves the file and sweeps the old one", async () => {
      await api.updatePageTitle(grandA1a.id, "Grand Renamed");
      await engine.pullSpace(space.id, "Docs");
      assert(app.vault.files.has("Docs/Root A/Child A1/Grand Renamed.md"), "new filename");
      assert(!app.vault.files.has("Docs/Root A/Child A1/Grand A1a.md"), "old filename swept");
      const m = engine.getMapping("Docs/Root A/Child A1/Grand Renamed.md");
      assertEq(m?.pageId, grandA1a.id, "mapping follows rename");
    });

    await test("remotely deleted page is swept on re-pull", async () => {
      const victim = await api.createPage({ spaceId: space.id, title: "Doomed", content: "x" });
      await engine.pullSpace(space.id, "Docs");
      assert(app.vault.files.has("Docs/Doomed.md"), "victim pulled");
      await api.deletePage(victim.id);
      await engine.pullSpace(space.id, "Docs");
      assert(!app.vault.files.has("Docs/Doomed.md"), "victim swept after remote delete");
    });

    suite("sync: pull never destroys local work");

    await test("a local-only note in the space folder is pushed, not swept", async () => {
      await app.vault.create("Docs/Offline Note.md", "written offline");
      await engine.pullSpace(space.id, "Docs");
      assert(app.vault.files.has("Docs/Offline Note.md"), "note survived the pull");
      const m = engine.getMapping("Docs/Offline Note.md");
      assert(m, "note was pushed and mapped");
      const remote = await api.getPageMarkdown(m!.pageId);
      assert(remote.content.includes("written offline"), "content on the server");
    });

    await test("a mapped file with unsynced edits is not overwritten by a pull", async () => {
      const { engine: e2, app: a2 } = makeEngine(api, [spaceCfg]);
      await e2.load();
      await e2.pullSpace(space.id, "Docs");
      a2.vault.files.set("Docs/Root B.md", "beta + offline line");
      await e2.pullSpace(space.id, "Docs"); // no merger: dirty file is kept
      assertEq(a2.vault.files.get("Docs/Root B.md"), "beta + offline line", "local edit kept");
    });

    await test("a failed page fetch leaves the local tree untouched (no sweep)", async () => {
      const { engine: e2, app: a2 } = makeEngine(api, [spaceCfg]);
      await e2.load();
      await e2.pullSpace(space.id, "Docs");
      const before = [...a2.vault.files.keys()].sort();
      const orig = (api as any).getPageMarkdown.bind(api);
      (api as any).getPageMarkdown = async (id: string) => {
        if (id === rootA.id) throw new Error("Docmost POST /pages/info -> 503: busy");
        return orig(id);
      };
      try {
        await e2.pullSpace(space.id, "Docs");
      } finally {
        (api as any).getPageMarkdown = orig;
      }
      const after = [...a2.vault.files.keys()].sort();
      for (const f of before) assert(after.includes(f), "still there: " + f);
    });

    await test("a remotely deleted page with unsynced local edits leaves a recovery copy", async () => {
      const { engine: e2, app: a2 } = makeEngine(api, [spaceCfg]);
      await e2.load();
      const victim = await api.createPage({ spaceId: space.id, title: "Doomed Edit", content: "x" });
      await e2.pullSpace(space.id, "Docs");
      a2.vault.files.set("Docs/Doomed Edit.md", "x plus my offline work");
      await api.deletePage(victim.id);
      await e2.pullSpace(space.id, "Docs");
      assert(!a2.vault.files.has("Docs/Doomed Edit.md"), "file removed with its page");
      const rec = [...a2.vault.files.entries()].find(([k, v]) => k.startsWith("Docmost recovery/") && v.includes("my offline work"));
      assert(rec, "offline work kept in Docmost recovery/");
    });

    await test("a nested second space's files are not swept by the outer space", async () => {
      const inner = await createTestSpace(api as any, "Inner");
      try {
        const innerCfg: SpaceMapping = { spaceId: inner.id, spaceName: inner.name, folder: "Docs/Inner", enabled: true };
        await api.createPage({ spaceId: inner.id, title: "Inner Page", content: "inside" });
        const { engine: e2, app: a2 } = makeEngine(api, [spaceCfg, innerCfg]);
        await e2.load();
        await e2.pullSpace(inner.id, "Docs/Inner");
        assert(a2.vault.files.has("Docs/Inner/Inner Page.md"), "inner pulled");
        await e2.pullSpace(space.id, "Docs");
        assert(a2.vault.files.has("Docs/Inner/Inner Page.md"), "inner survives outer pull");
        const outerTitles = (await api.sidebarPages(space.id)).map((p: any) => p.title);
        assert(!outerTitles.includes("Inner Page"), "inner note not pushed into the outer space");
      } finally {
        await deleteTestSpace(api as any, inner.id);
      }
    });

    suite("sync: offline operation queue");

    await test("a delete queued while offline is sent on the next pull and not resurrected", async () => {
      const { engine: e2, app: a2 } = makeEngine(api, [spaceCfg]);
      await e2.load();
      const p = await api.createPage({ spaceId: space.id, title: "Queued Delete", content: "q" });
      await e2.pullSpace(space.id, "Docs");
      a2.vault.files.delete("Docs/Queued Delete.md");
      e2.removeMapping("Docs/Queued Delete.md");
      await e2.addPending({ op: "delete", pageId: p.id, spaceId: space.id, title: "Queued Delete" });
      await e2.pullSpace(space.id, "Docs");
      assert(!a2.vault.files.has("Docs/Queued Delete.md"), "not pulled back");
      const titles = (await api.sidebarPages(space.id)).map((x: any) => x.title);
      assert(!titles.includes("Queued Delete"), "deleted on the server");
    });

    suite("sync: spaceForFile");

    await test("resolves by deepest matching folder", async () => {
      const spaces: SpaceMapping[] = [
        { spaceId: "s1", spaceName: "One", folder: "Docs", enabled: true },
        { spaceId: "s2", spaceName: "Two", folder: "Docs/Sub", enabled: true },
      ];
      const { engine: e2 } = makeEngine(api, spaces);
      assertEq(e2.spaceForFile("Docs/x.md", spaces)?.spaceId, "s1", "top folder");
      assertEq(e2.spaceForFile("Docs/Sub/y.md", spaces)?.spaceId, "s2", "deeper folder wins");
      assertEq(e2.spaceForFile("Elsewhere/z.md", spaces)?.spaceId, undefined, "outside any space");
    });

    await test("disabled space does not match", async () => {
      const spaces: SpaceMapping[] = [
        { spaceId: "s1", spaceName: "One", folder: "Docs", enabled: false },
      ];
      const { engine: e2 } = makeEngine(api, spaces);
      assertEq(e2.spaceForFile("Docs/x.md", spaces)?.spaceId, undefined, "disabled ignored");
    });

    suite("sync: renameFolder bookkeeping");

    await test("rekeys folder and descendant mappings", async () => {
      const { engine: e3 } = makeEngine(api, [spaceCfg]);
      e3.setMapping("Docs/F", { pageId: "p1", spaceId: space.id });
      e3.setMapping("Docs/F/a.md", { pageId: "p2", spaceId: space.id });
      e3.setMapping("Docs/F/Sub/b.md", { pageId: "p3", spaceId: space.id });
      const r = e3.renameFolder("Docs/F", "Docs/G");
      assert(r.folderRekeyed, "folder rekeyed");
      assertEq(r.descendants, 2, "two descendants");
      assertEq(e3.getMapping("Docs/G")?.pageId, "p1", "folder mapping moved");
      assertEq(e3.getMapping("Docs/G/a.md")?.pageId, "p2", "child moved");
      assertEq(e3.getMapping("Docs/G/Sub/b.md")?.pageId, "p3", "grandchild moved");
      assert(!e3.getMapping("Docs/F"), "old key gone");
    });

    suite("sync: idAsFilename mode");

    const idSpace = await createTestSpace(api as any, "IdMode");
    const idSpaceCfg: SpaceMapping = {
      spaceId: idSpace.id,
      spaceName: idSpace.name,
      folder: "IdDocs",
      enabled: true,
    };

    try {
      const idRoot = await api.createPage({ spaceId: idSpace.id, title: "Visible Title", content: "id-mode body" });
      const idChild = await api.createPage({ spaceId: idSpace.id, title: "Inner", parentPageId: idRoot.id, content: "inner body" });

      const { app: idApp, engine: idEngine, settings: idSettings } = makeEngine(api, [idSpaceCfg], { idAsFilename: true });
      await idEngine.load();

      await test("pullSpace names files {pageId}.md and stores title in mapping", async () => {
        await idEngine.pullSpace(idSpace.id, "IdDocs");
        assert(idApp.vault.files.has(`IdDocs/${idRoot.id}.md`), "root file named by id");
        assert(idApp.vault.files.has(`IdDocs/${idRoot.id}/${idChild.id}.md`), "child file named by id");
        assertEq(idEngine.getMapping(`IdDocs/${idRoot.id}.md`)?.title, "Visible Title", "title in mapping");
      });

      await test("pushFile renames a new local file to {pageId}.md and keeps the human title", async () => {
        const f = await idApp.vault.create("IdDocs/My New Idea.md", "idea body");
        await idEngine.pushFile(f as any, idSpace.id, "IdDocs");
        const entries = Object.entries((idEngine as any).mapping as Record<string, any>)
          .filter(([, m]) => m.title === "My New Idea");
        assertEq(entries.length, 1, "one mapping for the new page");
        const [path, m] = entries[0];
        assertEq(path, `IdDocs/${m.pageId}.md`, "on-disk name is pageId");
        assert(idApp.vault.files.has(path), "file exists under id name");
        assert(!idApp.vault.files.has("IdDocs/My New Idea.md"), "original name gone");
        const remote = await api.getPageMarkdown(m.pageId);
        assertEq(remote.title, "My New Idea", "remote title is the human name");
      });

      await test("new 'Untitled' file is created with an EMPTY title (placeholder mode)", async () => {
        const f = await idApp.vault.create("IdDocs/Untitled.md", "");
        await idEngine.pushFile(f as any, idSpace.id, "IdDocs");
        const entries = Object.entries((idEngine as any).mapping as Record<string, any>)
          .filter(([p]) => p !== "IdDocs/Untitled.md" && (idApp.vault.files.has(p) || true))
          .filter(([, m]) => (m.title ?? null) === "");
        assertEq(entries.length, 1, "one mapping with empty title");
        const [, m] = entries[0];
        const remote = await api.getPageMarkdown(m.pageId);
        assertEq(remote.title ?? "", "", `remote title empty (got ${JSON.stringify(remote.title)})`);
      });

      await test("pushFile update does NOT rename the page to its id", async () => {
        const path = `IdDocs/${idRoot.id}.md`;
        const f = idApp.vault.getAbstractFileByPath(path) as TFile;
        await idApp.vault.modify(f as any, "id-mode body v2");
        await idEngine.pushFile(f as any, idSpace.id, "IdDocs");
        const remote = await api.getPageMarkdown(idRoot.id);
        assert(remote.content.includes("id-mode body v2"), "content updated");
        assertEq(remote.title, "Visible Title", `title must stay (got ${JSON.stringify(remote.title)})`);
      });

      await test("syncAll does NOT rename pages to their id", async () => {
        const path = `IdDocs/${idRoot.id}.md`;
        const f = idApp.vault.getAbstractFileByPath(path) as TFile;
        await idApp.vault.modify(f as any, "id-mode body v3");
        await idEngine.syncAll([idSpaceCfg]);
        const remote = await api.getPageMarkdown(idRoot.id);
        assert(remote.content.includes("id-mode body v3"), "content updated");
        assertEq(remote.title, "Visible Title", `title must stay (got ${JSON.stringify(remote.title)})`);
      });
    } finally {
      await deleteTestSpace(api as any, idSpace.id);
    }
  } finally {
    await deleteTestSpace(api as any, space.id);
  }
}

if (process.argv[1] && /e2e-sync/.test(process.argv[1])) {
  run().then(() => process.exit(summary())).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
