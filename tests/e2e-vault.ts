// End-to-end test of src/vault-ops.ts — the REAL local-vault-event handlers
// (rename/move/create/delete for files and folders) driven through mock
// vault events wired exactly like main.ts wires them, against the live
// server. Covers both naming modes, nested folders, siblings, duplicate
// titles, and moves in/out of the space folder.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/e2e-vault.ts

import { App, TFile, TFolder, TAbstractFile } from "obsidian";
import { DocmostApi } from "../src/api";
import { SyncEngine } from "../src/sync";
import { VaultOps } from "../src/vault-ops";
import { DocmostSettings, DEFAULT_SETTINGS, SpaceMapping } from "../src/types";
import { loadCfg, suite, test, assert, assertEq, createTestSpace, deleteTestSpace, eventually, sleep, summary } from "./harness";

// Event glue replicated from main.ts onload(): seenPaths, prefix-matched
// echo suppression, and a serialized op chain.
class MiniPlugin {
  app = new App();
  settings: DocmostSettings;
  engine: SyncEngine;
  ops: VaultOps;
  private suppressed = new Set<string>();
  private seen = new Set<string>();
  private chain: Promise<void> = Promise.resolve();

  constructor(api: DocmostApi, spaces: SpaceMapping[], opts: Partial<DocmostSettings> = {}) {
    this.settings = { ...DEFAULT_SETTINGS, ...opts, spaces };
    this.engine = new SyncEngine(this.app as any, api, this.settings, null);
    this.engine.setSuppressEcho((p) => this.suppress(p));
    this.ops = new VaultOps({
      app: this.app as any,
      settings: this.settings,
      engine: this.engine,
      api: () => api,
      socket: () => null,
      suppress: (p) => this.suppress(p),
    });

    this.app.vault.on("rename", (f: TAbstractFile, oldPath: string) => {
      if (this.seen.has(oldPath)) {
        this.seen.delete(oldPath);
        this.seen.add(f.path);
      }
      if (this.isSuppressed(f.path) || this.isSuppressed(oldPath)) return;
      if (f instanceof TFile && f.extension === "md") {
        this.enqueue(() => this.ops.onRenameFile(f, oldPath));
      } else if (f instanceof TFolder) {
        this.enqueue(() => this.ops.onRenameFolder(f, oldPath));
      }
    });

    this.app.vault.on("create", (f: TAbstractFile) => {
      if (this.isSuppressed(f.path)) {
        this.seen.add(f.path);
        return;
      }
      if (this.seen.has(f.path)) return;
      this.seen.add(f.path);
      if (f instanceof TFolder) {
        this.enqueue(() => this.ops.onCreateFolder(f));
      } else if (f instanceof TFile && f.extension === "md") {
        this.enqueue(() => this.ops.onCreateFile(f));
      }
    });

    this.app.vault.on("delete", (f: TAbstractFile) => {
      this.seen.delete(f.path);
      if (this.isSuppressed(f.path)) return;
      if (f instanceof TFile && f.extension === "md") {
        this.enqueue(() => this.ops.onDeleteFile(f.path));
      } else if (f instanceof TFolder) {
        this.enqueue(() => this.ops.onDeleteFolder(f.path));
      }
    });
  }

  private suppress(p: string): void {
    this.suppressed.add(p);
    this.seen.add(p);
    setTimeout(() => this.suppressed.delete(p), 1500);
  }

  private isSuppressed(path: string): boolean {
    if (this.suppressed.has(path)) return true;
    for (const p of this.suppressed) if (path.startsWith(p + "/")) return true;
    return false;
  }

  private enqueue(fn: () => Promise<void>): void {
    this.chain = this.chain.catch(() => {}).then(fn).catch((e) => {
      console.log("  [op error]", e?.message ?? e);
    });
  }

  primeSeen(): void {
    this.seen.clear();
    const walk = (af: TAbstractFile) => {
      this.seen.add(af.path);
      if (af instanceof TFolder) for (const c of af.children) walk(c);
    };
    walk(this.app.vault.getRoot());
  }

