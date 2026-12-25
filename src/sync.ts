import { App, TAbstractFile, TFile, TFolder, normalizePath, Notice } from "obsidian";
import { generateKeyBetween } from "fractional-indexing";
import { DocmostApi } from "./api";
import { DocmostSocket, TreeNodeData } from "./socket";
import type { AttachmentManager, ResolveCtx } from "./attachments";
import { DocmostSettings, Mapping, PageMapping, Page, SpaceMapping } from "./types";
import { ReadOnlyPageError, ReconcileOutcome } from "./merge";
import { setLinkResolver } from "./markdown";
import { bodyOf, fileWithAlias } from "./frontmatter";
import { dbg } from "./debug";

// A page title is "clean" for a bare [[Title]] wikilink only if it has no
// characters that break wikilink/alias parsing. Dirty titles fall back to
// the [[uuid|Title]] form, which still resolves and round-trips.
function titleIsClean(title: string): boolean {
  return title.trim().length > 0 && !/[[\]|#\n\r]/.test(title);
}

function normTitle(title: string): string {
  return title.trim().toLowerCase();
}

const MAPPING_PATH = ".obsidian/plugins/docmost-sync/mapping.json";
// Last-synced markdown per pageId: the common ancestor for 3-way merges.
const BASES_PATH = ".obsidian/plugins/docmost-sync/bases.json";
// Local tree operations the server could not take yet (offline): replayed
// before every pull/poll so they are not silently reverted.
const PENDING_PATH = ".obsidian/plugins/docmost-sync/pending.json";
export interface PendingOp {
  op: "delete" | "move" | "title";
  pageId: string;
  spaceId: string;
  title?: string;
}

// Unsynced local edits the server can no longer take (page trashed /
// read-only, or both sides changed with no known ancestor) are kept here,
// outside every space folder, like Docmost's "refused-copy" recovery.
export const RECOVERY_DIR = "Docmost recovery";

// Merges `local` into the page's live document (merge.ts mergeViaCollab).
export type ContentMerger = (
  pageId: string,
  base: string | undefined,
  local: string,
  localDirty: boolean,
) => Promise<ReconcileOutcome>;

export type ReconcileResult = "unchanged" | "pulled" | "pushed" | "merged" | "recovered" | "unmapped" | "no-merger";
const LOG = "[docmost-sync]";

export class SyncEngine {
  private mapping: Mapping = {};
  private bases: Record<string, string> = {};
  private merger: ContentMerger | null = null;
  private suppressEcho: ((path: string) => void) | null = null;
  private contentGuard: ((pageId: string) => boolean) | null = null;
  attachments: AttachmentManager | null = null;

  constructor(
    private app: App,
    private api: DocmostApi,
    private settings: DocmostSettings,
    private socket: DocmostSocket | null = null,
  ) {}

  setSocket(socket: DocmostSocket | null): void {
    this.socket = socket;
  }

  // main.ts wires this to its _suppressRemoteEcho set, so files the sweep
  // deletes don't get re-pushed as user-initiated deletes by the vault
  // "delete" handler (which would call api.deletePage on the server).
  // Paths the plugin itself created; their "create" event is ignored.
  private markSeen: ((path: string) => void) | null = null;
  setMarkSeen(fn: (path: string) => void): void {
    this.markSeen = fn;
  }

  setSuppressEcho(fn: (path: string) => void): void {
    this.suppressEcho = fn;
  }

  // main.ts plugs in "is this page owned by the live collab session" so
  // pollSpaces never REST-overwrites a document the CRDT stream owns.
  setContentGuard(fn: (pageId: string) => boolean): void {
    this.contentGuard = fn;
  }

  // main.ts / tests plug in the Hocuspocus-backed merge. Without one, the
  // engine falls back to the legacy REST paths.
  setMerger(fn: ContentMerger | null): void {
    this.merger = fn;
  }

  hasMerger(): boolean {
    return !!this.merger;
  }

  getBase(pageId: string): string | undefined {
    return this.bases[pageId];
  }

  // The stored ancestor, only if it is the content we last synced.
  trustedBase(m: PageMapping): string | undefined {
    const b = this.bases[m.pageId];
    if (b === undefined) return undefined;
    return m.lastSyncedHash === undefined || hash(b) === m.lastSyncedHash ? b : undefined;
  }

  setBase(pageId: string, content: string): void {
    this.bases[pageId] = content;
  }

  // File and server agree on `content` now.
  markSynced(m: PageMapping, content: string): void {
    m.lastSyncedHash = hash(content);
    this.bases[m.pageId] = content;
  }

  // ---- title <-> page index (for [[Title]] page links) ---------------------
  //
  // The mapping is small, so these scan it directly and are always current.
  // A .md mapping entry is preferred over its sibling folder entry.

  pageTitle(pageId: string): string | undefined {
    return this.findByPageId(pageId)?.m.title;
  }

  // The page that "owns" a bare [[Title]] alias: deterministic by pageId so
  // two pages with the same title never both claim it. The non-owner keeps
  // working through the [[uuid|Title]] form instead.
  titleOwner(title: string): PageMapping | undefined {
    const key = normTitle(title);
    if (!key) return undefined;
    let best: PageMapping | undefined;
    for (const m of Object.values(this.mapping)) {
      if (!m.title || normTitle(m.title) !== key) continue;
      if (!best || m.pageId < best.pageId) best = m;
    }
    return best;
  }

  ownsTitle(pageId: string, title: string | undefined): boolean {
    if (!title || !titleIsClean(title)) return false;
    return this.titleOwner(title)?.pageId === pageId;
  }

  // Resolve a wikilink target (a Title, a uuid pageId, or "<uuid>.md"/path)
  // to the page it points at.
  titleToPage(target: string): PageMapping | undefined {
    const t = target.trim();
    const bare = t.replace(/\.md$/i, "");
    // exact path match first
    const byPath = this.mapping[t] ?? this.mapping[bare];
    if (byPath) return byPath;
    // a uuid (optionally with .md)
    const uuidHit = Object.values(this.mapping).find((m) => m.pageId === bare);
    if (uuidHit) return uuidHit;
    // otherwise a title
    return this.titleOwner(t);
  }

  // ---- canonical body <-> file helpers -------------------------------------

  // The body a page file contributes to sync (frontmatter stripped).
  async readBody(file: TFile): Promise<string> {
    return bodyOf(await this.app.vault.read(file));
  }

  // Write `body` to a page file, refreshing its alias frontmatter from the
  // page title and preserving any non-alias frontmatter already there.
  async writeBody(file: TFile, body: string, m: PageMapping): Promise<void> {
    const prior = (await this.openEditorText(file)) ?? (await this.app.vault.read(file).catch(() => ""));
    const content = this.settings.idAsFilename ? fileWithAlias(body, m.title, prior) : body;
    await this.writeFileText(file, content);
  }

  // The live text of a note that is open in an editor (unsaved keystrokes
  // included), or null when it isn't open.
  private openEditor(file: TFile): any | null {
    const leaves: any[] = (this.app.workspace as any)?.getLeavesOfType?.("markdown") ?? [];
    for (const l of leaves) {
      const v = l?.view;
      if (v?.file === file && v.editor) return v.editor;
    }
    return null;
  }

  private async openEditorText(file: TFile): Promise<string | null> {
    return this.openEditor(file)?.getValue() ?? null;
  }

  // Write a note. An open note is changed through its editor (a minimal
  // splice), so a concurrent keystroke is never overwritten by a disk write
  // and the caret stays put; otherwise a plain vault write.
  async writeFileText(file: TFile, content: string): Promise<void> {
    const ed = this.openEditor(file);
    if (ed) {
      const cur: string = ed.getValue();
      if (cur === content) return;
      let i = 0;
      const min = Math.min(cur.length, content.length);
      while (i < min && cur.charCodeAt(i) === content.charCodeAt(i)) i++;
      let j = 0;
      while (j < cur.length - i && j < content.length - i && cur.charCodeAt(cur.length - 1 - j) === content.charCodeAt(content.length - 1 - j)) j++;
      this.suppressEcho?.(file.path);
      ed.replaceRange(content.slice(i, content.length - j), ed.offsetToPos(i), ed.offsetToPos(cur.length - j));
      return;
    }
    this.suppressEcho?.(file.path);
    await this.app.vault.modify(file, content);
  }

  // File text for a newly created page file (no prior frontmatter).
  fileContentFor(body: string, m: Pick<PageMapping, "title">): string {
    return this.settings.idAsFilename ? fileWithAlias(body, m.title) : body;
  }

  // Rewrite only the alias frontmatter if the title changed; never touches
  // the body (so it can't churn a hash or a merge).
  async refreshAlias(file: TFile, m: PageMapping): Promise<void> {
    if (!this.settings.idAsFilename) return;
    const prior = (await this.openEditorText(file)) ?? (await this.app.vault.read(file).catch(() => null));
    if (prior == null) return;
    const want = fileWithAlias(bodyOf(prior), m.title, prior);
    if (want !== prior) await this.writeFileText(file, want);
  }

  // Bring one mapped file and its page together the way Docmost would:
  // merge (never overwrite) content through the live Yjs document.
  async reconcileFile(file: TFile): Promise<ReconcileResult> {
    const m = this.getMapping(file.path);
    if (!m) return "unmapped";
    if (!this.merger) return "no-merger";
    const local = await this.readBody(file);
    const localDirty = hash(local) !== m.lastSyncedHash;
    // Files the note references must be on the server before the merge
    // writes embed nodes for them (the converter resolves synchronously).
    if (localDirty && this.attachments) {
      await this.attachments.prepareUploads(local, { pageId: m.pageId, spaceId: m.spaceId, sourcePath: file.path });
    }
    let out: ReconcileOutcome;
    // A base that is not the last-synced content cannot tell local edits
    // from stale text — merging against it would replay "deletions" onto
    // the live document. Treat it as unknown (no-base: server wins, local
    // work goes to a recovery copy).
    const base = this.trustedBase(m);
    try {
      out = await this.merger(m.pageId, base, local, localDirty);
    } catch (e) {
      if (!(e instanceof ReadOnlyPageError)) throw e;
      // Server refuses our write. Keep the local work aside, then follow
      // the server like any read-only Docmost client.
      if (localDirty) await this.saveRecoveryCopy(file.path, local, m.title, "read-only on server");
      const remote = await this.api.getPageMarkdown(m.pageId);
      const content = await this.toLocalMd(remote.content || "", { pageId: m.pageId, spaceId: m.spaceId });
      if (content !== local) {
        await this.writeBody(file, content, m);
      }
      this.markSynced(m, content);
      m.remoteUpdatedAt = remote.updatedAt ?? m.remoteUpdatedAt;
      await this.save();
      return localDirty ? "recovered" : "pulled";
    }
    let result: ReconcileResult;
    switch (out.kind) {
      case "unchanged":
        result = "unchanged";
        break;
      case "remote":
        result = "pulled";
        break;
      case "pushed":
        result = "pushed";
        break;
      case "merged":
        result = "merged";
        break;
      case "no-base":
        await this.saveRecoveryCopy(file.path, local, m.title, "conflict without common ancestor");
        result = "recovered";
        break;
    }
    if (out.markdown !== local) {
      await this.writeBody(file, out.markdown, m);
    } else {
      // body unchanged, but the alias frontmatter may need refreshing
      await this.refreshAlias(file, m);
    }
    this.markSynced(m, out.markdown);
    // remoteUpdatedAt stays a SERVER timestamp (set by pull/poll); a local
    // clock value would make polls skip Docmost edits under clock skew.
    await this.save();
    return result;
  }

  async saveRecoveryCopy(path: string, content: string, title: string | undefined, why: string): Promise<string> {
    const stem = (title && title.trim()) || path.split("/").pop()!.replace(/\.md$/, "");
    const safe = stem.replace(/[\\/:*?"<>|#^[\]]/g, "-").slice(0, 80) || "Untitled";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    if (!this.app.vault.getAbstractFileByPath(RECOVERY_DIR)) {
      try {
        await this.app.vault.createFolder(RECOVERY_DIR);
      } catch {}
    }
    let target = normalizePath(`${RECOVERY_DIR}/${safe} ${stamp}.md`);
    for (let n = 2; this.app.vault.getAbstractFileByPath(target); n++) {
      target = normalizePath(`${RECOVERY_DIR}/${safe} ${stamp} ${n}.md`);
    }
    this.suppressEcho?.(target);
    await this.app.vault.create(target, content);
    new Notice(`Docmost: kept your unsynced edits of "${stem}" in ${target} (${why})`);
    return target;
  }

  setAttachments(a: AttachmentManager | null): void {
    this.attachments = a;
    a?.setEngine(this);
    // One canonical (vault) markdown form everywhere: the converter maps
    // /api/files/... <-> vault paths through this manager.
    if (a) a.install();
    else setLinkResolver(null);
  }

  // Page content arrives already in VAULT form: api.ts converts the native
  // document with markdown.ts, whose link resolver (AttachmentManager) maps
  // /api/files/... to vault paths and queues downloads. Here we only wait
  // for those downloads. Hashes and merge bases are always of this form.
  async toLocalMd(md: string, _ctx: ResolveCtx): Promise<string> {
    if (this.attachments) await this.attachments.flushDownloads();
    return md;
  }

  // Before vault markdown is sent (REST fallback path), upload the local
  // files it references so the converter can resolve them to native
  // nodes synchronously. The markdown itself is unchanged; `pending` means
  // some file needs a pageId (page not created yet) — re-push after create.
  async toRemoteMd(md: string, ctx: ResolveCtx): Promise<{ md: string; pending: boolean }> {
    if (!this.attachments) return { md, pending: false };
    const pending = await this.attachments.prepareUploads(md, ctx);
    return { md, pending };
  }

  isAttachmentPath(path: string): boolean {
    return !!this.attachments?.isAttachmentPath(path);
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
    try {
      this.bases = JSON.parse(await this.app.vault.adapter.read(BASES_PATH));
    } catch {
      this.bases = {};
    }
    try {
      this.pending = JSON.parse(await this.app.vault.adapter.read(PENDING_PATH));
      if (!Array.isArray(this.pending)) this.pending = [];
    } catch {
      this.pending = [];
    }
  }

  // ---- offline queue -------------------------------------------------------

  private pending: PendingOp[] = [];

  async addPending(op: PendingOp): Promise<void> {
    // a delete supersedes everything queued for the page
    this.pending = this.pending.filter((p) => p.pageId !== op.pageId || (op.op !== "delete" && p.op !== op.op));
    this.pending.push(op);
    await this.save();
    new Notice("Docmost: server unreachable — the change will be sent when it is back.");
  }

  hasPending(pageId: string, op: PendingOp["op"]): boolean {
    return this.pending.some((p) => p.pageId === pageId && p.op === op);
  }

  pendingDeletes(): Set<string> {
    return new Set(this.pending.filter((p) => p.op === "delete").map((p) => p.pageId));
  }

  // Send queued operations; keep the ones that still fail for network reasons.
  async replayPending(): Promise<void> {
    if (!this.pending.length) return;
    const keep: PendingOp[] = [];
    for (const op of this.pending) {
      try {
        if (op.op === "delete") {
          await this.api.deletePage(op.pageId);
          this.socket?.emitDeleteTreeNode(op.spaceId, { id: op.pageId, spaceId: op.spaceId, name: op.title ?? "" });
          await this.applyRemoteDelete(op.pageId).catch(() => {});
        } else if (op.op === "title") {
          const m = this.findByPageId(op.pageId)?.m;
          const title = m?.title ?? op.title ?? "";
          const updated = await this.api.updatePageTitle(op.pageId, title);
          this.socket?.emitUpdateOne(op.spaceId, op.pageId, {
            title,
            slugId: (updated as any)?.slugId,
            parentPageId: updated?.parentPageId ?? null,
            icon: updated?.icon ?? null,
          });
        } else if (op.op === "move") {
          const e = this.fileForPageId(op.pageId) ?? this.dirForPageId(op.pageId);
          const space = e ? this.spaceForPath(e.path, this.settings.spaces) : undefined;
          if (e && space) {
            const parentId = await this.ensureAncestorPages(e.path, space.folder, space.spaceId);
            const position = await this.computeEndPosition(space.spaceId, parentId);
            await this.api.movePage(op.pageId, position, parentId);
            this.socket?.emitMoveTreeNode(space.spaceId, op.pageId, parentId ?? "", null, 0, position, {
              title: e.m.title ?? "",
              parentPageId: parentId,
            });
          }
        }
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        const status = Number((msg.match(/-> (\d{3})\b/) ?? [])[1]);
        // definite client errors (gone, forbidden…) are dropped; network
        // errors, timeouts and 5xx are retried later
        if (!(status >= 400 && status < 500 && status !== 408 && status !== 429)) keep.push(op);
      }
    }
    this.pending = keep;
    await this.save();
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
    // drop ancestors of pages no longer mapped
    const live = new Set(Object.values(this.mapping).map((m) => m.pageId));
    for (const id of Object.keys(this.bases)) if (!live.has(id)) delete this.bases[id];
    await this.app.vault.adapter.write(BASES_PATH, JSON.stringify(this.bases));
    await this.app.vault.adapter.write(PENDING_PATH, JSON.stringify(this.pending));
  }

  getMapping(path: string): PageMapping | undefined {
    return this.mapping[path];
  }

  setMapping(path: string, m: PageMapping): void {
    this.mapping[path] = m;
  }

  removeMapping(path: string): void {
    const m = this.mapping[path];
    if (m) this.recentTitles.set(m.pageId, { title: m.title ?? "", at: Date.now() });
    delete this.mapping[path];
  }

  // Titles of pages whose mapping just went away: the file list may still
  // show the {pageId} row for a moment while it is being deleted/moved.
  private recentTitles = new Map<string, { title: string; at: number }>();
  titleForPageId(pageId: string): string | undefined {
    const hit = this.findByPageId(pageId);
    if (hit) return hit.m.title ?? "";
    const r = this.recentTitles.get(pageId);
    if (r && Date.now() - r.at < 30_000) return r.title;
    if (r) this.recentTitles.delete(pageId);
    return undefined;
  }

  renameMapping(oldPath: string, newPath: string): boolean {
    if (!this.mapping[oldPath]) return false;
    if (oldPath === newPath) return true; // set-then-delete would drop the entry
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

  // A page with children maps to TWO local paths: "…/Title.md" and the
  // sibling folder "…/Title". Every remote-event handler has to deal with
  // both, so the order-dependent single-result lookup is not enough.
  // After a cross-space move Docmost moves the whole subtree: every local
  // entry of the page and of its descendants now belongs to `spaceId`.
  setSubtreeSpace(pageId: string, spaceId: string): void {
    const roots = this.findAllByPageId(pageId);
    for (const r of roots) {
      r.m.spaceId = spaceId;
      if (!r.path.endsWith(".md")) {
        for (const [k, v] of Object.entries(this.mapping)) if (k.startsWith(r.path + "/")) v.spaceId = spaceId;
      }
    }
  }

  findAllByPageId(pageId: string): Array<{ path: string; m: PageMapping }> {
    const out: Array<{ path: string; m: PageMapping }> = [];
    for (const [path, m] of Object.entries(this.mapping)) {
      if (m.pageId === pageId) out.push({ path, m });
    }
    return out;
  }

  fileForPageId(pageId: string): { path: string; m: PageMapping } | undefined {
    return this.findAllByPageId(pageId).find((e) => e.path.endsWith(".md"));
  }

  dirForPageId(pageId: string): { path: string; m: PageMapping } | undefined {
    return this.findAllByPageId(pageId).find((e) => !e.path.endsWith(".md"));
  }

  findByPageId(pageId: string): { path: string; m: PageMapping } | undefined {
    return this.fileForPageId(pageId) ?? this.dirForPageId(pageId);
  }

  // ---- remote → local application -----------------------------------------
  //
  // These are driven by incoming socket.io events and by pollSpaces(). All
  // disk writes go through suppressEcho so main.ts's vault handlers don't
  // bounce them back to the server.

  private spaceFolderFor(spaceId: string): string | null {
    const s = this.settings.spaces.find((x) => x.spaceId === spaceId && x.enabled);
    if (!s) return null;
    const f = normalizePath((s.folder ?? "").trim()).replace(/\/+$/, "");
    return f || null;
  }

  // Resolve (creating if needed) the local FOLDER that children of `pageId`
  // live in. If the page only exists as a file, a sibling folder is created;
  // if the page isn't known locally at all, it is fetched and materialized
  // under its own parent, recursively.
  async ensureLocalDirForPage(pageId: string, spaceId: string, depth = 0): Promise<string | null> {
    if (depth > 10) return null;
    const dirE = this.dirForPageId(pageId);
    if (dirE) {
      await this.ensureDir(dirE.path);
      return dirE.path;
    }
    const fileE = this.fileForPageId(pageId);
    if (fileE) {
      const dirPath = fileE.path.replace(/\.md$/, "");
      this.suppressEcho?.(dirPath);
      await this.ensureDir(dirPath);
      this.setMapping(dirPath, { ...fileE.m });
      return dirPath;
    }
    // Unknown page — materialize it (and its ancestors) locally.
    const spaceFolder = this.spaceFolderFor(spaceId);
    if (!spaceFolder) return null;
    let page: Page & { content: string };
    try {
      page = await this.api.getPageMarkdown(pageId);
    } catch {
      return null;
    }
    let parentDir = spaceFolder;
    if (page.parentPageId) {
      const pd = await this.ensureLocalDirForPage(page.parentPageId, spaceId, depth + 1);
      if (!pd) return null;
      parentDir = pd;
    }
    const title = page.title || "";
    const stem = this.settings.idAsFilename ? pageId : sanitize(title || "Untitled");
    const filePath = normalizePath(`${parentDir}/${stem}.md`);
    const localContent = await this.toLocalMd(page.content || "", { pageId, spaceId });
    if (!this.app.vault.getAbstractFileByPath(filePath)) {
      this.suppressEcho?.(filePath);
      await this.writeMarkdown(filePath, this.fileContentFor(localContent, { title }));
    }
    this.setMapping(filePath, {
      pageId,
      spaceId,
      slugId: page.slugId,
      title,
      remoteUpdatedAt: page.updatedAt,
      lastSyncedHash: hash(localContent),
    });
    this.setBase(pageId, localContent);
    const dirPath = normalizePath(`${parentDir}/${stem}`);
    this.suppressEcho?.(dirPath);
    await this.ensureDir(dirPath);
    this.setMapping(dirPath, { pageId, spaceId, title });
    return dirPath;
  }

  async applyRemoteAdd(
    spaceId: string,
    payload: { parentId?: string | null; data: any },
  ): Promise<string | null> {
    const data = payload?.data;
    if (!data?.id) return null;
    const spaceFolder = this.spaceFolderFor(spaceId);
    if (!spaceFolder) return null;
    if (this.findAllByPageId(data.id).length) return null;

    let parentDir = spaceFolder;
    if (payload.parentId) {
      const pd = await this.ensureLocalDirForPage(payload.parentId, spaceId);
      if (!pd) return null;
      parentDir = pd;
    }

    const title = String(data.title ?? data.name ?? "");
    const stem = this.settings.idAsFilename ? data.id : sanitize(title || "Untitled");
    let newPath = normalizePath(`${parentDir}/${stem}.md`);
    let suffix = 1;
    while (this.app.vault.getAbstractFileByPath(newPath) && suffix <= 50) {
      newPath = normalizePath(`${parentDir}/${stem} ${suffix}.md`);
      suffix++;
    }

    let content = "";
    let updatedAt: string | undefined;
    let slugId: string | undefined = data.slugId;
    try {
      const page = await this.api.getPageMarkdown(data.id);
      content = await this.toLocalMd(page.content || "", { pageId: data.id, spaceId });
      updatedAt = page.updatedAt;
      slugId = page.slugId ?? slugId;
    } catch {}

    this.suppressEcho?.(newPath);
    await this.writeMarkdown(newPath, this.fileContentFor(content, { title }));
    this.setMapping(newPath, {
      pageId: data.id,
      spaceId,
      title,
      slugId,
      remoteUpdatedAt: updatedAt,
      lastSyncedHash: hash(content),
    });
    this.setBase(data.id, content);
    await this.save();
    return newPath;
  }

  async applyRemoteRename(pageId: string, newTitle: string): Promise<boolean> {
    const entries = this.findAllByPageId(pageId);
    if (!entries.length) return false;
    let changed = false;
    for (const e of entries) {
      if ((e.m.title ?? "") !== newTitle) {
        e.m.title = newTitle;
        changed = true;
      }
    }

    if (!this.settings.idAsFilename) {
      const safe = sanitize(newTitle || "Untitled");
      // file first, then the sibling folder (they are siblings on disk;
      // renaming one never moves the other)
      const ordered = [this.fileForPageId(pageId), this.dirForPageId(pageId)];
      for (const e of ordered) {
        if (!e) continue;
        const isFolder = !e.path.endsWith(".md");
        const i = e.path.lastIndexOf("/");
        const parent = i < 0 ? "" : e.path.slice(0, i);
        const newPath = normalizePath((parent ? parent + "/" : "") + safe + (isFolder ? "" : ".md"));
        if (newPath === e.path) continue;
        if (this.app.vault.getAbstractFileByPath(newPath)) continue; // collision → keep old name
        const af = this.app.vault.getAbstractFileByPath(e.path);
        if (!af) continue;
        this.suppressEcho?.(newPath);
        if (isFolder) this.renameFolder(e.path, newPath);
        else this.renameMapping(e.path, newPath);
        try {
          await this.app.fileManager.renameFile(af, newPath);
          changed = true;
        } catch {
          // roll the mapping back if the disk rename failed
          if (isFolder) this.renameFolder(newPath, e.path);
          else this.renameMapping(newPath, e.path);
        }
      }
    }
    if (this.settings.idAsFilename && changed) {
      const fe = this.fileForPageId(pageId);
      const tf = fe ? this.app.vault.getAbstractFileByPath(fe.path) : null;
      if (tf instanceof TFile && fe) await this.refreshAlias(tf, fe.m).catch(() => {});
    }
    if (changed) await this.save();
    return changed;
  }

  async applyRemoteDelete(pageId: string): Promise<boolean> {
    const entries = this.findAllByPageId(pageId);
    if (!entries.length) return false;
    // folder last: trashing it removes children, whose mappings go with it
    const ordered = [this.fileForPageId(pageId), this.dirForPageId(pageId)];
    for (const e of ordered) {
      if (!e) continue;
      const af = this.app.vault.getAbstractFileByPath(e.path);
      // Docmost trashes the page; a writer's unsynced edits are kept as a
      // recovery copy rather than silently discarded.
      if (af instanceof TFile && e.path.endsWith(".md")) {
        try {
          const local = bodyOf(await this.app.vault.read(af));
          if (hash(local) !== e.m.lastSyncedHash && local.trim() !== "") {
            await this.saveRecoveryCopy(e.path, local, e.m.title, "page deleted on server");
          }
        } catch {}
      }
      if (e.path.endsWith(".md")) this.removeMapping(e.path);
      else this.removeSubtreeMappings(e.path);
      if (af) {
        this.suppressEcho?.(e.path);
        try {
          await this.app.vault.trash(af, false);
        } catch {}
      }
    }
    await this.save();
    return true;
  }

  async applyRemoteMove(pageId: string, newParentId: string | null): Promise<boolean> {
    const entries = this.findAllByPageId(pageId);
    if (!entries.length) return false;
    const spaceId = entries[0].m.spaceId;
    let parentDir = this.spaceFolderFor(spaceId);
    if (!parentDir) return false;
    if (newParentId) {
      const pd = await this.ensureLocalDirForPage(newParentId, spaceId);
      if (!pd) return false;
      parentDir = pd;
    }
    const ordered = [this.fileForPageId(pageId), this.dirForPageId(pageId)];
    for (const e of ordered) {
      if (!e) continue;
      const isFolder = !e.path.endsWith(".md");
      const base = e.path.split("/").pop() ?? e.path;
      const newPath = normalizePath(`${parentDir}/${base}`);
      if (newPath === e.path) continue;
      if (this.app.vault.getAbstractFileByPath(newPath)) continue;
      const af = this.app.vault.getAbstractFileByPath(e.path);
      if (!af) continue;
      this.suppressEcho?.(newPath);
      if (isFolder) this.renameFolder(e.path, newPath);
      else this.renameMapping(e.path, newPath);
      try {
        await this.app.fileManager.renameFile(af, newPath);
      } catch {
        if (isFolder) this.renameFolder(newPath, e.path);
        else this.renameMapping(newPath, e.path);
      }
    }
    await this.save();
    return true;
  }

  // The pageId of the local folder a mapped page currently lives in —
  // null at the space root, "unknown" if the page or its parent dir can't
  // be resolved (caller should not act on "unknown").
  localParentPageId(pageId: string): string | null | "unknown" {
    const fileE = this.fileForPageId(pageId);
    if (!fileE) return "unknown";
    const i = fileE.path.lastIndexOf("/");
    const parentDir = i < 0 ? "" : fileE.path.slice(0, i);
    const spaceFolder = this.spaceFolderFor(fileE.m.spaceId);
    if (spaceFolder !== null && parentDir === spaceFolder) return null;
    const parentM = this.getMapping(parentDir);
    return parentM ? parentM.pageId : "unknown";
  }

  // Pull the current remote markdown for a mapped page into its local file.
  // Local-wins: if the local file has unsynced edits, leave it alone — the
  // auto-push path will publish those edits instead.
  async applyRemoteContent(pageId: string): Promise<"applied" | "unchanged" | "skipped-dirty" | "unmapped" | "guarded"> {
    if (this.contentGuard?.(pageId)) return "guarded";
    const found = this.fileForPageId(pageId);
    if (!found) return "unmapped";
    const { path, m } = found;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return "unmapped";
    const remote = await this.api.getPageMarkdown(pageId);
    const remoteContent = await this.toLocalMd(remote.content || "", { pageId, spaceId: m.spaceId });
    const remoteHash = hash(remoteContent);
    m.remoteUpdatedAt = remote.updatedAt;
    if (typeof remote.title === "string") m.title = remote.title;
    if (remoteHash === m.lastSyncedHash) {
      // body already matches; the title may have changed → refresh alias
      await this.refreshAlias(file, m);
      await this.save();
      return "unchanged";
    }
    const local = await this.readBody(file);
    if (hash(local) !== m.lastSyncedHash) {
      // Both sides changed: merge instead of skipping (Docmost semantics).
      if (this.merger) {
        const r = await this.reconcileFile(file);
        return r === "merged" || r === "pulled" || r === "recovered" ? "applied" : "unchanged";
      }
      await this.save();
      return "skipped-dirty";
    }
    if (this.merger) {
      // REST is only the trigger: the snapshot can lag the live document,
      // so take the content from the live document itself.
      const r = await this.reconcileFile(file);
      return r === "unchanged" ? "unchanged" : "applied";
    }
    await this.writeBody(file, remoteContent, m);
    this.markSynced(m, remoteContent);
    await this.save();
    return "applied";
  }

  // One cheap request per enabled space (/pages/recent), then targeted
  // content fetches for anything newer than what we have. This is the
  // fallback that catches edits made through the Docmost editor (Yjs
  // collab), which never produce socket.io tree events.
  async pollSpaces(spaces: SpaceMapping[]): Promise<{ updated: number; created: number }> {
    await this.replayPending().catch(() => {});
    let updated = 0;
    let created = 0;
    for (const s of spaces) {
      if (!s.enabled) continue;
      let items: Page[];
      try {
        items = await this.api.recentPages(s.spaceId);
      } catch {
        continue;
      }
      for (const p of items) {
        if (!p?.id) continue;
        // local changes still queued for the server win over its old state
        if (this.hasPending(p.id, "delete")) continue;
        const entries = this.findAllByPageId(p.id);
        if (!entries.length) {
          const path = await this.applyRemoteAdd(s.spaceId, {
            parentId: p.parentPageId ?? null,
            data: p,
          });
          if (path) created++;
          continue;
        }
        const m = entries[0].m;
        // rename first so the content fetch lands in the renamed file
        if (typeof p.title === "string" && !this.hasPending(p.id, "title")) await this.applyRemoteRename(p.id, p.title);
        // reconcile location: /pages/recent carries the live parentPageId,
        // and a REST/web move produces no socket event we can rely on
        if (p.parentPageId !== undefined && !this.hasPending(p.id, "move")) {
          const localParent = this.localParentPageId(p.id);
          if (localParent !== "unknown" && localParent !== (p.parentPageId ?? null)) {
            const moved = await this.applyRemoteMove(p.id, p.parentPageId ?? null);
            if (moved) updated++;
          }
        }
        if (p.updatedAt && m.remoteUpdatedAt && p.updatedAt <= m.remoteUpdatedAt) continue;
        const r = await this.applyRemoteContent(p.id);
        if (r === "applied") updated++;
      }
    }
    return { updated, created };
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
    this.setBase(p.id, "");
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
    if (oldPath === newPath) return { folderRekeyed: !!this.mapping[oldPath], descendants: 0 };
    this.attachments?.renamePrefix(oldPath, newPath);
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
    await this.replayPending().catch(() => {});
    const deletedHere = this.pendingDeletes();

    const root = await this.api.sidebarPages(spaceId);
    if (!root.length) new Notice("Docmost: space returned 0 root pages — check space ID");

    // Track every path the remote tree "owns" — anything else under `base`
    // is a leftover from a previous pull (e.g. a page that's since been
    // renamed) and gets swept after the walk.
    const kept = new Set<string>([base]);
    // Pages the server still has. Anything mapped outside this set is gone.
    const seenIds = new Set<string>();
    // A page that could not be fetched leaves its subtree unknown: the sweep
    // must not treat it as deleted.
    let incomplete = false;
    let count = 0;
    const walk = async (pages: Page[], parentDir: string, depth: number) => {
      for (const p of pages) {
        if (!p?.id) {
          continue;
        }
        seenIds.add(p.id);
        // deleted locally while offline (delete not sent yet): don't resurrect
        if (deletedHere.has(p.id)) continue;
        let full: Page & { content: string };
        try {
          full = await this.api.getPageMarkdown(p.id);
        } catch (e) {
          incomplete = true;
          continue;
        }
        const title = full.title || p.title || "";
        // With idAsFilename on, the disk filename is the page id forever;
        // the title only lives in the mapping and is rendered via overlay.
        const baseStem = this.settings.idAsFilename
          ? p.id
          : sanitize(title || "Untitled");
        // Two sibling pages may share a title — suffix until the path is
        // free, or the second one would silently overwrite the first.
        let stem = baseStem;
        let path = normalizePath(`${parentDir}/${stem}.md`);
        for (let n = 1; kept.has(path) && n <= 50; n++) {
          stem = `${baseStem} ${n}`;
          path = normalizePath(`${parentDir}/${stem}.md`);
        }
        // Already synced locally (possibly at another path after a remote
        // move): bring THAT file here and reconcile it, never overwrite it
        // with the REST snapshot — the snapshot can lag the live document
        // and would throw away unsynced local edits.
        const prev = this.fileForPageId(p.id);
        if (prev && prev.path !== path && !kept.has(prev.path) && !this.app.vault.getAbstractFileByPath(path)) {
          const af = this.app.vault.getAbstractFileByPath(prev.path);
          if (af instanceof TFile) {
            await this.ensureDir(parentDir);
            this.suppressEcho?.(path);
            this.suppressEcho?.(prev.path);
            try {
              await this.app.fileManager.renameFile(af, path);
              this.renameMapping(prev.path, path);
            } catch {}
          }
        }
        kept.add(path);
        const existingFile = this.app.vault.getAbstractFileByPath(path);
        const existingM = this.getMapping(path);
        const localContent = await this.toLocalMd(full.content || "", { pageId: p.id, spaceId });
        if (existingFile instanceof TFile && existingM?.pageId === p.id) {
          existingM.title = title;
          existingM.slugId = full.slugId;
          existingM.spaceId = spaceId;
          const local = await this.readBody(existingFile);
          const dirty = hash(local) !== existingM.lastSyncedHash;
          const remoteMoved = hash(localContent) !== existingM.lastSyncedHash;
          if (this.contentGuard?.(p.id)) {
            // the open live session owns this file
          } else if (dirty || remoteMoved) {
            if (this.merger) {
              dbg("pullSpace reconcile", path, "dirty", dirty, "remoteChanged", remoteMoved);
              try {
                await this.reconcileFile(existingFile);
              } catch (e) {
                console.warn(LOG, "reconcile during pull failed; local file kept", path, e);
              }
            } else if (!dirty) {
              await this.writeBody(existingFile, localContent, existingM);
              this.markSynced(existingM, localContent);
              existingM.remoteUpdatedAt = full.updatedAt;
            }
            // dirty without a merger: keep the local edits for the next push
          }
          await this.refreshAlias(existingFile, existingM).catch(() => {});
        } else {
          dbg("pullSpace write", path, "len", localContent.length);
          await this.writeMarkdown(path, this.fileContentFor(localContent, { title }));
          this.setMapping(path, {
            pageId: p.id,
            spaceId,
            title,
            slugId: full.slugId,
            remoteUpdatedAt: full.updatedAt,
            lastSyncedHash: hash(localContent),
          });
          this.setBase(p.id, localContent);
        }
        count++;

        const children = await this.api.sidebarPages(spaceId, p.id);
        if (children.length) {
          const dir = normalizePath(`${parentDir}/${stem}`);
          kept.add(dir);
          await this.ensureDir(dir);
          const fileM = this.getMapping(path);
          this.setMapping(dir, {
            pageId: p.id,
            spaceId,
            title,
            slugId: full.slugId,
            remoteUpdatedAt: fileM?.remoteUpdatedAt ?? full.updatedAt,
            lastSyncedHash: fileM?.lastSyncedHash ?? hash(localContent),
          });
          await walk(children, dir, depth + 1);
        }
      }
    };
    await walk(root, base, 0);
    if (incomplete) {
      console.warn(LOG, "pull of", base, "was incomplete; leaving local files untouched");
    } else {
      const unsynced = await this.sweepStale(base, kept, spaceId, seenIds);
      // Notes that exist only locally (created offline, by another tool, or
      // already in a folder bound to this space) are pushed, never swept.
      for (const f of unsynced) {
        if (this.getMapping(f.path)) continue;
        try {
          await this.pushFile(f, spaceId, base);
          count++;
        } catch (e) {
          console.warn(LOG, "push of local-only note failed", f.path, e);
        }
      }
    }
    await this.save();
    return count;
  }

  // Rebase the local space folder onto the remote tree by deleting any
  // file or folder under `base` that the walk didn't produce. Order is
  // leaves-first so folders only get removed once they're empty. Each
  // delete is announced via suppressEcho so the vault "delete" handler in
  // main.ts skips the usual REST + socket fan-out (we don't want to wipe
  // pages on the server we just pulled from).
  private async sweepStale(base: string, kept: Set<string>, spaceId: string, seenIds: Set<string>): Promise<TFile[]> {
    const root = this.app.vault.getAbstractFileByPath(base);
    if (!(root instanceof TFolder)) return [];
    // Other spaces may live in folders nested under this one: not ours.
    const nested = this.settings.spaces
      .filter((x) => x.spaceId !== spaceId)
      .map((x) => normalizePath((x.folder ?? "").trim()).replace(/\/+$/, ""))
      .filter((f) => f && f.toLowerCase().startsWith(base.toLowerCase() + "/"))
      .map((f) => f.toLowerCase());
    const isNested = (path: string) => nested.some((n) => path.toLowerCase() === n || path.toLowerCase().startsWith(n + "/"));

    const victims: TAbstractFile[] = [];
    const collect = (node: TFolder) => {
      for (const child of node.children) {
        if (isNested(child.path)) continue;
        if (child instanceof TFolder) collect(child);
        victims.push(child);
      }
    };
    collect(root);

    const unsynced: TFile[] = [];
    for (const f of victims) {
      if (kept.has(f.path)) continue;
      // Non-markdown files are attachments or user files, never pages —
      // the sweep only reconciles pages. The managed attachments folder
      // is left alone too.
      if (f instanceof TFile && f.extension !== "md") continue;
      if (this.isAttachmentPath(f.path)) continue;
      const m = this.getMapping(f.path);
      if (f instanceof TFile) {
        if (!m) {
          unsynced.push(f);
          continue;
        }
        if (m.spaceId !== spaceId) continue;
        // A stale path of a page that is still on the server, or a page
        // deleted on the server: unsynced local work is kept aside first.
        const body = await this.readBody(f).catch(() => null);
        if (body !== null && hash(body) !== m.lastSyncedHash && body.trim()) {
          const why = seenIds.has(m.pageId) ? "page moved on server" : "page removed on server";
          await this.saveRecoveryCopy(f.path, body, m.title, why).catch(() => {});
        }
      } else {
        // folders: only mapped page folders of this space, once emptied
        if (!m || m.spaceId !== spaceId) continue;
        if (f instanceof TFolder && f.children.length > 0) continue;
      }
      this.suppressEcho?.(f.path);
      await this.trashLocal(f);
      this.removeMapping(f.path);
    }
    return unsynced;
  }

  // Remove a local file/folder the way the user would (respects their trash
  // setting) — never a permanent delete.
  async trashLocal(f: TAbstractFile): Promise<void> {
    const fm: any = (this.app as any).fileManager;
    try {
      if (fm?.trashFile) {
        await fm.trashFile(f);
        if (!this.app.vault.getAbstractFileByPath(f.path)) return;
      }
    } catch {}
    try { await this.app.vault.trash(f, false); } catch {}
  }

  // The title a content push may send for an already-mapped file. With
  // idAsFilename on, the on-disk basename is the page UUID — sending it
  // would rename the page for everyone. undefined = leave title alone.
  pushTitleFor(file: TFile): string | undefined {
    return this.settings.idAsFilename ? undefined : file.basename;
  }

  async pushFile(file: TFile, spaceId: string, spaceFolder: string): Promise<void> {
    const content = await this.readBody(file);
    const existing = this.getMapping(file.path);
    if (existing && this.merger) {
      await this.reconcileFile(file);
      await this.pushTitleIfChanged(file, existing);
    } else if (existing) {
      const title = this.pushTitleFor(file);
      const remoteMd = (
        await this.toRemoteMd(content, { pageId: existing.pageId, spaceId: existing.spaceId, sourcePath: file.path })
      ).md;
      const updated = await this.api.updatePageMarkdown(existing.pageId, remoteMd, title, {
        spaceId: existing.spaceId,
        sourcePath: file.path,
      });
      existing.lastSyncedHash = hash(content);
      existing.remoteUpdatedAt = updated?.updatedAt ?? existing.remoteUpdatedAt;
      if (title !== undefined) existing.title = title;
      this.socket?.emitUpdateOne(spaceId, existing.pageId, {
        title: title ?? existing.title,
        slugId: (updated as any)?.slugId,
        parentPageId: updated?.parentPageId ?? null,
        icon: updated?.icon ?? null,
      });
    } else {
      // In idAsFilename mode an Obsidian default name ("Untitled", possibly
      // "Untitled 1"…) is not a real title — create the page with an empty
      // title like Docmost does, so the UI renders its faded placeholder.
      const title =
        this.settings.idAsFilename && /^Untitled(?: \d+)?$/.test(file.basename)
          ? ""
          : file.basename;
      const parentPageId = await this.ensureAncestorPages(file.path, spaceFolder, spaceId);
      // Attachments are per page: files not on the server yet can only be
      // uploaded once the page exists, so create first, then fix up.
      const first = await this.toRemoteMd(content, { spaceId, sourcePath: file.path });
      const p = await this.api.createPage({
        spaceId,
        title,
        parentPageId: parentPageId ?? undefined,
        content: first.md,
        sourcePath: file.path,
      });
      if (first.pending) {
        const second = await this.toRemoteMd(content, { pageId: p.id, spaceId, sourcePath: file.path });
        await this.api.updatePageMarkdown(p.id, second.md, undefined, { spaceId, sourcePath: file.path });
      }
      // With idAsFilename on, the on-disk file is always {pageId}.md.
      // Rename the freshly-created local file using the id the server
      // just handed back, then anchor the mapping on the new path.
      let finalPath = file.path;
      if (this.settings.idAsFilename) {
        const dir = file.path.split("/").slice(0, -1).join("/");
        finalPath = normalizePath((dir ? dir + "/" : "") + `${p.id}.md`);
      }
      const newMapping: PageMapping = {
        pageId: p.id,
        spaceId,
        title,
        slugId: p.slugId,
        remoteUpdatedAt: p.updatedAt,
        lastSyncedHash: hash(content),
      };
      if (finalPath !== file.path) {
        // map the id path BEFORE the rename: the explorer/tab re-render on
        // the rename event must already find the title (no uuid flash)
        this.setMapping(finalPath, newMapping);
        this.suppressEcho?.(finalPath);
        try {
          await this.app.fileManager.renameFile(file, finalPath);
        } catch {
          this.removeMapping(finalPath);
          finalPath = file.path;
        }
      }
      this.setMapping(finalPath, newMapping);
      this.setBase(p.id, content);
      // Give the freshly-created file its alias frontmatter.
      const created = this.app.vault.getAbstractFileByPath(finalPath);
      if (created instanceof TFile) await this.refreshAlias(created, newMapping);
      this.socket?.emitAddTreeNode(spaceId, parentPageId, this.treeNodeFromPage(p));
    }
    await this.save();
  }

  // Titles are a plain REST field in Docmost: last write wins. Push ours
  // only when it differs from the last title we know the server had.
  async pushTitleIfChanged(file: TFile, m: PageMapping): Promise<boolean> {
    const title = this.pushTitleFor(file);
    if (title === undefined || title === (m.title ?? "")) return false;
    const updated = await this.api.updatePageTitle(m.pageId, title);
    m.title = title;
    m.remoteUpdatedAt = updated?.updatedAt ?? m.remoteUpdatedAt;
    this.socket?.emitUpdateOne(m.spaceId, m.pageId, {
      title,
      slugId: (updated as any)?.slugId,
      parentPageId: updated?.parentPageId ?? null,
      icon: updated?.icon ?? null,
    });
    await this.save();
    return true;
  }

  async pullFile(file: TFile): Promise<boolean> {
    const m = this.getMapping(file.path);
    if (!m) return false;
    const full = await this.api.getPageMarkdown(m.pageId);
    const localContent = await this.toLocalMd(full.content || "", { pageId: m.pageId, spaceId: m.spaceId });
    if (typeof full.title === "string") m.title = full.title;
    if (full.slugId) m.slugId = full.slugId;
    await this.writeBody(file, localContent, m);
    this.markSynced(m, localContent);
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
      if (this.merger) {
        const r = await this.reconcileFile(file);
        if (r === "pushed" || r === "merged") pushed++;
        if (r === "pulled" || r === "merged" || r === "recovered") pulled++;
        if (await this.pushTitleIfChanged(file, m).catch(() => false)) {
          if (r !== "pushed" && r !== "merged") pushed++;
        }
        continue;
      }
      const local = await this.readBody(file);
      const localHash = hash(local);
      const remote = await this.api.getPageMarkdown(m.pageId);
      const remoteLocal = await this.toLocalMd(remote.content || "", { pageId: m.pageId, spaceId: m.spaceId });
      const remoteHash = hash(remoteLocal);
      if (localHash !== m.lastSyncedHash && remoteHash !== m.lastSyncedHash) {
        new Notice(`Conflict (local wins): ${path}`);
      }
      if (localHash !== m.lastSyncedHash) {
        const title = this.pushTitleFor(file);
        const remoteMd = (await this.toRemoteMd(local, { pageId: m.pageId, spaceId: m.spaceId, sourcePath: path })).md;
        const updated = await this.api.updatePageMarkdown(m.pageId, remoteMd, title, {
          spaceId: m.spaceId,
          sourcePath: path,
        });
        this.markSynced(m, local);
        if (title !== undefined) m.title = title;
        this.socket?.emitUpdateOne(m.spaceId, m.pageId, {
          title: title ?? m.title,
          slugId: (updated as any)?.slugId,
          parentPageId: updated?.parentPageId ?? null,
          icon: updated?.icon ?? null,
        });
        m.remoteUpdatedAt = updated?.updatedAt ?? remote.updatedAt;
        pushed++;
        continue;
      }
      if (remoteHash !== m.lastSyncedHash) {
        if (typeof remote.title === "string") m.title = remote.title;
        if (remote.slugId) m.slugId = remote.slugId;
        await this.writeBody(file, remoteLocal, m);
        this.markSynced(m, remoteLocal);
        pulled++;
      } else {
        await this.refreshAlias(file, m);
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
        if (this.isAttachmentPath(f.path)) continue;
        await this.pushFile(f, s.spaceId, s.folder);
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
    return this.spaceForPath(path, spaces);
  }

  // Pure path containment — no mapping shortcut. Rename/move handlers use
  // this to decide whether a file LEFT its space folder (mapping-first
  // resolution would claim it still belongs to the space it came from).
  spaceForPath(path: string, spaces: SpaceMapping[]): SpaceMapping | undefined {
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
      // adapter.mkdir bypasses the vault API: Obsidian's watcher reports the
      // folder later as a user "create" — mark exactly this path as ours
      // (not a prefix suppression: notes created inside it are the user's).
      (this.markSeen ?? this.suppressEcho)?.(path);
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
