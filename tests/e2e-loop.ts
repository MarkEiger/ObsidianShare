// Full-loop test: a simulated plugin instance (SyncEngine + DocmostSocket
// wired together exactly like main.ts) against a simulated "other user"
// (REST + the client-side socket emits the Docmost web app performs).
//
// Verifies the user-visible contract: every change made by another user
// becomes visible locally (socket for tree ops, poll for content/renames),
// and every local change becomes visible remotely.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/e2e-loop.ts

import { App, TFile } from "obsidian";
import { DocmostApi } from "../src/api";
import { DocmostSocket, IncomingWsEvent } from "../src/socket";
import { SyncEngine, hash } from "../src/sync";
import { DocmostSettings, DEFAULT_SETTINGS, SpaceMapping } from "../src/types";
import { loadCfg, suite, test, assert, assertEq, createTestSpace, deleteTestSpace, eventually, sleep, summary } from "./harness";

// Mirrors DocmostPlugin's socket wiring: serialize incoming events through
// an op chain and dispatch to the engine the same way onRemoteSocketEvent does.
class FakePlugin {
  app = new App();
  settings: DocmostSettings;
  engine: SyncEngine;
  socket: DocmostSocket;
  private chain: Promise<void> = Promise.resolve();

  constructor(api: DocmostApi, token: string, serverUrl: string, spaces: SpaceMapping[], opts: Partial<DocmostSettings> = {}) {
    this.settings = { ...DEFAULT_SETTINGS, ...opts, spaces };
    this.socket = new DocmostSocket(serverUrl, token);
    this.engine = new SyncEngine(this.app as any, api, this.settings, this.socket);
    this.engine.setSuppressEcho(() => {});
    this.socket.setOnIncoming((ev) => {
      this.chain = this.chain.catch(() => {}).then(() => this.dispatch(ev)).catch(() => {});
    });
    this.socket.connect();
  }

  private async dispatch(ev: IncomingWsEvent): Promise<void> {
    if (ev.operation === "updateOne" && Array.isArray(ev.entity) && ev.entity.includes("pages") && ev.id) {
      if (typeof ev.payload?.title === "string") {
        await this.engine.applyRemoteRename(ev.id, ev.payload.title);
      }
      try { await this.engine.applyRemoteContent(ev.id); } catch {}
    } else if (ev.operation === "addTreeNode" && ev.payload?.data?.id && ev.spaceId) {
      await this.engine.applyRemoteAdd(ev.spaceId, ev.payload);
    } else if (ev.operation === "deleteTreeNode" && ev.payload?.node?.id) {
      await this.engine.applyRemoteDelete(ev.payload.node.id);
    } else if (ev.operation === "deleteOne" && Array.isArray(ev.entity) && ev.entity.includes("pages") && ev.id) {
      await this.engine.applyRemoteDelete(ev.id);
    } else if (ev.operation === "moveTreeNode" && ev.payload?.id) {
      await this.engine.applyRemoteMove(ev.payload.id, ev.payload.parentId || null);
    }
  }

  async settle(): Promise<void> {
    await this.chain.catch(() => {});
  }

  close(): void {
    this.socket.disconnect();
  }
}