  async settle(): Promise<void> {
    // ops can enqueue follow-up renames (restore); drain twice
    await this.chain.catch(() => {});
    await this.chain.catch(() => {});
  }

  // Simulate user actions. Each waits out the plugin's 1.5s echo-
  // suppression window first — a human can't re-touch a path the plugin
  // just wrote within that window, but back-to-back test steps can.
  private async pace(): Promise<void> {
    if (this.suppressed.size) await sleep(1600);
  }
  async userRename(path: string, newPath: string): Promise<void> {
    await this.pace();
    const af = this.app.vault.getAbstractFileByPath(path);
    if (!af) throw new Error(`no such path ${path}`);
    this.app.vault._rename(path, newPath);
    await this.settle();
  }
  async userCreate(path: string, content: string): Promise<void> {
    await this.pace();
    await this.app.vault.create(path, content);
    await this.settle();
  }
  async userCreateFolder(path: string): Promise<void> {
    await this.pace();
    await this.app.vault.createFolder(path);
    await this.settle();
  }
  async userDelete(path: string): Promise<void> {
    await this.pace();
    const af = this.app.vault.getAbstractFileByPath(path);
    if (!af) throw new Error(`no such path ${path}`);
    this.app.vault._deletePath(path);
    await this.settle();
  }
}

