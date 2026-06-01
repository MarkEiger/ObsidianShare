import { App, TFile, normalizePath, Notice } from "obsidian";
import { generateKeyBetween } from "fractional-indexing";
import { DocmostApi } from "./api";
import { DocmostSocket, TreeNodeData } from "./socket";
import { Mapping, PageMapping, Page, SpaceMapping } from "./types";

const MAPPING_PATH = ".obsidian/plugins/docmost-sync/mapping.json";
const LOG = "[docmost-sync]";

export class SyncEngine {
  private mapping: Mapping = {};

  constructor(
    private app: App,
    private api: DocmostApi,
    private socket: DocmostSocket | null = null,
  ) {}

  setSocket(socket: DocmostSocket | null): void {
    this.socket = socket;
  }

  private treeNodeFromPage(p: Page): TreeNodeData {
    return {
      id: p.id,
      slugId: p.slugId,
      name: p.title,
      title: p.title,
      icon: p.icon ?? null,
      position: (p as any).position,
      spaceId: p.spaceId,
      parentPageId: p.parentPageId ?? null,
      hasChildren: false,
      children: [],
      creatorId: (p as any).creatorId,
    };
  }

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

  renameMapping(oldPath: string, newPath: string): boolean {
    if (!this.mapping[oldPath]) return false;
    this.mapping[newPath] = this.mapping[oldPath];
    delete this.mapping[oldPath];
    return true;
  }

  removeSubtreeMappings(rootPath: string): PageMapping[] {
    const removed: PageMapping[] = [];
    for (const key of Object.keys(this.mapping)) {
      if (key === rootPath || key.startsWith(rootPath + "/")) {
        removed.push(this.mapping[key]);
        delete this.mapping[key];
      }
    }
    return removed;
  }

  async computeEndPosition(spaceId: string, parentPageId: string | null): Promise<string> {
    try {
      const siblings = await this.api.sidebarPages(spaceId, parentPageId ?? undefined);
      let last: string | null = null;
      for (const s of siblings) {
        const pos = (s as any).position as string | undefined;
        if (typeof pos === "string" && (last == null || pos > last)) last = pos;
      }
      let key = generateKeyBetween(last, null);
      if (key.length < 5) key = key + "0".repeat(5 - key.length);
      if (key.length > 12) key = key.slice(0, 12);
      return key;
    } catch (e) {
      return "Zzzzz";
    }
  }

  pageNodeFor(spaceId: string, pageId: string, title: string, parentPageId: string | null): TreeNodeData {
    return this.treeNodeFromPage({
      id: pageId,
      title,
      parentPageId,
      spaceId,
    } as any);
  }

  findByPageId(pageId: string): { path: string; m: PageMapping } | undefined {
    for (const [path, m] of Object.entries(this.mapping)) {
      if (m.pageId === pageId) return { path, m };
    }
    return undefined;
  }

  async ensureFolderPage(
    folderPath: string,
    folderName: string,
    spaceId: string,
    parentPageId: string | null,
  ): Promise<string> {
    const existing = this.getMapping(folderPath);
    if (existing) return existing.pageId;
    const p = await this.api.createPage({
      spaceId,
      title: folderName,
      parentPageId: parentPageId ?? undefined,
      content: "",
    });
    this.setMapping(folderPath, {
      pageId: p.id,
      spaceId,
      lastSyncedHash: hash(""),
    });
    this.socket?.emitAddTreeNode(spaceId, parentPageId, this.treeNodeFromPage(p));
    return p.id;
  }

  async ensureAncestorPages(
    childPath: string,
    spaceFolder: string,
    spaceId: string,
  ): Promise<string | null> {
    const base = normalizePath(spaceFolder).replace(/\/+$/, "");
    if (!base) return null;
    const childLc = childPath.toLowerCase();
    const baseLc = base.toLowerCase();
    let rel: string;
    if (childLc === baseLc) return null;
    if (childLc.startsWith(baseLc + "/")) {
      rel = childPath.slice(base.length + 1);
    } else {
      return null;
    }
    const parts = rel.split("/").slice(0, -1);
    let parentId: string | null = null;
    let cur = base;
    for (const part of parts) {
      cur = cur + "/" + part;
      parentId = await this.ensureFolderPage(cur, part, spaceId, parentId);
    }
    return parentId;
  }

