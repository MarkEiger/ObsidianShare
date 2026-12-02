// End-to-end test of attachment / non-markdown file sync (src/attachments.ts)
// against the live server: download on pull, upload on push (native image /
// attachment nodes), round trip, rename, unreferenced files, delete, modify
// and the synchronous LinkResolver used by the collab converter.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/e2e-attachments.ts

import { App, TFile, TFolder, TAbstractFile } from "obsidian";
import { DocmostApi } from "../src/api";
import { SyncEngine, hash } from "../src/sync";
import { VaultOps } from "../src/vault-ops";
import { AttachmentManager } from "../src/attachments";
import { DocmostSettings, DEFAULT_SETTINGS, SpaceMapping } from "../src/types";
import { loadCfg, suite, test, assert, assertEq, createTestSpace, deleteTestSpace, eventually, sleep, summary } from "./harness";

const PNG = b64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");

function b64(s: string): ArrayBuffer {
  const u = Buffer.from(s, "base64");
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
}
function bytes(...xs: number[]): ArrayBuffer {
  return new Uint8Array(xs).buffer;
}
function text(s: string): ArrayBuffer {
  const u = new TextEncoder().encode(s);
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
}
function eqBuf(a: ArrayBuffer, b: ArrayBuffer): boolean {
  return Buffer.from(a).equals(Buffer.from(b));
}

// main.ts event glue, including the non-md branches.
class MiniPlugin {
  app = new App();
  settings: DocmostSettings;
  engine: SyncEngine;
  ops: VaultOps;
  att: AttachmentManager;
  private suppressed = new Set<string>();
  private seen = new Set<string>();
  private chain: Promise<void> = Promise.resolve();

