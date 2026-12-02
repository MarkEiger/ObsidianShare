// End-to-end test of SyncEngine's remote→local application methods
// (applyRemoteAdd/Rename/Delete/Move/Content + pollSpaces) against the
// live server. These are what incoming socket.io events and the poller
// drive, i.e. "another user changed something in Docmost".
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/e2e-remote.ts

import { App, TFile } from "obsidian";
import { DocmostApi } from "../src/api";
import { SyncEngine, hash } from "../src/sync";
import { DocmostSettings, DEFAULT_SETTINGS, SpaceMapping } from "../src/types";
import { bodyOf } from "../src/frontmatter";
import { loadCfg, suite, test, assert, assertEq, createTestSpace, deleteTestSpace, summary } from "./harness";

function makeEngine(api: DocmostApi, spaces: SpaceMapping[], opts: Partial<DocmostSettings> = {}) {
  const app = new App();
  const settings: DocmostSettings = { ...DEFAULT_SETTINGS, ...opts, spaces };
  const engine = new SyncEngine(app as any, api, settings, null);
  const suppressed: string[] = [];
  engine.setSuppressEcho((p) => suppressed.push(p));
  return { app, engine, settings, suppressed };
}

export async function run(): Promise<void> {
  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);

  const space = await createTestSpace(api as any, "Remote");
  const spaceCfg: SpaceMapping = { spaceId: space.id, spaceName: space.name, folder: "Docs", enabled: true };

  try {
    const rootA = await api.createPage({ spaceId: space.id, title: "Root A", content: "alpha" });
    const childA1 = await api.createPage({ spaceId: space.id, title: "Child A1", parentPageId: rootA.id, content: "alpha-one" });
    const rootB = await api.createPage({ spaceId: space.id, title: "Root B", content: "beta" });

    const { app, engine } = makeEngine(api, [spaceCfg]);
    await engine.load();
    await engine.pullSpace(space.id, "Docs");

    suite("remote: content");

    await test("applyRemoteContent pulls a remote edit into the file", async () => {
      await api.updatePageMarkdown(rootB.id, "beta CHANGED remotely");
      const r = await engine.applyRemoteContent(rootB.id);
      assertEq(r, "applied", "applied");
      assert((app.vault.files.get("Docs/Root B.md") ?? "").includes("beta CHANGED remotely"), "file updated");
    });

    await test("applyRemoteContent is a no-op when nothing changed", async () => {
      const r = await engine.applyRemoteContent(rootB.id);
      assertEq(r, "unchanged", "unchanged");
    });

    await test("applyRemoteContent leaves dirty local edits alone (local wins)", async () => {
      const f = app.vault.getAbstractFileByPath("Docs/Root B.md") as TFile;
      await app.vault.modify(f as any, "beta LOCAL DIRTY");
      await api.updatePageMarkdown(rootB.id, "beta REMOTE AGAIN");
      const r = await engine.applyRemoteContent(rootB.id);
      assertEq(r, "skipped-dirty", "skipped");
      assert((app.vault.files.get("Docs/Root B.md") ?? "").includes("beta LOCAL DIRTY"), "local kept");
      // restore a clean state for later tests
      await engine.pushFile(f as any, space.id, "Docs");
    });

    await test("content guard blocks the active collab page", async () => {
      engine.setContentGuard((pageId) => pageId === rootB.id);
      const r = await engine.applyRemoteContent(rootB.id);
      assertEq(r, "guarded", "guarded");
      engine.setContentGuard(() => false);
    });

    suite("remote: add");

    await test("applyRemoteAdd creates a new root file", async () => {
      const p = await api.createPage({ spaceId: space.id, title: "Added Remotely", content: "remote body" });
      const path = await engine.applyRemoteAdd(space.id, { parentId: null, data: { id: p.id, title: "Added Remotely" } });
      assertEq(path, "Docs/Added Remotely.md", "created at root");
      assertEq(app.vault.files.get("Docs/Added Remotely.md"), "remote body", "content fetched");
      assertEq(engine.getMapping("Docs/Added Remotely.md")?.pageId, p.id, "mapping set");
    });

    await test("applyRemoteAdd under a parent that only exists as a file", async () => {
      // Root B has no children yet → no local folder for it.
      const p = await api.createPage({ spaceId: space.id, title: "B Child", parentPageId: rootB.id, content: "b-child" });
      const path = await engine.applyRemoteAdd(space.id, { parentId: rootB.id, data: { id: p.id, title: "B Child" } });
      assertEq(path, "Docs/Root B/B Child.md", "created inside sibling folder");
      assert(app.vault.folders.has("Docs/Root B"), "folder materialized");
      assertEq(engine.getMapping("Docs/Root B")?.pageId, rootB.id, "folder mapped to parent page");
    });

    await test("applyRemoteAdd ignores pages already known", async () => {
      const path = await engine.applyRemoteAdd(space.id, { parentId: null, data: { id: rootA.id, title: "Root A" } });
      assertEq(path, null, "no duplicate");
    });

    await test("applyRemoteAdd materializes an unknown ancestor chain", async () => {
      // Create grandparent→parent→leaf remotely without telling the engine
      // about anything but the leaf event.
      const gp = await api.createPage({ spaceId: space.id, title: "Deep GP", content: "gp" });
      const par = await api.createPage({ spaceId: space.id, title: "Deep Par", parentPageId: gp.id, content: "par" });
      const leaf = await api.createPage({ spaceId: space.id, title: "Deep Leaf", parentPageId: par.id, content: "leaf" });
      const path = await engine.applyRemoteAdd(space.id, { parentId: par.id, data: { id: leaf.id, title: "Deep Leaf" } });
      assertEq(path, "Docs/Deep GP/Deep Par/Deep Leaf.md", "full chain on disk");
      assert(app.vault.files.has("Docs/Deep GP.md"), "grandparent file materialized");
      assert(app.vault.files.has("Docs/Deep GP/Deep Par.md"), "parent file materialized");
      assertEq(app.vault.files.get("Docs/Deep GP/Deep Par/Deep Leaf.md"), "leaf", "leaf content");
    });

    suite("remote: rename");

    await test("applyRemoteRename renames file AND sibling folder", async () => {
      // Root A has a child → it exists as file + folder locally.
      await api.updatePageTitle(rootA.id, "Root A2");
      const ok = await engine.applyRemoteRename(rootA.id, "Root A2");
      assert(ok, "rename applied");
      assert(app.vault.files.has("Docs/Root A2.md"), "file renamed");
      assert(app.vault.folders.has("Docs/Root A2"), "folder renamed");
      assert(!app.vault.files.has("Docs/Root A.md"), "old file gone");
      assert(app.vault.files.has("Docs/Root A2/Child A1.md"), "child moved with folder");
      assertEq(engine.getMapping("Docs/Root A2/Child A1.md")?.pageId, childA1.id, "child mapping rekeyed");
      assertEq(engine.getMapping("Docs/Root A2.md")?.title, "Root A2", "title stored");
    });

    await test("applyRemoteRename is idempotent", async () => {
      const changed = await engine.applyRemoteRename(rootA.id, "Root A2");
      assertEq(changed, false, "no-op second time");
    });

    suite("remote: move");

    await test("applyRemoteMove moves file (and folder) under a new parent", async () => {
      // move Child A1 from Root A2 to Root B
      await api.movePage(childA1.id, "a0001", rootB.id);
      const ok = await engine.applyRemoteMove(childA1.id, rootB.id);
      assert(ok, "move applied");
      assert(app.vault.files.has("Docs/Root B/Child A1.md"), "file moved");
      assert(!app.vault.files.has("Docs/Root A2/Child A1.md"), "old location empty");
      assertEq(engine.getMapping("Docs/Root B/Child A1.md")?.pageId, childA1.id, "mapping moved");
    });

    await test("applyRemoteMove to root", async () => {
      await api.movePage(childA1.id, "a0002", null);
      const ok = await engine.applyRemoteMove(childA1.id, null);
      assert(ok, "move applied");
      assert(app.vault.files.has("Docs/Child A1.md"), "file at space root");
    });

    suite("remote: delete");

    await test("applyRemoteDelete removes file + folder + descendant mappings", async () => {
      // Root A2 still has its (now empty) folder
      await api.deletePage(rootA.id);
      const ok = await engine.applyRemoteDelete(rootA.id);
      assert(ok, "delete applied");
      assert(!app.vault.files.has("Docs/Root A2.md"), "file gone");
      assert(!app.vault.folders.has("Docs/Root A2"), "folder gone");
      assert(!engine.getMapping("Docs/Root A2.md"), "file mapping gone");
      assert(!engine.getMapping("Docs/Root A2"), "folder mapping gone");
    });

    await test("applyRemoteDelete on unknown page is a no-op", async () => {
      const ok = await engine.applyRemoteDelete("00000000-0000-7000-8000-000000000000");
      assertEq(ok, false, "no-op");
    });

    suite("remote: pollSpaces");

    await test("poll picks up a remote content edit", async () => {
      await api.updatePageMarkdown(rootB.id, "beta polled-edit");
      const { updated } = await engine.pollSpaces([spaceCfg]);
      assert(updated >= 1, `updated ${updated}`);
      assert((app.vault.files.get("Docs/Root B.md") ?? "").includes("beta polled-edit"), "file updated by poll");
    });

    await test("poll picks up a brand-new remote page", async () => {
      const p = await api.createPage({ spaceId: space.id, title: "Polled New", content: "from poll" });
      const { created } = await engine.pollSpaces([spaceCfg]);
      assert(created >= 1, `created ${created}`);
      assert(app.vault.files.has("Docs/Polled New.md"), "new file created");
      assertEq(app.vault.files.get("Docs/Polled New.md"), "from poll", "content");
      void p;
    });

    await test("poll picks up a remote rename", async () => {
      await api.updatePageTitle(rootB.id, "Root B Polled");
      await engine.pollSpaces([spaceCfg]);
      assert(app.vault.files.has("Docs/Root B Polled.md"), "file renamed by poll");
      assert(!app.vault.files.has("Docs/Root B.md"), "old name gone");
    });

    await test("poll picks up a remote move (REST-only, no socket event)", async () => {
      // Root B Polled (renamed earlier) lives at the space root; Deep GP exists
      const gpE = engine.fileForPageId(rootB.id);
      assert(gpE, "rootB still mapped");
      const target = engine.getMapping("Docs/Deep GP.md");
      assert(target, "Deep GP mapped");
      await api.movePage(rootB.id, "a0009", target!.pageId);
      const { updated } = await engine.pollSpaces([spaceCfg]);
      assert(updated >= 1, "poll applied the move");
      assert(app.vault.files.has("Docs/Deep GP/Root B Polled.md"), "file moved under Deep GP");
      assert(!app.vault.files.has("Docs/Root B Polled.md"), "old location gone");
    });

    await test("poll picks up a remote move back to root", async () => {
      await api.movePage(rootB.id, "a0010", null);
      await engine.pollSpaces([spaceCfg]);
      assert(app.vault.files.has("Docs/Root B Polled.md"), "file back at root");
      assert(!app.vault.files.has("Docs/Deep GP/Root B Polled.md"), "nested location gone");
    });

    await test("poll is quiet when nothing changed", async () => {
      const r1 = await engine.pollSpaces([spaceCfg]);
      assertEq(r1.updated, 0, "no updates");
      assertEq(r1.created, 0, "no creates");
    });

    suite("remote: idAsFilename variant");

    const idSpace = await createTestSpace(api as any, "RemoteId");
    const idCfg: SpaceMapping = { spaceId: idSpace.id, spaceName: idSpace.name, folder: "IdDocs", enabled: true };
    try {
      const idRoot = await api.createPage({ spaceId: idSpace.id, title: "Id Root", content: "id body" });
      const { app: idApp, engine: idEngine } = makeEngine(api, [idCfg], { idAsFilename: true });
      await idEngine.load();
      await idEngine.pullSpace(idSpace.id, "IdDocs");

      await test("applyRemoteRename only updates the mapping title (no disk rename)", async () => {
        await api.updatePageTitle(idRoot.id, "Id Root Renamed");
        await idEngine.applyRemoteRename(idRoot.id, "Id Root Renamed");
        assert(idApp.vault.files.has(`IdDocs/${idRoot.id}.md`), "file keeps id name");
        assertEq(idEngine.getMapping(`IdDocs/${idRoot.id}.md`)?.title, "Id Root Renamed", "mapping title updated");
      });

      await test("applyRemoteAdd names the new file by pageId", async () => {
        const p = await api.createPage({ spaceId: idSpace.id, title: "Id Child", parentPageId: idRoot.id, content: "idc" });
        const path = await idEngine.applyRemoteAdd(idSpace.id, { parentId: idRoot.id, data: { id: p.id, title: "Id Child" } });
        assertEq(path, `IdDocs/${idRoot.id}/${p.id}.md`, "id-named file under id-named folder");
        assertEq(idEngine.getMapping(path!)?.title, "Id Child", "human title in mapping");
      });

      await test("poll catches edits in id mode", async () => {
        await api.updatePageMarkdown(idRoot.id, "id body v2");
        const { updated } = await idEngine.pollSpaces([idCfg]);
        assert(updated >= 1, "updated");
        const raw = idApp.vault.files.get(`IdDocs/${idRoot.id}.md`) ?? "";
        assertEq(bodyOf(raw), "id body v2", "content updated (body)");
        // the file carries the title as an Obsidian alias so [[Title]] resolves
        assert(/aliases:\s*\n\s*-\s*"Id Root Renamed"/.test(raw), "alias frontmatter present");
      });
    } finally {
      await deleteTestSpace(api as any, idSpace.id);
    }
  } finally {
    await deleteTestSpace(api as any, space.id);
  }
}

if (process.argv[1] && /e2e-remote/.test(process.argv[1])) {
  run().then(() => process.exit(summary())).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