  renameFolder(oldPath: string, newPath: string): { folderRekeyed: boolean; descendants: number } {
    let folderRekeyed = false;
    if (this.mapping[oldPath]) {
      this.mapping[newPath] = this.mapping[oldPath];
      delete this.mapping[oldPath];
      folderRekeyed = true;
    }
    let descendants = 0;
    for (const key of Object.keys(this.mapping)) {
      if (key.startsWith(oldPath + "/")) {
        this.mapping[newPath + key.slice(oldPath.length)] = this.mapping[key];
        delete this.mapping[key];
        descendants++;
      }
    }
    return { folderRekeyed, descendants };
  }

  async pullSpace(spaceId: string, folder: string): Promise<number> {
    const base = normalizePath(folder);
    await this.ensureDir(base);

    const root = await this.api.sidebarPages(spaceId);
    if (!root.length) new Notice("Docmost: space returned 0 root pages — check space ID");

    let count = 0;
    const walk = async (pages: Page[], parentDir: string, depth: number) => {
      for (const p of pages) {
        if (!p?.id) {
          continue;
        }
        let full: Page & { content: string };
        try {
          full = await this.api.getPageMarkdown(p.id);
        } catch (e) {
          continue;
        }
        const safeTitle = sanitize(full.title || p.title || "Untitled");
        const path = normalizePath(`${parentDir}/${safeTitle}.md`);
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
          this.setMapping(dir, {
            pageId: p.id,
            spaceId,
            remoteUpdatedAt: full.updatedAt,
            lastSyncedHash: hash(full.content),
          });
          await walk(children, dir, depth + 1);
        }
      }
    };
    await walk(root, base, 0);
    await this.save();
    return count;
  }

  async pushFile(file: TFile, spaceId: string, spaceFolder: string): Promise<void> {
    const content = await this.app.vault.read(file);
    const existing = this.getMapping(file.path);
    const title = file.basename;
    if (existing) {
      const updated = await this.api.updatePageMarkdown(existing.pageId, content, title);
      existing.lastSyncedHash = hash(content);
      this.socket?.emitUpdateOne(spaceId, existing.pageId, {
        title,
        slugId: (updated as any)?.slugId,
        parentPageId: updated?.parentPageId ?? null,
        icon: updated?.icon ?? null,
      });
    } else {
      const parentPageId = await this.ensureAncestorPages(file.path, spaceFolder, spaceId);
      const p = await this.api.createPage({
        spaceId,
        title,
        parentPageId: parentPageId ?? undefined,
        content,
      });
      this.setMapping(file.path, {
        pageId: p.id,
        spaceId,
        lastSyncedHash: hash(content),
      });
      this.socket?.emitAddTreeNode(spaceId, parentPageId, this.treeNodeFromPage(p));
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
        const updated = await this.api.updatePageMarkdown(m.pageId, local, file.basename);
        m.lastSyncedHash = localHash;
        this.socket?.emitUpdateOne(m.spaceId, m.pageId, {
          title: file.basename,
          slugId: (updated as any)?.slugId,
          parentPageId: updated?.parentPageId ?? null,
          icon: updated?.icon ?? null,
        });
        pushed++;
      } else if (localHash !== m.lastSyncedHash) {
        const updated = await this.api.updatePageMarkdown(m.pageId, local, file.basename);
        m.lastSyncedHash = localHash;
        this.socket?.emitUpdateOne(m.spaceId, m.pageId, {
          title: file.basename,
          slugId: (updated as any)?.slugId,
          parentPageId: updated?.parentPageId ?? null,
          icon: updated?.icon ?? null,
        });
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
        const parentPageId = await this.ensureAncestorPages(f.path, s.folder, s.spaceId);
        const p = await this.api.createPage({
          spaceId: s.spaceId,
          title: f.basename,
          parentPageId: parentPageId ?? undefined,
          content,
        });
        this.setMapping(f.path, {
          pageId: p.id,
          spaceId: s.spaceId,
          lastSyncedHash: hash(content),
        });
        this.socket?.emitAddTreeNode(s.spaceId, parentPageId, this.treeNodeFromPage(p));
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
      if (s) {
        return s;
      }
    }
    const pathLc = path.toLowerCase();
    let best: SpaceMapping | undefined;
    const considered: Array<{ name: string; folder: string; norm: string; enabled: boolean; match: boolean }> = [];
    for (const s of spaces) {
      const norm = normalizePath((s.folder ?? "").trim()).replace(/\/+$/, "");
      const match =
        s.enabled &&
        norm.length > 0 &&
        (pathLc === norm.toLowerCase() || pathLc.startsWith(norm.toLowerCase() + "/"));
      considered.push({ name: s.spaceName, folder: s.folder, norm, enabled: s.enabled, match });
      if (match) {
        if (!best || norm.length > normalizePath(best.folder).length) best = s;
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