export async function run(): Promise<void> {
  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);
  const token = api.token;

  const space = await createTestSpace(api as any, "Loop");
  const spaceCfg: SpaceMapping = { spaceId: space.id, spaceName: space.name, folder: "Docs", enabled: true };

  // the "other user": their own REST client + socket, like the web app
  const webApi = new DocmostApi(cfg.serverUrl, token);
  const webSock = new DocmostSocket(cfg.serverUrl, token);
  const webReceived: IncomingWsEvent[] = [];
  webSock.setOnIncoming((ev) => webReceived.push(ev));
  webSock.connect();

  const plugin = new FakePlugin(api, token, cfg.serverUrl, [spaceCfg]);

  try {
    suite("loop: bootstrap (the moment a space is pulled)");

    const seedRoot = await webApi.createPage({ spaceId: space.id, title: "Existing Root", content: "seed body" });
    const seedChild = await webApi.createPage({ spaceId: space.id, title: "Existing Child", parentPageId: seedRoot.id, content: "child body" });

    await test("pullSpace materializes the existing tree", async () => {
      await plugin.engine.load();
      const n = await plugin.engine.pullSpace(space.id, "Docs");
      assertEq(n, 2, "two pages pulled");
      assertEq(plugin.app.vault.files.get("Docs/Existing Root.md"), "seed body", "root body");
      assertEq(plugin.app.vault.files.get("Docs/Existing Root/Existing Child.md"), "child body", "child body");
    });

    suite("loop: other user → plugin (socket events)");

    await eventually(() => assert(plugin.socket.isConnected() && webSock.isConnected(), "both sockets up"));

    let webPageId = "";
    await test("web create (REST + addTreeNode emit) appears locally", async () => {
      const p = await webApi.createPage({ spaceId: space.id, title: "Web Created", content: "from web" });
      webPageId = p.id;
      webSock.emitAddTreeNode(space.id, null, {
        id: p.id,
        slugId: p.slugId,
        name: p.title,
        title: p.title,
        spaceId: space.id,
        parentPageId: null,
        children: [],
        hasChildren: false,
      });
      await eventually(async () => {
        await plugin.settle();
        assertEq(plugin.app.vault.files.get("Docs/Web Created.md"), "from web", "file created locally");
      });
    });

    await test("web move (REST + moveTreeNode emit) moves the local file", async () => {
      await webApi.movePage(webPageId, "a0003", seedRoot.id);
      webSock.emitMoveTreeNode(space.id, webPageId, seedRoot.id, null, 0, "a0003", { title: "Web Created" });
      await eventually(async () => {
        await plugin.settle();
        assert(plugin.app.vault.files.has("Docs/Existing Root/Web Created.md"), "file moved under parent");
        assert(!plugin.app.vault.files.has("Docs/Web Created.md"), "old location gone");
      });
    });

    await test("web delete (REST + deleteTreeNode emit) removes the local file", async () => {
      await webApi.deletePage(webPageId);
      webSock.emitDeleteTreeNode(space.id, { id: webPageId, spaceId: space.id, name: "Web Created" });
      await eventually(async () => {
        await plugin.settle();
        assert(!plugin.app.vault.files.has("Docs/Existing Root/Web Created.md"), "file deleted locally");
      });
    });

    suite("loop: other user → plugin (poll fallback, REST-only changes)");

    await test("REST-only content edit lands via poll", async () => {
      await webApi.updatePageMarkdown(seedChild.id, "child body EDITED elsewhere");
      const { updated } = await plugin.engine.pollSpaces([spaceCfg]);
      assert(updated >= 1, "poll detected the edit");
      assertEq(
        plugin.app.vault.files.get("Docs/Existing Root/Existing Child.md"),
        "child body EDITED elsewhere",
        "local file updated",
      );
    });

    await test("REST-only rename lands via poll", async () => {
      await webApi.updatePageTitle(seedChild.id, "Existing Child Renamed");
      await plugin.engine.pollSpaces([spaceCfg]);
      assert(plugin.app.vault.files.has("Docs/Existing Root/Existing Child Renamed.md"), "file renamed");
      assert(!plugin.app.vault.files.has("Docs/Existing Root/Existing Child.md"), "old name gone");
    });

    await test("REST-only new page lands via poll", async () => {
      const p = await webApi.createPage({ spaceId: space.id, title: "Poll Discovered", content: "pd" });
      const { created } = await plugin.engine.pollSpaces([spaceCfg]);
      assert(created >= 1, "poll created it");
      assertEq(plugin.app.vault.files.get("Docs/Poll Discovered.md"), "pd", "content present");
      void p;
    });

    suite("loop: plugin → other user");

    await test("local create is pushed and announced over the socket", async () => {
      webReceived.length = 0;
      const f = await plugin.app.vault.create("Docs/Local Note.md", "written in obsidian");
      await plugin.engine.pushFile(f as any, space.id, "Docs");
      const m = plugin.engine.getMapping("Docs/Local Note.md");
      assert(m, "mapping exists");
      const remote = await webApi.getPageMarkdown(m!.pageId);
      assertEq(remote.title, "Local Note", "remote title");
      assert(remote.content.includes("written in obsidian"), "remote content");
      await eventually(() => {
        assert(webReceived.some((e) => e.operation === "addTreeNode" && e.payload?.data?.id === m!.pageId), "web client got addTreeNode");
      });
    });

    await test("local edit is pushed and announced over the socket", async () => {
      webReceived.length = 0;
      const f = plugin.app.vault.getAbstractFileByPath("Docs/Local Note.md") as TFile;
      await plugin.app.vault.modify(f as any, "edited in obsidian");
      await plugin.engine.pushFile(f as any, space.id, "Docs");
      const m = plugin.engine.getMapping("Docs/Local Note.md")!;
      const remote = await webApi.getPageMarkdown(m.pageId);
      assert(remote.content.includes("edited in obsidian"), "remote content updated");
      await eventually(() => {
        assert(webReceived.some((e) => e.operation === "updateOne" && e.id === m.pageId), "web client got updateOne");
      });
    });

    await test("local delete reaches the server and the other client", async () => {
      webReceived.length = 0;
      const m = plugin.engine.getMapping("Docs/Local Note.md")!;
      // main.ts onVaultDeleteFile sequence:
      plugin.engine.removeMapping("Docs/Local Note.md");
      await plugin.engine.save();
      const f = plugin.app.vault.getAbstractFileByPath("Docs/Local Note.md")!;
      await plugin.app.vault.trash(f, false);
      await api.deletePage(m.pageId);
      plugin.socket.emitDeleteTreeNode(space.id, { id: m.pageId, spaceId: space.id, name: "Local Note" });
      const root = await webApi.sidebarPages(space.id);
      assert(!root.some((p) => p.id === m.pageId), "gone from sidebar");
      await eventually(() => {
        assert(webReceived.some((e) => e.operation === "deleteTreeNode" && e.payload?.node?.id === m.pageId), "web client got deleteTreeNode");
      });
    });

    suite("loop: echo safety");

    await test("plugin's own push does not bounce back as a local change", async () => {
      const f = await plugin.app.vault.create("Docs/Echo Check.md", "echo v1");
      await plugin.engine.pushFile(f as any, space.id, "Docs");
      const before = plugin.app.vault.files.get("Docs/Echo Check.md");
      await plugin.settle();
      await sleep(1200); // give any echo time to arrive
      await plugin.settle();
      assertEq(plugin.app.vault.files.get("Docs/Echo Check.md"), before, "content unchanged");
      // poll right after our own push must not rewrite or duplicate
      const r = await plugin.engine.pollSpaces([spaceCfg]);
      assertEq(r.created, 0, "no duplicate created by poll");
      assertEq(plugin.app.vault.files.get("Docs/Echo Check.md"), before, "content still unchanged");
    });
  } finally {
    plugin.close();
    webSock.disconnect();
    await deleteTestSpace(api as any, space.id);
  }
}

if (process.argv[1] && /e2e-loop/.test(process.argv[1])) {
  run().then(() => process.exit(summary())).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
