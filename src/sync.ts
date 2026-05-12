import { App, TFile, normalizePath, Notice } from "obsidian";
import { DocmostApi } from "./api";
import { Mapping, PageMapping, Page, SpaceMapping } from "./types";

const MAPPING_PATH = ".obsidian/plugins/docmost-sync/mapping.json";
const LOG = "[docmost-sync]";

export class SyncEngine {
  private mapping: Mapping = {};

  constructor(
    private app: App,
    private api: DocmostApi,
  ) {}

  async load(): Promise<void> {
    try {
      const raw = await this.app.vault.adapter.read(MAPPING_PATH);
      this.mapping = JSON.parse(raw);
    } catch {
      this.mapping = {};
    }
  }

  async save(): Promise<void> {
    const dir = MAPPING_PATH.split("/").slice(0, -1).join("/");
    if (!(await this.app.vault.adapter.exists(dir))) {
      await this.app.vault.adapter.mkdir(dir);
    }
    await this.app.vault.adapter.write(
      MAPPING_PATH,
      JSON.stringify(this.mapping, null, 2),
    );
  }

  getMapping(path: string): PageMapping | undefined {
    return this.mapping[path];
  }

  setMapping(path: string, m: PageMapping): void {
    this.mapping[path] = m;
  }

  removeMapping(path: string): void {
    delete this.mapping[path];
  }

  findByPageId(pageId: string): { path: string; m: PageMapping } | undefined {
    for (const [path, m] of Object.entries(this.mapping)) {
      if (m.pageId === pageId) return { path, m };
    }
    return undefined;
  }

  async pullSpace(spaceId: string, folder: string): Promise<number> {
    console.log(LOG, "pullSpace start spaceId=", spaceId, "folder=", folder);
    const base = normalizePath(folder);
    await this.ensureDir(base);
    console.log(LOG, "ensured base dir:", base);

    const root = await this.api.sidebarPages(spaceId);
    console.log(LOG, "root pages:", root.length, root.map((p) => ({ id: p.id, title: p.title })));
    if (!root.length) new Notice("Docmost: space returned 0 root pages — check space ID");

    let count = 0;
    const walk = async (pages: Page[], parentDir: string, depth: number) => {
      for (const p of pages) {
        if (!p?.id) {
          console.warn(LOG, "skipping page with no id:", p);
          continue;
        }
        console.log(LOG, "  ".repeat(depth), "→ fetching", p.id, p.title);
        let full: Page & { content: string };
        try {
          full = await this.api.getPageMarkdown(p.id);
        } catch (e) {
          console.error(LOG, "failed to fetch", p.id, e);
          continue;
        }
        const safeTitle = sanitize(full.title || p.title || "Untitled");
        const path = normalizePath(`${parentDir}/${safeTitle}.md`);
        console.log(LOG, "  ".repeat(depth), "  writing", path, "len=", full.content.length);
        await this.writeMarkdown(path, full.content);
        this.setMapping(path, {
          pageId: p.id,
          spaceId,
          remoteUpdatedAt: full.updatedAt,
          lastSyncedHash: hash(full.content),
        });
        count++;

        const children = await this.api.sidebarPages(spaceId, p.id);
        if (children.length) {
          const dir = normalizePath(`${parentDir}/${safeTitle}`);
          await this.ensureDir(dir);
          await walk(children, dir, depth + 1);
        }
      }
    };
    await walk(root, base, 0);
    await this.save();
    console.log(LOG, "pullSpace done. wrote", count, "pages");
    return count;
  }

  async pushFile(file: TFile, spaceId: string): Promise<void> {
    const content = await this.app.vault.read(file);
    const existing = this.getMapping(file.path);
    const title = file.basename;
    if (existing) {
      await this.api.updatePageMarkdown(existing.pageId, content, title);
      existing.lastSyncedHash = hash(content);
    } else {
      const p = await this.api.createPage({
        spaceId,
        title,
        content,
      });
      this.setMapping(file.path, {
        pageId: p.id,
        spaceId,
        lastSyncedHash: hash(content),
      });
    }
    await this.save();
  }