export async function run(): Promise<void> {
  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);

  // ===================== idAsFilename mode ============================
  {
    const space = await createTestSpace(api as any, "VaultId");
    const spaceCfg: SpaceMapping = { spaceId: space.id, spaceName: space.name, folder: "Docs", enabled: true };
    const plugin = new MiniPlugin(api, [spaceCfg], { idAsFilename: true });

    try {
      const root = await api.createPage({ spaceId: space.id, title: "Root", content: "root body" });
      const child = await api.createPage({ spaceId: space.id, title: "Child", parentPageId: root.id, content: "child body" });
      const grand = await api.createPage({ spaceId: space.id, title: "Grand", parentPageId: child.id, content: "grand body" });
      const plain = await api.createPage({ spaceId: space.id, title: "Plain", content: "plain body" });

      await plugin.engine.load();
      await plugin.engine.pullSpace(space.id, "Docs");
      plugin.primeSeen();

      suite("vault(id): right-click rename = retitle");

      await test("file rename pushes title and restores {id}.md on disk", async () => {
        await plugin.userRename(`Docs/${plain.id}.md`, "Docs/My Plain Title.md");
        await eventually(async () => {
          const remote = await api.getPageMarkdown(plain.id);
          assertEq(remote.title, "My Plain Title", "remote title updated");
        });
        assert(plugin.app.vault.files.has(`Docs/${plain.id}.md`), "disk name restored to id");
        assert(!plugin.app.vault.files.has("Docs/My Plain Title.md"), "typed name not left behind");
        assertEq(plugin.engine.getMapping(`Docs/${plain.id}.md`)?.title, "My Plain Title", "mapping title");
        // the alias frontmatter follows the new title so [[My Plain Title]] resolves
        const txt = plugin.app.vault.files.get(`Docs/${plain.id}.md`) ?? "";
        assert(/aliases:\s*\n\s*-\s*"My Plain Title"/.test(txt), "alias frontmatter refreshed to new title");
      });

      await test("folder rename pushes title and restores {id} on disk", async () => {
        await plugin.userRename(`Docs/${root.id}`, "Docs/Root Folder Title");
        await eventually(async () => {
          const remote = await api.getPageMarkdown(root.id);
          assertEq(remote.title, "Root Folder Title", "remote title updated");
        });
        assert(plugin.app.vault.folders.has(`Docs/${root.id}`), "folder restored to id name");
        assert(!plugin.app.vault.folders.has("Docs/Root Folder Title"), "typed name not left behind");
        assert(plugin.app.vault.files.has(`Docs/${root.id}/${child.id}.md`), "child still inside");
        assertEq(plugin.engine.getMapping(`Docs/${root.id}/${child.id}.md`)?.pageId, child.id, "child mapping intact");
        // BOTH entries (file + folder) carry the new title
        assertEq(plugin.engine.getMapping(`Docs/${root.id}.md`)?.title, "Root Folder Title", "sibling file title");
        assertEq(plugin.engine.getMapping(`Docs/${root.id}`)?.title, "Root Folder Title", "folder title");
      });

      await test("nested folder rename (deep) also retitles + restores", async () => {
        await plugin.userRename(`Docs/${root.id}/${child.id}`, `Docs/${root.id}/Child Title`);
        await eventually(async () => {
          const remote = await api.getPageMarkdown(child.id);
          assertEq(remote.title, "Child Title", "remote title");
        });
        assert(plugin.app.vault.folders.has(`Docs/${root.id}/${child.id}`), "nested folder restored");
        assert(plugin.app.vault.files.has(`Docs/${root.id}/${child.id}/${grand.id}.md`), "grandchild intact");
      });

      await test("two renames in a row both land (restore doesn't eat the second)", async () => {
        await plugin.userRename(`Docs/${plain.id}.md`, "Docs/tmp-x.md");
        await eventually(async () => {
          assertEq((await api.getPageMarkdown(plain.id)).title, "tmp-x", "first retitle");
        });
        assert(plugin.app.vault.files.has(`Docs/${plain.id}.md`), "restored after first rename");
        await plugin.userRename(`Docs/${plain.id}.md`, "Docs/Plain Again.md");
        await eventually(async () => {
          assertEq((await api.getPageMarkdown(plain.id)).title, "Plain Again", "second retitle");
        });
        assert(plugin.app.vault.files.has(`Docs/${plain.id}.md`), "restored after second rename");
      });

      suite("vault(id): create");

      let newPageId = "";
      await test("new Untitled.md becomes {id}.md with empty title", async () => {
        await plugin.userCreate("Docs/Untitled.md", "");
        const entry = plugin.engine
          .findAllByPageId("")
          .length; // noop, keep types happy
        void entry;
        const mapped = Object.entries((plugin.engine as any).mapping as Record<string, any>).find(
          ([, m]) => (m.title ?? null) === "" && m.spaceId === space.id,
        );
        assert(mapped, "mapping with empty title exists");
        newPageId = mapped![1].pageId;
        assert(plugin.app.vault.files.has(`Docs/${newPageId}.md`), "file named by id");
        const remote = await api.getPageMarkdown(newPageId);
        assertEq(remote.title ?? "", "", "remote title empty");
      });

      await test("new folder + file inside create parented pages", async () => {
        await plugin.userCreateFolder("Docs/Fresh Folder");
        await plugin.userCreate("Docs/Fresh Folder/Idea.md", "idea body");
        const folderM = plugin.engine.getMapping("Docs/Fresh Folder");
        assert(folderM, "folder mapped");
        const remoteFolder = await api.getPageMarkdown(folderM!.pageId);
        assertEq(remoteFolder.title, "Fresh Folder", "folder page title");
        const fileEntry = Object.entries((plugin.engine as any).mapping as Record<string, any>).find(
          ([, m]) => m.title === "Idea",
        );
        assert(fileEntry, "file mapped");
        const remoteFile = await api.getPageMarkdown(fileEntry![1].pageId);
        assertEq(remoteFile.parentPageId ?? null, folderM!.pageId, "file parented to folder page");
        assertEq(fileEntry![0], `Docs/Fresh Folder/${fileEntry![1].pageId}.md`, "file renamed to id");
      });

      suite("vault(id): move");

      await test("moving a file into a pulled folder reparents remotely", async () => {
        await plugin.userRename(`Docs/${plain.id}.md`, `Docs/${root.id}/${plain.id}.md`);
        await eventually(async () => {
          const remote = await api.getPageMarkdown(plain.id);
          assertEq(remote.parentPageId ?? null, root.id, "reparented under Root");
        });
        assertEq(plugin.engine.getMapping(`Docs/${root.id}/${plain.id}.md`)?.pageId, plain.id, "mapping moved");
      });

      await test("moving a page's FILE moves its sibling folder along", async () => {
        // child has file + folder under Docs/{root.id}/ — move file to space root
        await plugin.userRename(`Docs/${root.id}/${child.id}.md`, `Docs/${child.id}.md`);
        await eventually(async () => {
          const remote = await api.getPageMarkdown(child.id);
          assertEq(remote.parentPageId ?? null, null, "child now a root page");
        });
        assert(plugin.app.vault.folders.has(`Docs/${child.id}`), "sibling folder moved too");
        assert(plugin.app.vault.files.has(`Docs/${child.id}/${grand.id}.md`), "grandchild followed");
        assertEq(plugin.engine.getMapping(`Docs/${child.id}/${grand.id}.md`)?.pageId, grand.id, "grandchild mapping followed");
      });

      suite("vault(id): delete");

      await test("deleting a file trashes the remote page", async () => {
        await plugin.userDelete(`Docs/${newPageId}.md`);
        await eventually(async () => {
          const rootPages = await api.sidebarPages(space.id);
          assert(!rootPages.some((p) => p.id === newPageId), "gone from sidebar");
        });
      });

      await test("deleting a folder trashes the page and its local sibling file", async () => {
        await plugin.userDelete(`Docs/${child.id}`);
        await eventually(async () => {
          const rootPages = await api.sidebarPages(space.id);
          assert(!rootPages.some((p) => p.id === child.id), "child page trashed");
        });
        assert(!plugin.app.vault.files.has(`Docs/${child.id}.md`), "sibling file removed locally");
        assert(!plugin.engine.getMapping(`Docs/${child.id}.md`), "sibling mapping removed");
      });

      await test("moving a file OUT of the space folder trashes the remote page", async () => {
        plugin.app.vault._mkdirp("Outside");
        plugin.primeSeen();
        await plugin.userRename(`Docs/${root.id}/${plain.id}.md`, `Outside/${plain.id}.md`);
        await eventually(async () => {
          const rootPages = await api.sidebarPages(space.id);
          const kids = await api.sidebarPages(space.id, root.id);
          assert(
            !rootPages.some((p) => p.id === plain.id) && !kids.some((p) => p.id === plain.id),
            "page trashed after moving out",
          );
        });
        assert(!plugin.engine.getMapping(`Outside/${plain.id}.md`), "mapping cleared");
      });
    } finally {
      await deleteTestSpace(api as any, space.id);
    }
  }

  // ===================== title-filename mode ==========================
  {
    const space = await createTestSpace(api as any, "VaultTitle");
    const spaceCfg: SpaceMapping = { spaceId: space.id, spaceName: space.name, folder: "Notes", enabled: true };
    const plugin = new MiniPlugin(api, [spaceCfg], { idAsFilename: false });

    try {
      const root = await api.createPage({ spaceId: space.id, title: "Alpha", content: "alpha" });
      const child = await api.createPage({ spaceId: space.id, title: "Beta", parentPageId: root.id, content: "beta" });
      const dupA = await api.createPage({ spaceId: space.id, title: "Dup", content: "dup one" });
      const dupB = await api.createPage({ spaceId: space.id, title: "Dup", content: "dup two" });

      await plugin.engine.load();
      await plugin.engine.pullSpace(space.id, "Notes");
      plugin.primeSeen();

      suite("vault(title): duplicate titles");

      await test("two same-titled siblings pull into distinct files", async () => {
        const contents = [plugin.app.vault.files.get("Notes/Dup.md"), plugin.app.vault.files.get("Notes/Dup 1.md")];
        assert(contents.includes("dup one") && contents.includes("dup two"), `both pulled: ${JSON.stringify(contents)}`);
        const ids = [plugin.engine.getMapping("Notes/Dup.md")?.pageId, plugin.engine.getMapping("Notes/Dup 1.md")?.pageId];
        assert(ids.includes(dupA.id) && ids.includes(dupB.id), "both mapped");
      });

      suite("vault(title): rename pushes titles");

      await test("file rename updates the remote title and keeps the disk name", async () => {
        await plugin.userRename("Notes/Alpha/Beta.md", "Notes/Alpha/Beta2.md");
        await eventually(async () => {
          const remote = await api.getPageMarkdown(child.id);
          assertEq(remote.title, "Beta2", "remote title");
        });
        assert(plugin.app.vault.files.has("Notes/Alpha/Beta2.md"), "disk keeps typed name");
        assertEq(plugin.engine.getMapping("Notes/Alpha/Beta2.md")?.pageId, child.id, "mapping rekeyed");
      });

      await test("folder rename updates the remote title and rekeys children", async () => {
        await plugin.userRename("Notes/Alpha", "Notes/Alpha2");
        await eventually(async () => {
          const remote = await api.getPageMarkdown(root.id);
          assertEq(remote.title, "Alpha2", "remote title");
        });
        assertEq(plugin.engine.getMapping("Notes/Alpha2/Beta2.md")?.pageId, child.id, "child rekeyed");
        // children were NOT retitled remotely by the ripple
        const remoteChild = await api.getPageMarkdown(child.id);
        assertEq(remoteChild.title, "Beta2", "child title untouched");
      });

      suite("vault(title): create / move / delete");

      await test("nested create builds the ancestor chain", async () => {
        await plugin.userCreateFolder("Notes/X/Y");
        await plugin.userCreate("Notes/X/Y/Leaf.md", "leaf body");
        const xm = plugin.engine.getMapping("Notes/X");
        const ym = plugin.engine.getMapping("Notes/X/Y");
        const lm = plugin.engine.getMapping("Notes/X/Y/Leaf.md");
        assert(xm && ym && lm, "all mapped");
        const leaf = await api.getPageMarkdown(lm!.pageId);
        assertEq(leaf.parentPageId ?? null, ym!.pageId, "leaf under Y");
        const y = await api.getPageMarkdown(ym!.pageId);
        assertEq(y.parentPageId ?? null, xm!.pageId, "Y under X");
      });

      await test("moving a file between folders reparents remotely", async () => {
        await plugin.userRename("Notes/X/Y/Leaf.md", "Notes/Leaf.md");
        const lm = plugin.engine.getMapping("Notes/Leaf.md")!;
        await eventually(async () => {
          const remote = await api.getPageMarkdown(lm.pageId);
          assertEq(remote.parentPageId ?? null, null, "now at root");
        });
      });

      await test("deleting a folder trashes the page tree remotely", async () => {
        await plugin.userDelete("Notes/Alpha2");
        await eventually(async () => {
          const rootPages = await api.sidebarPages(space.id);
          assert(!rootPages.some((p) => p.id === root.id), "Alpha gone");
        });
        assert(!plugin.engine.getMapping("Notes/Alpha2/Beta2.md"), "descendant mappings cleared");
        // sibling file Alpha2.md was trashed locally too (server cascades)
        assert(!plugin.app.vault.files.has("Notes/Alpha2.md"), "sibling file cleaned up");
      });

      await test("deleting a plain file trashes its page", async () => {
        const dm = plugin.engine.getMapping("Notes/Dup.md")!;
        await plugin.userDelete("Notes/Dup.md");
        await eventually(async () => {
          const rootPages = await api.sidebarPages(space.id);
          assert(!rootPages.some((p) => p.id === dm.pageId), "page trashed");
        });
      });
    } finally {
      await deleteTestSpace(api as any, space.id);
    }
  }
}

if (process.argv[1] && /e2e-vault/.test(process.argv[1])) {
  run().then(() => process.exit(summary())).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