  constructor(public api: DocmostApi, spaces: SpaceMapping[], opts: Partial<DocmostSettings> = {}) {
    this.settings = { ...DEFAULT_SETTINGS, unreferencedDelayMs: 400, ...opts, spaces };
    this.engine = new SyncEngine(this.app as any, api, this.settings, null);
    this.engine.setSuppressEcho((p) => this.suppress(p));
    this.att = new AttachmentManager({
      app: this.app as any,
      settings: this.settings,
      api: () => api,
      suppress: (p) => this.suppress(p),
    });
    this.engine.setAttachments(this.att);
    this.ops = new VaultOps({
      app: this.app as any,
      settings: this.settings,
      engine: this.engine,
      api: () => api,
      socket: () => null,
      suppress: (p) => this.suppress(p),
    });

    const v = this.app.vault;
    v.on("rename", (f: TAbstractFile, oldPath: string) => {
      if (this.isSuppressed(f.path) || this.isSuppressed(oldPath)) return;
      if (f instanceof TFile && f.extension === "md") this.enqueue(() => this.ops.onRenameFile(f, oldPath));
      else if (f instanceof TFile) this.enqueue(async () => this.ops.onRenameOther(f, oldPath));
      else if (f instanceof TFolder) this.enqueue(() => this.ops.onRenameFolder(f, oldPath));
    });
    v.on("create", (f: TAbstractFile) => {
      if (this.isSuppressed(f.path)) {
        this.seen.add(f.path);
        return;
      }
      if (this.seen.has(f.path)) return;
      this.seen.add(f.path);
      if (f instanceof TFolder) this.enqueue(() => this.ops.onCreateFolder(f));
      else if (f instanceof TFile && f.extension === "md") this.enqueue(() => this.ops.onCreateFile(f));
      else if (f instanceof TFile) this.enqueue(async () => this.ops.onCreateOther(f));
    });
    v.on("delete", (f: TAbstractFile) => {
      this.seen.delete(f.path);
      if (this.isSuppressed(f.path)) return;
      if (f instanceof TFile && f.extension === "md") this.enqueue(() => this.ops.onDeleteFile(f.path));
      else if (f instanceof TFile) this.enqueue(async () => this.ops.onDeleteOther(f.path));
      else if (f instanceof TFolder) this.enqueue(() => this.ops.onDeleteFolder(f.path));
    });
    v.on("modify", (f: TAbstractFile) => {
      if (!(f instanceof TFile) || this.isSuppressed(f.path)) return;
      if (f.extension !== "md") {
        this.enqueue(() => this.ops.onModifyOther(f));
        return;
      }
      // auto-push (main.ts autoPushFile)
      this.enqueue(async () => {
        const m = this.engine.getMapping(f.path);
        const s = this.engine.spaceForFile(f.path, this.settings.spaces);
        if (!m || !s) return;
        const content = await this.app.vault.read(f);
        if (m.lastSyncedHash === hash(content)) return;
        await this.engine.pushFile(f, s.spaceId, s.folder);
      });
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
    await this.chain.catch(() => {});
    await this.att.flush();
    await this.chain.catch(() => {});
  }
  private async pace(): Promise<void> {
    if (this.suppressed.size) await sleep(1600);
  }
  async userCreate(path: string, content: string): Promise<void> {
    await this.pace();
    await this.app.vault.create(path, content);
    await this.settle();
  }
  async userCreateBinary(path: string, data: ArrayBuffer): Promise<void> {
    await this.pace();
    await this.app.vault.createBinary(path, data);
    await this.settle();
  }
  async userModify(path: string, content: string): Promise<void> {
    await this.pace();
    await this.app.vault.modify(this.app.vault.getAbstractFileByPath(path) as TFile, content);
    await this.settle();
  }
  async userModifyBinary(path: string, data: ArrayBuffer): Promise<void> {
    await this.pace();
    await this.app.vault.modifyBinary(this.app.vault.getAbstractFileByPath(path) as TFile, data);
    await this.settle();
  }
  async userRename(path: string, newPath: string): Promise<void> {
    await this.pace();
    this.app.vault._rename(path, newPath);
    await this.settle();
  }
  async userDelete(path: string): Promise<void> {
    await this.pace();
    this.app.vault._deletePath(path);
    await this.settle();
  }
  async userCreateFolder(path: string): Promise<void> {
    await this.pace();
    await this.app.vault.createFolder(path);
    await this.settle();
  }
}

async function upload(api: DocmostApi, pageId: string, name: string, data: ArrayBuffer, mime: string) {
  return api.uploadFile(pageId, name, data, mime);
}

async function pageJson(api: DocmostApi, pageId: string): Promise<any> {
  const r = await (api as any).request("/pages/info", { pageId, format: "json" });
  return (r?.data ?? r).content;
}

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

function fileIdOf(src: string): string | null {
  const m = String(src).match(/\/api\/files\/([0-9a-f-]{36})\//);
  return m ? m[1] : null;
}

export async function run(): Promise<void> {
  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);

  const space = await createTestSpace(api as any, "Attach");
  const spaceCfg: SpaceMapping = { spaceId: space.id, spaceName: space.name, folder: "Docs", enabled: true };
  const plugin = new MiniPlugin(api, [spaceCfg]);
  const v = plugin.app.vault;

  try {
    // ---- remote → local ---------------------------------------------------
    suite("attachments: pull");

    const page = await api.createPage({ spaceId: space.id, title: "Gallery", content: "intro" });
    const img = await upload(api, page.id, "dot.png", PNG, "image/png");
    const pdf = await upload(api, page.id, "report.pdf", text("%PDF-1.4 hello"), "application/pdf");
    await (api as any).request("/pages/update", {
      pageId: page.id,
      format: "json",
      operation: "replace",
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "intro" }] },
          { type: "image", attrs: { src: `/api/files/${img.id}/${img.fileName}`, alt: "dot", attachmentId: img.id } },
          {
            type: "attachment",
            attrs: {
              url: `/api/files/${pdf.id}/${pdf.fileName}`,
              name: pdf.fileName,
              mime: "application/pdf",
              size: pdf.fileSize,
              attachmentId: pdf.id,
            },
          },
        ],
      },
    });

    await plugin.att.load();
    await plugin.engine.load();
    await plugin.engine.pullSpace(space.id, "Docs");
    plugin.primeSeen();

    await test("pull downloads referenced files byte-for-byte into Docs/_attachments", async () => {
      assert(v.files.has("Docs/_attachments/dot.png"), `dot.png present (files: ${[...v.files.keys()].join(", ")})`);
      assert(v.files.has("Docs/_attachments/report.pdf"), "report.pdf present");
      assert(eqBuf(v.files.get("Docs/_attachments/dot.png"), PNG), "png bytes identical");
      assert(eqBuf(v.files.get("Docs/_attachments/report.pdf"), text("%PDF-1.4 hello")), "pdf bytes identical");
    });

    await test("note links point at the vault copies", async () => {
      const md: string = v.files.get("Docs/Gallery.md");
      assert(md.includes("![dot](Docs/_attachments/dot.png)"), `image link localized:\n${md}`);
      assert(md.includes("(Docs/_attachments/report.pdf)"), `attachment link localized:\n${md}`);
      assert(!md.includes("/api/files/"), "no server URLs left");
    });

    await test("attachment ids recorded; sync state is clean (no spurious change)", async () => {
      assertEq(plugin.att.findByAttachmentId(img.id)?.path, "Docs/_attachments/dot.png", "img record");
      assertEq(plugin.att.findByAttachmentId(pdf.id)?.path, "Docs/_attachments/report.pdf", "pdf record");
      const r = await plugin.engine.applyRemoteContent(page.id);
      assertEq(r, "unchanged", "remote vs local hash agree");
    });

    await test("_attachments folder never becomes a Docmost page", async () => {
      const roots = await api.sidebarPages(space.id);
      assert(!roots.some((p) => p.title === "_attachments"), `roots: ${roots.map((p) => p.title).join(", ")}`);
    });

    await test("pushing the pulled note back keeps native nodes and does not re-upload", async () => {
      const f = v.getAbstractFileByPath("Docs/Gallery.md") as TFile;
      await plugin.userModify(f.path, (v.files.get(f.path) as string) + "\n\nmore text");
      await eventually(async () => {
        const doc = await pageJson(api, page.id);
        assert(JSON.stringify(doc).includes("more text"), "edit arrived");
        assertEq(nodes(doc, "image").map((n) => fileIdOf(n.attrs.src)), [img.id], "same image id");
        assertEq(nodes(doc, "attachment").map((n) => n.attrs.attachmentId), [pdf.id], "same attachment id");
      });
    });

    await test("re-pull is idempotent (no duplicate downloads)", async () => {
      await plugin.engine.pullSpace(space.id, "Docs");
      const att = [...v.files.keys()].filter((p) => p.startsWith("Docs/_attachments/"));
      assertEq(att.sort(), ["Docs/_attachments/dot.png", "Docs/_attachments/report.pdf"], "attachments");
    });

    // ---- local → remote ---------------------------------------------------
    suite("attachments: push");
    plugin.primeSeen();

    const pic = PNG.slice(0);
    const sheet = bytes(0, 1, 2, 3, 250, 251, 252, 253, 254, 255);
    await plugin.userCreateBinary("Docs/pic.png", pic);
    await plugin.userCreateBinary("Docs/data sheet.bin", sheet);
    await plugin.userCreate("Docs/Note.md", "hello\n\n![[pic.png]]\n\n[[data sheet.bin]]\n\nsee [the sheet](data%20sheet.bin) inline\n");
    const noteId = () => plugin.engine.getMapping("Docs/Note.md")?.pageId;

    await test("new note with local embeds creates a page with native image + attachment nodes", async () => {
      assert(noteId(), "note mapped");
      await eventually(async () => {
        const doc = await pageJson(api, noteId()!);
        const imgs = nodes(doc, "image");
        const atts = nodes(doc, "attachment");
        assertEq(imgs.length, 1, "one image node");
        assertEq(atts.length, 1, "one attachment node");
        assert(String(imgs[0].attrs.src).startsWith("/api/files/"), "image src is a server URL");
        assertEq(atts[0].attrs.name, "data_sheet.bin", "server-sanitized attachment name");
        assert(JSON.stringify(doc).includes("the sheet"), "inline link text kept");
      });
    });

    await test("uploaded bytes match the vault file (binary-safe)", async () => {
      const doc = await pageJson(api, noteId()!);
      const imgSrc = nodes(doc, "image")[0].attrs.src;
      const attUrl = nodes(doc, "attachment")[0].attrs.url;
      assert(eqBuf(await api.downloadFile(imgSrc), pic), "png round trip");
      assert(eqBuf(await api.downloadFile(attUrl), sheet), "binary round trip");
    });

    await test("files referenced by a note are not treated as loose files", async () => {
      await plugin.att.settleChecks();
      const roots = await api.sidebarPages(space.id);
      assert(!roots.some((p) => p.title === "Files"), "no Files page created");
    });

    await test("round trip: remote → local reuses the user's file, no duplicate download", async () => {
      const id = noteId()!;
      await plugin.engine.pullSpace(space.id, "Docs");
      assert(!v.files.has("Docs/_attachments/pic.png"), "no copy in _attachments");
      const md: string = v.files.get("Docs/Note.md");
      assert(md.includes("](Docs/pic.png)"), `image points at Docs/pic.png:\n${md}`);
      assert(md.includes("](Docs/data%20sheet.bin)"), `attachment points at user file:\n${md}`);
      assertEq(await plugin.engine.applyRemoteContent(id), "unchanged", "clean after round trip");
    });

    // ---- rename -----------------------------------------------------------
    suite("attachments: rename");

    await test("renaming the file + link keeps the same server attachment (no re-upload)", async () => {
      const before = await pageJson(api, noteId()!);
      const imgId = fileIdOf(nodes(before, "image")[0].attrs.src);
      await plugin.userRename("Docs/pic.png", "Docs/media/picture.png");
      assert(plugin.att.getRecord("Docs/media/picture.png"), "record re-keyed");
      assert(!plugin.att.getRecord("Docs/pic.png"), "old key gone");
      // Obsidian's link updater rewrites the note
      const md = (v.files.get("Docs/Note.md") as string).replace("](Docs/pic.png)", "](Docs/media/picture.png)");
      await plugin.userModify("Docs/Note.md", md + "\nrenamed\n");
      await eventually(async () => {
        const doc = await pageJson(api, noteId()!);
        assert(JSON.stringify(doc).includes("renamed"), "edit arrived");
        assertEq(fileIdOf(nodes(doc, "image")[0].attrs.src), imgId, "same attachment id");
      });
    });

    await test("renaming the folder holding attachments re-keys records", async () => {
      await plugin.userRename("Docs/media", "Docs/assets");
      assert(plugin.att.getRecord("Docs/assets/picture.png"), "record under new folder");
      assert(!plugin.att.getRecord("Docs/media/picture.png"), "old key gone");
    });

    // ---- modify -------------------------------------------------------------
    suite("attachments: modify / delete");

    await test("changing a file's bytes re-uploads it and repoints the note", async () => {
      // note must reference the current path for the re-push
      const md = (v.files.get("Docs/Note.md") as string).replace(/\]\(Docs\/media\/picture\.png\)/g, "](Docs/assets/picture.png)");
      await plugin.userModify("Docs/Note.md", md);
      const before = fileIdOf(nodes(await pageJson(api, noteId()!), "image")[0].attrs.src);
      const changed = bytes(...Array.from(new Uint8Array(PNG)), 0, 0);
      await plugin.userModifyBinary("Docs/assets/picture.png", changed);
      await eventually(async () => {
        const doc = await pageJson(api, noteId()!);
        const src = nodes(doc, "image")[0].attrs.src;
        assert(fileIdOf(src) !== before, "new attachment id");
        assert(eqBuf(await api.downloadFile(src), changed), "new bytes on server");
      });
    });

    await test("deleting a local attachment never deletes server data or pages", async () => {
      const doc0 = await pageJson(api, noteId()!);
      const attId = nodes(doc0, "attachment")[0].attrs.attachmentId;
      await plugin.userDelete("Docs/data sheet.bin");
      await plugin.userModify("Docs/Note.md", (v.files.get("Docs/Note.md") as string) + "\nafter delete\n");
      await eventually(async () => {
        const doc = await pageJson(api, noteId()!);
        assert(JSON.stringify(doc).includes("after delete"), "edit arrived");
        assertEq(nodes(doc, "attachment").map((n) => n.attrs.attachmentId), [attId], "attachment node still there");
      });
      const info = await api.fileInfo(attId);
      assertEq(info.id, attId, "file still on server");
      const page = await api.getPageMarkdown(noteId()!);
      assert(page.id === noteId(), "page still exists");
    });

    // ---- unreferenced files ----------------------------------------------
    suite("attachments: loose files");

    await test("a file dropped at the space root lands on a 'Files' page", async () => {
      await plugin.userCreateBinary("Docs/loose.txt", text("loose file"));
      await plugin.att.settleChecks();
      await plugin.settle();
      const roots = await api.sidebarPages(space.id);
      const files = roots.find((p) => p.title === "Files");
      assert(files, `Files page created (roots: ${roots.map((p) => p.title).join(", ")})`);
      const doc = await pageJson(api, files!.id);
      const atts = nodes(doc, "attachment");
      assertEq(atts.map((n) => n.attrs.name), ["loose.txt"], "attached");
      assert(eqBuf(await api.downloadFile(atts[0].attrs.url), text("loose file")), "bytes");
      const local = plugin.engine.fileForPageId(files!.id);
      assert(local, "Files page materialized locally");
      assert((v.files.get(local!.path) as string).includes("](Docs/loose.txt)"), "local Files note links the file");
    });

    await test("a file dropped into a folder-page attaches to that page", async () => {
      await plugin.userCreateFolder("Docs/Project");
      const folderPage = plugin.engine.getMapping("Docs/Project")?.pageId;
      assert(folderPage, "folder page created");
      await plugin.userCreateBinary("Docs/Project/spec.pdf", text("%PDF spec"));
      await plugin.att.settleChecks();
      await plugin.settle();
      const doc = await pageJson(api, folderPage!);
      assertEq(nodes(doc, "attachment").map((n) => n.attrs.name), ["spec.pdf"], "attached to folder page");
    });

    // ---- remote adds a file later ----------------------------------------
    suite("attachments: remote changes + resolver");

    await test("a file added remotely is downloaded on the next content pull", async () => {
      const extra = await upload(api, page.id, "extra.png", PNG, "image/png");
      await api.appendPageMarkdown(page.id, `![extra](/api/files/${extra.id}/${extra.fileName})`);
      const r = await plugin.engine.applyRemoteContent(page.id);
      assertEq(r, "applied", "content applied");
      assert(v.files.has("Docs/_attachments/extra.png"), "downloaded");
      assert((v.files.get("Docs/Gallery.md") as string).includes("![extra](Docs/_attachments/extra.png)"), "linked");
    });

    await test("LinkResolver: toLocal/toRemote for known files", async () => {
      const local = plugin.att.toLocal(`/api/files/${img.id}/${img.fileName}`, { attachmentId: img.id });
      assertEq(local, "Docs/_attachments/dot.png", "toLocal known");
      const remote = plugin.att.toRemote("Docs/_attachments/dot.png", { pageId: page.id, spaceId: space.id });
      assert(remote, "toRemote known");
      assertEq(remote!.attrs.attachmentId, img.id, "same id");
      assertEq(plugin.att.toRemote("nope.png", { pageId: page.id }), null, "unknown → null");
    });

    await test("LinkResolver: toLocal on an unseen file returns the planned path and downloads it", async () => {
      const fresh = await upload(api, page.id, "fresh file.pdf", text("%PDF fresh"), "application/pdf");
      const target = plugin.att.toLocal(`/api/files/${fresh.id}/${fresh.fileName}`, { attachmentId: fresh.id }, { pageId: page.id });
      assertEq(target, "Docs/_attachments/fresh_file.pdf", "planned path");
      await plugin.att.flush();
      assert(eqBuf(v.files.get("Docs/_attachments/fresh_file.pdf"), text("%PDF fresh")), "downloaded in background");
    });

    await test("LinkResolver: toRemote on a new local file uploads in the background", async () => {
      await plugin.userCreateBinary("Docs/_attachments/new.png", PNG);
      let fired = "";
      plugin.att.onResolved = (i) => (fired = i.path);
      assertEq(plugin.att.toRemote("new.png", { pageId: page.id, spaceId: space.id }), null, "first call: not yet");
      await plugin.att.flush();
      assertEq(fired, "Docs/_attachments/new.png", "onResolved fired");
      const r = plugin.att.toRemote("new.png", { pageId: page.id, spaceId: space.id });
      assert(r && r.src.startsWith("/api/files/"), "second call resolves");
      plugin.att.onResolved = null;
    });
  } finally {
    plugin.engine.setAttachments(null); // uninstall the converter resolver
    await deleteTestSpace(api as any, space.id);
  }
}

if (process.argv[1] && /e2e-attachments/.test(process.argv[1])) {
  run().then(() => process.exit(summary())).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