  async pullFile(file: TFile): Promise<boolean> {
    const m = this.getMapping(file.path);
    if (!m) return false;
    const full = await this.api.getPageMarkdown(m.pageId);
    await this.app.vault.modify(file, full.content || "");
    m.lastSyncedHash = hash(full.content || "");
    m.remoteUpdatedAt = full.updatedAt;
    await this.save();
    return true;
  }

  async syncAll(spaces: SpaceMapping[]): Promise<{ pushed: number; pulled: number }> {
    let pushed = 0;
    let pulled = 0;
    const enabledIds = new Set(spaces.filter((s) => s.enabled).map((s) => s.spaceId));

    for (const [path, m] of Object.entries({ ...this.mapping })) {
      if (!enabledIds.has(m.spaceId)) continue;
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) continue;
      const local = await this.app.vault.read(file);
      const localHash = hash(local);
      const remote = await this.api.getPageMarkdown(m.pageId);
      const remoteHash = hash(remote.content || "");
      if (localHash !== m.lastSyncedHash && remoteHash !== m.lastSyncedHash) {
        new Notice(`Conflict (local wins): ${path}`);
        await this.api.updatePageMarkdown(m.pageId, local, file.basename);
        m.lastSyncedHash = localHash;
        pushed++;
      } else if (localHash !== m.lastSyncedHash) {
        await this.api.updatePageMarkdown(m.pageId, local, file.basename);
        m.lastSyncedHash = localHash;
        pushed++;
      } else if (remoteHash !== m.lastSyncedHash) {
        await this.app.vault.modify(file, remote.content || "");
        m.lastSyncedHash = remoteHash;
        pulled++;
      }
      m.remoteUpdatedAt = remote.updatedAt;
    }

    for (const s of spaces) {
      if (!s.enabled) continue;
      const folder = normalizePath(s.folder);
      const files = this.app.vault
        .getMarkdownFiles()
        .filter((f) => f.path === folder || f.path.startsWith(folder + "/"));
      for (const f of files) {
        if (this.getMapping(f.path)) continue;
        const content = await this.app.vault.read(f);
        const p = await this.api.createPage({
          spaceId: s.spaceId,
          title: f.basename,
          content,
        });
        this.setMapping(f.path, {
          pageId: p.id,
          spaceId: s.spaceId,
          lastSyncedHash: hash(content),
        });
        pushed++;
      }
    }
    await this.save();
    return { pushed, pulled };
  }

  spaceForFile(path: string, spaces: SpaceMapping[]): SpaceMapping | undefined {
    const existing = this.getMapping(path);
    if (existing) {
      const s = spaces.find((x) => x.spaceId === existing.spaceId);
      if (s) return s;
    }
    let best: SpaceMapping | undefined;
    for (const s of spaces) {
      if (!s.enabled) continue;
      const folder = normalizePath(s.folder);
      if (path === folder || path.startsWith(folder + "/")) {
        if (!best || s.folder.length > best.folder.length) best = s;
      }
    }
    return best;
  }

  private async ensureDir(path: string): Promise<void> {
    if (!(await this.app.vault.adapter.exists(path))) {
      await this.app.vault.adapter.mkdir(path);
    }
  }

  private async writeMarkdown(path: string, content: string): Promise<void> {
    const dir = path.split("/").slice(0, -1).join("/");
    if (dir) await this.ensureDir(dir);
    const file = this.app.vault.getAbstractFileByPath(path);
    try {
      if (file instanceof TFile) {
        await this.app.vault.modify(file, content);
      } else {
        await this.app.vault.create(path, content);
      }
    } catch (e) {
      console.error(LOG, "writeMarkdown failed for", path, e);
      await this.app.vault.adapter.write(path, content);
    }
  }
}

function sanitize(s: string): string {
  return s.replace(/[\\/:*?"<>|]/g, "-").trim() || "Untitled";
}

export function hash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h << 5) - h + s.charCodeAt(i);
    h |= 0;
  }
  return h.toString(36);
}
