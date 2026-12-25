// Attachments and other non-markdown files.
//
// The server keeps NATIVE Docmost content: images are `image` nodes,
// other files are `attachment` nodes (videos `video` nodes), all pointing
// at "/api/files/<attachmentId>/<fileName>". Obsidian keeps ordinary vault
// files and ordinary links. This module translates between the two and
// moves the bytes.
//
// All conversion goes through markdown.ts (REST and live Yjs alike); this
// manager is installed as its LinkResolver (converterResolver(), via
// SyncEngine.setAttachments), so there is ONE vault form of every page:
//
//   remote → local   toLocal(): every /api/files/<id>/<name> src/href is
//                    written as the vault path
//                    "<spaceFolder>/<attachmentFolder>/<name>"; unknown
//                    files are downloaded in the background (callers that
//                    need the bytes await flushDownloads()).
//   local → remote   prepareUploads() runs BEFORE a conversion (REST push,
//                    merge, live edit) and uploads every non-md vault file
//                    the note references (![[x.png]], ![](x.png), [[f.pdf]],
//                    [t](f.pdf)) to the page (Docmost attachments belong to
//                    a page); the converter then resolves them synchronously
//                    to native nodes: embeds → image/video/audio/pdf/
//                    attachment nodes (the node type a file was pulled as is
//                    remembered), own-line file links → attachment nodes,
//                    inline file links → link marks with the server URL.
//
// The sync engine stores note hashes and merge bases of the vault form, so
// a page round-trips without spurious "changed" detections.
//
// Vault events for non-md files:
//   create   in a space folder and still not referenced by any note after
//            `unreferencedDelayMs` → uploaded to the nearest folder-page and
//            appended to it as an attachment; at the space root a per-space
//            "Files" page is created/reused for that. Files inside the
//            managed attachments folder are never treated this way.
//   rename   re-keys the record; the server copy is unchanged (Obsidian's
//            link updater rewrites the notes, and the push maps the new path
//            to the same attachment id).
//   modify   forgets the server copies and re-pushes the notes referencing
//            the file, so they point at a fresh upload.
//   delete   NEVER deletes server data (the free server has no attachment
//            delete endpoint anyway). The record is kept, so notes that still
//            reference the file keep their server URL; a later pull will
//            re-download it while some page still references it.

import { App, Notice, TFile, normalizePath } from "obsidian";
import type { DocmostApi, AttachmentInfo } from "./api";
import type { SyncEngine } from "./sync";
import {
  getResolveContext,
  setLinkResolver as setConverterResolver,
  type LinkResolver as ConverterLinkResolver,
} from "./markdown";
import { AttachmentRecord, AttachmentRemote, AttachmentState, DocmostSettings, SpaceMapping } from "./types";

const STATE_PATH = ".obsidian/plugins/docmost-sync/attachments.json";
const LOG = "[docmost-attach]";

export interface ResolveCtx {
  pageId?: string;
  spaceId?: string;
  // vault path of the note containing the link (for relative links)
  sourcePath?: string;
}

// Synchronous hook for the Yjs <-> markdown converter.
export interface LinkResolver {
  // Server src (+ node attrs) → markdown link target for the vault copy.
  // Unknown files are downloaded in the background; the returned target is
  // where they will land.
  toLocal(src: string, attrs?: Record<string, any>, ctx?: ResolveCtx): string;
  // Markdown link target / wikilink path → native node src + attrs, or
  // null when the file is not (yet) on the server. With ctx.pageId set an
  // upload is started in the background and onResolved fires when done.
  toRemote(target: string, ctx?: ResolveCtx): { src: string; attrs: Record<string, any> } | null;
}

export interface AttachmentHost {
  app: App;
  settings: DocmostSettings;
  api: () => DocmostApi;
  // Mark a path as plugin-written so vault events for it are ignored.
  suppress: (path: string) => void;
}

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico", "tif", "tiff"]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  avif: "image/avif",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  ogv: "video/ogg",
  pdf: "application/pdf",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

// "/api/files/<uuid>/<name>" optionally absolute and/or "public/"; query
// strings (?jwt=…) are dropped. The name may contain "(" / ")"
// ("Screenshot_(2).png"): the pattern is anchored, so nothing follows it.
const FILE_URL_RE = /^(?:https?:\/\/[^/\s)]+)?\/api\/files\/(?:public\/)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([^\s?#]+)(?:[?#]\S*)?$/i;

export function parseFileUrl(src: string): { id: string; fileName: string } | null {
  const m = src.trim().match(FILE_URL_RE);
  if (!m) return null;
  let name = m[2];
  try {
    name = decodeURIComponent(name);
  } catch {}
  return { id: m[1].toLowerCase(), fileName: name };
}

export function extOf(name: string): string {
  const m = name.match(/\.([^./]+)$/);
  return m ? m[1].toLowerCase() : "";
}

export function isImageName(name: string): boolean {
  return IMAGE_EXT.has(extOf(name));
}

export function mimeFor(name: string): string {
  return MIME[extOf(name)] ?? "application/octet-stream";
}

// One path segment, percent-encoded including "(" and ")" (which
// encodeURIComponent leaves alone but which end a markdown link target).
export function encodeSegment(seg: string): string {
  return encodeURIComponent(seg).replace(/[()]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

// Vault path → markdown link target (Obsidian decodes %XX).
export function encodeTarget(path: string): string {
  return path.split("/").map(encodeSegment).join("/");
}

function decodeTarget(t: string): string {
  let s = t.trim();
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1);
  try {
    s = decodeURIComponent(s);
  } catch {}
  return s;
}

function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

function baseOf(p: string): string {
  return p.split("/").pop() ?? p;
}

function escAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function bytesEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

// Apply `fn` only to text outside fenced code blocks and inline code.
function mapOutsideCode(md: string, fn: (text: string) => string): string {
  const out: string[] = [];
  const re = /(^|\n)(```|~~~)[^\n]*\n[\s\S]*?\n\2[^\n]*(?=\n|$)|`[^`\n]+`/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md))) {
    out.push(fn(md.slice(last, m.index)));
    out.push(m[0]);
    last = m.index + m[0].length;
  }
  out.push(fn(md.slice(last)));
  return out.join("");
}

const EMBED_TYPES = new Set(["image", "video", "audio", "pdf", "attachment"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Link/embed targets in a note (outside code): [[x]], ![[x]], [t](x), ![a](x).
export function collectTargets(md: string): string[] {
  const out = new Set<string>();
  const WIKI = /!?\[\[([^\]|\n]+?)(?:\|[^\]\n]*)?\]\]/g;
  const MDLINK = /!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
  mapOutsideCode(md, (text) => {
    for (const m of text.matchAll(WIKI)) out.add(m[1]);
    for (const m of text.matchAll(MDLINK)) out.add(m[1]);
    return text;
  });
  return [...out];
}

// Is md[start, end) alone on its line (ignoring surrounding whitespace)?
function ownLine(md: string, start: number, end: number): boolean {
  const ls = md.lastIndexOf("\n", start - 1) + 1;
  let le = md.indexOf("\n", end);
  if (le < 0) le = md.length;
  return md.slice(ls, start).trim() === "" && md.slice(end, le).trim() === "";
}

export class AttachmentManager implements LinkResolver {
  private state: AttachmentState = { files: {}, filesPages: {} };
  private engine: SyncEngine | null = null;
  private bg: Promise<void> = Promise.resolve();
  private pendingChecks = new Map<string, ReturnType<typeof setTimeout>>();
  private inflightDownloads = new Map<string, Promise<string | null>>();
  private inflightUploads = new Map<string, Promise<AttachmentRemote>>();
  // Fires after a background download/upload finished (collab re-render).
  onResolved: ((info: { path: string; attachmentId?: string }) => void) | null = null;

  constructor(private host: AttachmentHost) {}

  setEngine(engine: SyncEngine): void {
    this.engine = engine;
  }

  private get app(): App {
    return this.host.app;
  }
  private get settings(): DocmostSettings {
    return this.host.settings;
  }

  get enabled(): boolean {
    return this.settings.syncAttachments !== false;
  }

  // ---- persistence --------------------------------------------------------

  async load(): Promise<void> {
    try {
      const raw = await this.app.vault.adapter.read(STATE_PATH);
      const j = JSON.parse(raw);
      this.state = { files: j.files ?? {}, filesPages: j.filesPages ?? {}, nodeTypes: j.nodeTypes ?? {} };
    } catch {
      this.state = { files: {}, filesPages: {}, nodeTypes: {} };
    }
  }

  async save(): Promise<void> {
    const dir = dirOf(STATE_PATH);
    if (!(await this.app.vault.adapter.exists(dir))) await this.app.vault.adapter.mkdir(dir);
    await this.app.vault.adapter.write(STATE_PATH, JSON.stringify(this.state, null, 2));
  }

  getRecord(path: string): AttachmentRecord | undefined {
    return this.state.files[path];
  }

  findByAttachmentId(id: string): { path: string; rec: AttachmentRecord; remote: AttachmentRemote } | undefined {
    const lc = id.toLowerCase();
    for (const [path, rec] of Object.entries(this.state.files)) {
      const remote = rec.remotes.find((r) => r.attachmentId.toLowerCase() === lc);
      if (remote) return { path, rec, remote };
    }
    return undefined;
  }

  // Wait for background downloads/uploads (tests, shutdown).
  async flush(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      const cur = this.bg;
      await cur;
      await this.flushDownloads();
      if (cur === this.bg) return;
    }
  }

  // Downloads started by toLocal during a conversion run outside the serial
  // queue (ensureLocal dedupes per id), so a pull can wait for exactly
  // these even when the pull itself runs inside a queued job.
  private downloads = new Set<Promise<void>>();

  async flushDownloads(): Promise<void> {
    while (this.downloads.size) await Promise.all([...this.downloads]);
  }

  private download(label: string, fn: () => Promise<void>): void {
    const p: Promise<void> = fn()
      .catch((e) => console.warn(LOG, label, "failed:", e?.message ?? e))
      .finally(() => this.downloads.delete(p));
    this.downloads.add(p);
  }

  private queue(label: string, fn: () => Promise<void>): void {
    this.bg = this.bg.then(fn).catch((e) => console.warn(LOG, label, "failed:", e?.message ?? e));
  }

  // ---- paths ---------------------------------------------------------------

  private spaceFolder(spaceId: string | undefined): string | null {
    if (!spaceId) return null;
    const s = this.settings.spaces.find((x) => x.spaceId === spaceId && x.enabled);
    if (!s) return null;
    const f = normalizePath((s.folder ?? "").trim()).replace(/\/+$/, "");
    return f || null;
  }

  private spaceForPath(path: string): SpaceMapping | undefined {
    const pathLc = path.toLowerCase();
    let best: SpaceMapping | undefined;
    for (const s of this.settings.spaces) {
      if (!s.enabled) continue;
      const norm = normalizePath((s.folder ?? "").trim()).replace(/\/+$/, "").toLowerCase();
      if (!norm) continue;
      if (pathLc === norm || pathLc.startsWith(norm + "/")) {
        if (!best || norm.length > normalizePath(best.folder).length) best = s;
      }
    }
    return best;
  }

  attachmentDirFor(spaceId: string): string | null {
    const sf = this.spaceFolder(spaceId);
    if (!sf) return null;
    const sub = normalizePath((this.settings.attachmentFolder ?? "_attachments").trim()) || "_attachments";
    return normalizePath(`${sf}/${sub}`);
  }

  // Is `path` the managed attachments folder of some space, or inside it?
  isAttachmentPath(path: string): boolean {
    const sub = normalizePath((this.settings.attachmentFolder ?? "_attachments").trim()) || "_attachments";
    const lc = path.toLowerCase();
    for (const s of this.settings.spaces) {
      const f = normalizePath((s.folder ?? "").trim()).replace(/\/+$/, "");
      if (!f) continue;
      const dir = `${f}/${sub}`.toLowerCase();
      if (lc === dir || lc.startsWith(dir + "/")) return true;
    }
    return false;
  }

  private ctxSpaceId(ctx?: ResolveCtx): string | undefined {
    if (ctx?.spaceId) return ctx.spaceId;
    if (ctx?.pageId && this.engine) {
      const e = this.engine.findByPageId(ctx.pageId);
      if (e) return e.m.spaceId;
    }
    if (ctx?.sourcePath) return this.spaceForPath(ctx.sourcePath)?.spaceId;
    return undefined;
  }

  // Choose (without I/O) where attachment `id` named `fileName` goes.
  private planPath(spaceId: string, id: string, fileName: string): string | null {
    const dir = this.attachmentDirFor(spaceId);
    if (!dir) return null;
    const clean = fileName.replace(/[\\/:*?"<>|#^[\]]/g, "_").trim() || "file";
    const first = normalizePath(`${dir}/${clean}`);
    const owner = this.state.files[first];
    const takenByOther = owner
      ? !owner.remotes.some((r) => r.attachmentId === id)
      : false;
    if (!takenByOther) return first;
    const ext = extOf(clean);
    const stem = ext ? clean.slice(0, -(ext.length + 1)) : clean;
    const tag = id.replace(/-/g, "").slice(-8);
    return normalizePath(`${dir}/${stem}-${tag}${ext ? "." + ext : ""}`);
  }

  // Resolve a link target written in a note to a vault file (non-md).
  resolveLocal(target: string, sourcePath?: string): TFile | null {
    const t = decodeTarget(target).replace(/[#^|].*$/, "").trim();
    if (!t || /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("/")) return null;
    const vault = this.app.vault;
    const pick = (af: any): TFile | null => (af instanceof TFile && af.extension !== "md" ? af : null);
    const mc: any = (this.app as any).metadataCache;
    if (mc?.getFirstLinkpathDest) {
      const f = pick(mc.getFirstLinkpathDest(t, sourcePath ?? ""));
      if (f) return f;
    }
    const exact = pick(vault.getAbstractFileByPath(normalizePath(t)));
    if (exact) return exact;
    if (sourcePath) {
      const parts = (dirOf(sourcePath) ? dirOf(sourcePath).split("/") : []).concat(t.split("/"));
      const stack: string[] = [];
      for (const p of parts) {
        if (p === "" || p === ".") continue;
        if (p === "..") stack.pop();
        else stack.push(p);
      }
      const rel = pick(vault.getAbstractFileByPath(stack.join("/")));
      if (rel) return rel;
    }
    if (t.includes("/")) return null;
    // Obsidian "shortest path" form: match by basename, prefer same space.
    const files: TFile[] = (vault as any).getFiles ? (vault as any).getFiles() : [];
    const cands = files.filter((f) => f.extension !== "md" && f.name === t);
    if (!cands.length) return null;
    const sp = sourcePath ? this.spaceForPath(sourcePath) : undefined;
    if (sp) {
      const same = cands.find((f) => this.spaceForPath(f.path)?.spaceId === sp.spaceId);
      if (same) return same;
    }
    return cands[0];
  }

  // Record lookup for a link target whose file no longer exists locally.
  private recordForTarget(target: string, sourcePath?: string): { path: string; rec: AttachmentRecord } | null {
    const t = decodeTarget(target).replace(/[#^|].*$/, "").trim();
    if (!t) return null;
    const candidates = [normalizePath(t)];
    if (sourcePath) candidates.push(normalizePath(`${dirOf(sourcePath)}/${t}`));
    for (const c of candidates) if (this.state.files[c]) return { path: c, rec: this.state.files[c] };
    if (!t.includes("/")) {
      for (const [p, rec] of Object.entries(this.state.files)) if (baseOf(p) === t) return { path: p, rec };
    }
    return null;
  }

  private pickRemote(rec: AttachmentRecord, pageId?: string, spaceId?: string): AttachmentRemote | undefined {
    return (
      (pageId && rec.remotes.find((r) => r.pageId === pageId)) ||
      (spaceId && rec.remotes.find((r) => r.spaceId === spaceId)) ||
      (!spaceId ? rec.remotes[0] : undefined)
    );
  }

  private srcOf(r: AttachmentRemote): string {
    return `/api/files/${r.attachmentId}/${encodeSegment(r.fileName)}`;
  }

  // ---- download -----------------------------------------------------------

  // Make sure attachment `id` exists in the vault; returns its path.
  async ensureLocal(id: string, fileName: string, ctx: ResolveCtx, forcedPath?: string): Promise<string | null> {
    const key = id.toLowerCase();
    const inflight = this.inflightDownloads.get(key);
    if (inflight) return inflight;
    const p = this.doEnsureLocal(key, fileName, ctx, forcedPath).finally(() => this.inflightDownloads.delete(key));
    this.inflightDownloads.set(key, p);
    return p;
  }

  private async doEnsureLocal(id: string, fileName: string, ctx: ResolveCtx, forcedPath?: string): Promise<string | null> {
    const known = this.findByAttachmentId(id);
    if (known && this.app.vault.getAbstractFileByPath(known.path) instanceof TFile) {
      if (known.rec.deleted) known.rec.deleted = false;
      return known.path;
    }
    const api = this.host.api();
    let info: AttachmentInfo | null = null;
    try {
      info = await api.fileInfo(id);
    } catch {}
    const name = info?.fileName || fileName;
    const spaceId = ctx.spaceId ?? info?.spaceId ?? this.ctxSpaceId(ctx);
    let path = known?.path ?? forcedPath ?? (spaceId ? this.planPath(spaceId, id, name) : null);
    if (!path) return null;
    const data = await api.downloadFile(`/api/files/${id}/${encodeSegment(name)}`);

    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile && !known) {
      const owner = this.state.files[path];
      const ours = owner?.remotes.some((r) => r.attachmentId === id);
      if (!ours) {
        // Leftover from an earlier pull (state lost) with identical bytes →
        // adopt it; anything else gets an id-tagged name.
        const same = bytesEqual(await this.app.vault.readBinary(existing), data);
        if (!same && spaceId) {
          const ext = extOf(name);
          const stem = ext ? name.slice(0, -(ext.length + 1)) : name;
          path = normalizePath(`${dirOf(path)}/${stem}-${id.replace(/-/g, "").slice(-8)}${ext ? "." + ext : ""}`);
        }
      }
    }
    await this.writeBinary(path, data);
    const remote: AttachmentRemote = {
      attachmentId: id,
      pageId: info?.pageId ?? ctx.pageId,
      spaceId: info?.spaceId ?? spaceId,
      fileName: name,
      mimeType: info?.mimeType,
      fileSize: info?.fileSize ?? data.byteLength,
    };
    const rec = this.state.files[path] ?? { remotes: [] };
    rec.deleted = false;
    if (!rec.remotes.some((r) => r.attachmentId === id)) rec.remotes.push(remote);
    this.state.files[path] = rec;
    if (known && known.path !== path) delete this.state.files[known.path];
    await this.save();
    return path;
  }

  private async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    const dir = dirOf(path);
    if (dir && !(await this.app.vault.adapter.exists(dir))) {
      // suppress every level so no folder-page gets created for it
      const parts = dir.split("/");
      for (let i = 1; i <= parts.length; i++) this.host.suppress(parts.slice(0, i).join("/"));
      try {
        await this.app.vault.createFolder(dir);
      } catch {
        await this.app.vault.adapter.mkdir(dir);
      }
    }
    this.host.suppress(path);
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) await this.app.vault.modifyBinary(f, data);
    else await this.app.vault.createBinary(path, data);
  }

  // ---- upload -------------------------------------------------------------

  // Upload `file` to `pageId` (or reuse a matching server copy).
  async ensureRemote(file: TFile, pageId: string, spaceId?: string): Promise<AttachmentRemote> {
    // concurrent callers (live keystrokes, merge, background) share one upload
    const key = `${file.path}\u0000${pageId}`;
    const inflight = this.inflightUploads.get(key);
    if (inflight) return inflight;
    const p = this.doEnsureRemote(file, pageId, spaceId).finally(() => this.inflightUploads.delete(key));
    this.inflightUploads.set(key, p);
    return p;
  }

  private async doEnsureRemote(file: TFile, pageId: string, spaceId?: string): Promise<AttachmentRemote> {
    const rec = this.state.files[file.path] ?? { remotes: [] };
    const have = this.pickRemote(rec, pageId, spaceId);
    if (have) return have;
    const data = await this.app.vault.readBinary(file);
    const up = await this.host.api().uploadFile(pageId, file.name, data, mimeFor(file.name));
    const remote: AttachmentRemote = {
      attachmentId: up.id,
      pageId: up.pageId ?? pageId,
      spaceId: up.spaceId ?? spaceId,
      fileName: up.fileName ?? file.name,
      mimeType: up.mimeType ?? mimeFor(file.name),
      fileSize: up.fileSize ?? data.byteLength,
    };
    rec.remotes.push(remote);
    rec.deleted = false;
    this.state.files[file.path] = rec;
    await this.save();
    return remote;
  }

  private sameServer(url: string): boolean {
    if (!/^https?:\/\//i.test(url)) return true;
    try {
      return new URL(url).origin === new URL(this.host.api().serverUrl).origin;
    } catch {
      return false;
    }
  }

  // ---- upload pre-pass --------------------------------------------------------
  //
  // The converter (markdown.ts) resolves links synchronously, so before any
  // vault markdown is turned into native nodes (REST push or Yjs merge) the
  // local files it references are uploaded here. Returns true when some
  // file could not be uploaded yet because the page does not exist
  // (no ctx.pageId) — the caller re-runs after creating the page.
  async prepareUploads(md: string, ctx: ResolveCtx): Promise<boolean> {
    if (!this.enabled || !md) return false;
    const spaceId = this.ctxSpaceId(ctx);
    let pending = false;
    for (const target of collectTargets(md)) {
      const file = this.resolveLocal(target, ctx.sourcePath);
      if (!file || this.isNoteLike(file)) continue;
      const rec = this.state.files[file.path];
      if (rec && this.pickRemote(rec, ctx.pageId, spaceId)) continue;
      if (!ctx.pageId) {
        pending = true;
        continue;
      }
      try {
        await this.ensureRemote(file, ctx.pageId, spaceId);
      } catch (e: any) {
        console.warn(LOG, "upload failed", file.path, e?.message ?? e);
        new Notice(`Docmost: upload of "${file.name}" failed — ${e?.message ?? e}`);
      }
    }
    return pending;
  }

  // Does `md` reference a local file that is not on the server for ctx's
  // page yet? Cheap, synchronous (used before live-session edits).
  needsUpload(md: string, ctx: ResolveCtx): boolean {
    if (!this.enabled || !md) return false;
    const spaceId = this.ctxSpaceId(ctx);
    for (const target of collectTargets(md)) {
      const file = this.resolveLocal(target, ctx.sourcePath);
      if (!file || this.isNoteLike(file)) continue;
      const rec = this.state.files[file.path];
      if (!rec || !this.pickRemote(rec, ctx.pageId, spaceId)) return true;
    }
    return false;
  }

  // ---- converter resolver (markdown.ts) ---------------------------------------

  // Context of the conversion in progress (set by CollabSession / api.ts),
  // completed from the page mapping.
  private convCtx(): ResolveCtx {
    const c = getResolveContext();
    const ctx: ResolveCtx = { pageId: c.pageId, spaceId: c.spaceId, sourcePath: c.sourcePath };
    if (ctx.pageId && this.engine && (!ctx.sourcePath || !ctx.spaceId)) {
      const e = this.engine.findByPageId(ctx.pageId);
      if (e) {
        ctx.sourcePath = ctx.sourcePath ?? e.path;
        ctx.spaceId = ctx.spaceId ?? e.m.spaceId;
      }
    }
    return ctx;
  }

  // The markdown.ts LinkResolver backed by this manager. Installed globally
  // by SyncEngine.setAttachments.
  converterResolver(): ConverterLinkResolver {
    return {
      toLocal: (src, node) => {
        const f = parseFileUrl(src);
        // the src names the file; attachmentId may be stale (e.g. a node
        // whose src was swapped), so it only counts when the src has no id
        const id = (f?.id || (node.attrs?.attachmentId as string | undefined) || "").toLowerCase();
        if (id && EMBED_TYPES.has(node.type)) {
          const types = (this.state.nodeTypes ??= {});
          if (types[id] !== node.type) {
            types[id] = node.type;
            this.queue("save node type", () => this.save());
          }
        }
        return this.toLocal(src, node.attrs, this.convCtx());
      },
      toRemote: (target, guessed) => {
        const r = this.toRemote(target, this.convCtx());
        if (!r) return target;
        const seen = this.state.nodeTypes?.[String(r.attrs.attachmentId ?? "").toLowerCase()];
        const kind = (seen && EMBED_TYPES.has(seen) ? seen : guessed) as typeof guessed;
        const keep =
          kind === "attachment"
            ? ["attachmentId", "name", "mime", "size"]
            : kind === "pdf"
              ? ["attachmentId", "name", "size"]
              : ["attachmentId", "size"];
        const attrs: Record<string, any> = {};
        for (const k of keep) if (r.attrs[k] !== undefined) attrs[k] = r.attrs[k];
        return { src: r.src, attrs, type: kind };
      },
      // Page mentions <-> [[Title]] wikilinks. The title (the header shown
      // via the overlay) is the link text, not the uuid. The page that owns
      // a clean title gets the bare [[Title]] form; a title collision or a
      // title with wikilink-breaking characters falls back to [[uuid|Title]],
      // which still resolves to the right file and round-trips.
      pageToLink: (pageId, label) => {
        const eng = this.engine;
        if (!eng) return pageId;
        const title = eng.pageTitle(pageId) ?? label;
        if (title && eng.ownsTitle(pageId, title)) return title;
        return pageId;
      },
      linkToPage: (target) => {
        const eng = this.engine;
        const m = eng?.titleToPage(target);
        if (m) return { pageId: m.pageId, label: m.title, slugId: m.slugId };
        return UUID_RE.test(target.replace(/\.md$/i, ""))
          ? { pageId: target.replace(/\.md$/i, "") }
          : null;
      },
      hrefToLocal: (href) => {
        const f = parseFileUrl(href);
        if (!f || !this.sameServer(href)) return href;
        return this.toLocal(href, {}, this.convCtx());
      },
      hrefToRemote: (target) => {
        if (!this.enabled || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) return null;
        const r = this.toRemote(target, this.convCtx(), false);
        return r ? r.src : null;
      },
    };
  }

  install(): void {
    setConverterResolver(this.converterResolver());
  }

  private isNoteLike(f: TFile): boolean {
    return f.extension === "md";
  }

  // ---- LinkResolver (sync, for the Yjs converter) ---------------------------

  toLocal(src: string, attrs?: Record<string, any>, ctx?: ResolveCtx): string {
    if (!this.enabled) return src;
    const f = parseFileUrl(src);
    if (!f || !this.sameServer(src)) return src;
    // the src's id wins over a disagreeing (stale) attrs.attachmentId
    const id = f.id;
    const known = this.findByAttachmentId(id);
    if (known) {
      if (!(this.app.vault.getAbstractFileByPath(known.path) instanceof TFile)) {
        this.download(`redownload ${id}`, async () => {
          const p = await this.ensureLocal(id, f.fileName, ctx ?? {}, known.path);
          if (p) this.onResolved?.({ path: p, attachmentId: id });
        });
      }
      return encodeTarget(known.path);
    }
    const spaceId = this.ctxSpaceId(ctx);
    if (!spaceId) return src;
    const name = (attrs?.name as string | undefined) || f.fileName;
    const planned = this.planPath(spaceId, id, name);
    if (!planned) return src;
    // reserve the path so a second call returns the same answer
    this.state.files[planned] = this.state.files[planned] ?? {
      remotes: [{ attachmentId: id, pageId: ctx?.pageId, spaceId, fileName: name }],
    };
    this.download(`download ${id}`, async () => {
      const p = await this.ensureLocal(id, name, { ...ctx, spaceId }, planned);
      if (p) this.onResolved?.({ path: p, attachmentId: id });
    });
    return encodeTarget(planned);
  }

  toRemote(
    target: string,
    ctx?: ResolveCtx,
    uploadInBackground = true,
  ): { src: string; attrs: Record<string, any> } | null {
    if (!this.enabled) return null;
    const spaceId = this.ctxSpaceId(ctx);
    const file = this.resolveLocal(target, ctx?.sourcePath);
    let remote: AttachmentRemote | undefined;
    if (file) {
      const rec = this.state.files[file.path];
      remote = rec ? this.pickRemote(rec, ctx?.pageId, spaceId) : undefined;
      if (!remote) {
        const pageId = ctx?.pageId;
        if (pageId && uploadInBackground) {
          this.queue(`upload ${file.path}`, async () => {
            await this.ensureRemote(file, pageId, spaceId);
            this.onResolved?.({ path: file.path });
          });
        }
        return null;
      }
    } else {
      const r = this.recordForTarget(target, ctx?.sourcePath);
      remote = r ? this.pickRemote(r.rec, ctx?.pageId, spaceId) ?? r.rec.remotes[0] : undefined;
      if (!remote) return null;
    }
    return {
      src: this.srcOf(remote),
      attrs: {
        attachmentId: remote.attachmentId,
        name: remote.fileName,
        mime: remote.mimeType ?? mimeFor(remote.fileName),
        size: remote.fileSize,
        url: this.srcOf(remote),
      },
    };
  }

  // ---- vault events (non-md files) ----------------------------------------

  onLocalCreate(file: TFile): void {
    if (!this.enabled || file.extension === "md") return;
    const rec = this.state.files[file.path];
    if (rec?.deleted) rec.deleted = false;
    if (rec?.remotes.length) return;
    if (!this.spaceForPath(file.path) || this.isAttachmentPath(file.path)) return;
    this.scheduleUnreferencedCheck(file.path);
  }

  onLocalRename(file: TFile, oldPath: string): void {
    if (file.extension === "md") return;
    const t = this.pendingChecks.get(oldPath);
    if (t) {
      clearTimeout(t);
      this.pendingChecks.delete(oldPath);
    }
    if (this.state.files[oldPath]) {
      this.state.files[file.path] = this.state.files[oldPath];
      delete this.state.files[oldPath];
      void this.save();
      return;
    }
    if (t && this.spaceForPath(file.path) && !this.isAttachmentPath(file.path)) {
      this.scheduleUnreferencedCheck(file.path);
    }
  }

  // Folder rename/move (local or remote): re-key every record below it.
  renamePrefix(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return;
    let changed = false;
    for (const key of Object.keys(this.state.files)) {
      if (key.startsWith(oldPath + "/")) {
        this.state.files[newPath + key.slice(oldPath.length)] = this.state.files[key];
        delete this.state.files[key];
        changed = true;
      }
    }
    if (changed) void this.save();
  }

  onLocalDelete(path: string): void {
    const t = this.pendingChecks.get(path);
    if (t) {
      clearTimeout(t);
      this.pendingChecks.delete(path);
    }
    const rec = this.state.files[path];
    if (!rec) return;
    if (!rec.remotes.length) delete this.state.files[path];
    else rec.deleted = true;
    void this.save();
  }

  // Bytes changed: server copies are stale. Re-push referencing notes so
  // they point at a fresh upload.
  async onLocalModify(file: TFile): Promise<void> {
    if (!this.enabled || file.extension === "md") return;
    const rec = this.state.files[file.path];
    if (!rec?.remotes.length || !this.engine) return;
    rec.remotes = [];
    await this.save();
    for (const note of await this.notesReferencing(file)) {
      const s = this.engine.spaceForFile(note.path, this.settings.spaces);
      if (!s || !this.engine.getMapping(note.path)) continue;
      try {
        await this.engine.pushFile(note, s.spaceId, s.folder);
      } catch (e: any) {
        console.warn(LOG, "re-push after modify failed", note.path, e?.message ?? e);
      }
    }
  }

  private async notesReferencing(file: TFile): Promise<TFile[]> {
    const out: TFile[] = [];
    const mc: any = (this.app as any).metadataCache;
    const resolved: Record<string, Record<string, number>> | undefined = mc?.resolvedLinks;
    if (resolved) {
      for (const [src, links] of Object.entries(resolved)) {
        if (links[file.path]) {
          const f = this.app.vault.getAbstractFileByPath(src);
          if (f instanceof TFile) out.push(f);
        }
      }
      if (out.length) return out;
    }
    const needles = [file.name, encodeURIComponent(file.name), encodeTarget(file.name)];
    for (const md of this.app.vault.getMarkdownFiles()) {
      if (this.isAttachmentPath(md.path)) continue;
      let text: string;
      try {
        text = await this.app.vault.cachedRead(md);
      } catch {
        continue;
      }
      if (needles.some((n) => text.includes(n)) && this.referencesFile(text, md.path, file)) out.push(md);
    }
    return out;
  }

  private scheduleUnreferencedCheck(path: string): void {
    const prev = this.pendingChecks.get(path);
    if (prev) clearTimeout(prev);
    const delay = Math.max(0, this.settings.unreferencedDelayMs ?? 4000);
    const t = setTimeout(() => {
      this.pendingChecks.delete(path);
      this.queue(`unreferenced ${path}`, () => this.handleUnreferenced(path));
    }, delay);
    this.pendingChecks.set(path, t);
  }

  // Wait until scheduled unreferenced-file checks have run (tests).
  async settleChecks(): Promise<void> {
    while (this.pendingChecks.size) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await this.flush();
  }

  // A file dropped into a space folder that no note links to: attach it to
  // the nearest folder-page (or the space's "Files" page at the root) and
  // append a native attachment/image node, so Docmost users can see it.
  private async handleUnreferenced(path: string): Promise<void> {
    if (!this.engine) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension === "md") return;
    if (this.state.files[path]?.remotes.length) return;
    const space = this.spaceForPath(path);
    if (!space || this.isAttachmentPath(path)) return;
    // a real reference exists → that note's push uploads it
    if ((await this.notesReferencing(file)).length) return;

    const spaceFolder = normalizePath(space.folder).replace(/\/+$/, "");
    let holder: string | null = null;
    for (let d = dirOf(path); d && d.toLowerCase() !== spaceFolder.toLowerCase(); d = dirOf(d)) {
      const m = this.engine.getMapping(d);
      if (m) {
        holder = m.pageId;
        break;
      }
    }
    if (!holder) holder = await this.ensureFilesPage(space);
    const remote = await this.ensureRemote(file, holder, space.spaceId);
    const src = this.srcOf(remote);
    const snippet = isImageName(remote.fileName)
      ? `![${remote.fileName.replace(/\.[^.]+$/, "")}](${src})`
      : `<div data-type="attachment" data-attachment-url="${escAttr(src)}" data-attachment-name="${escAttr(remote.fileName)}" data-attachment-mime="${escAttr(remote.mimeType ?? mimeFor(remote.fileName))}"${
          remote.fileSize ? ` data-attachment-size="${remote.fileSize}"` : ""
        } data-attachment-id="${remote.attachmentId}"></div>`;
    await this.host.api().appendPageMarkdown(holder, snippet);
    // refresh the holder's local note (if any and clean) so it links the file
    try {
      await this.engine.applyRemoteContent(holder);
    } catch {}
    new Notice(`Docmost: attached "${file.name}" to its page on the server`);
  }

  private referencesFile(text: string, sourcePath: string, file: TFile): boolean {
    const WIKI = /!?\[\[([^\]|\n]+?)(?:\|[^\]\n]*)?\]\]/g;
    const MDLINK = /!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
    for (const m of text.matchAll(WIKI)) if (this.resolveLocal(m[1], sourcePath)?.path === file.path) return true;
    for (const m of text.matchAll(MDLINK)) if (this.resolveLocal(m[1], sourcePath)?.path === file.path) return true;
    return false;
  }

  private async ensureFilesPage(space: SpaceMapping): Promise<string> {
    const api = this.host.api();
    const known = this.state.filesPages[space.spaceId];
    if (known) {
      try {
        await api.getPageMarkdown(known);
        return known;
      } catch (e: any) {
        // only a definite "gone" drops the record; a transient failure
        // (network, 5xx) must not create a second "Files" page
        if (!/-> (403|404)\b/.test(String(e?.message ?? e))) throw e;
        delete this.state.filesPages[space.spaceId];
        await this.save();
      }
    }
    const title = this.settings.unreferencedPageTitle || "Files";
    // another device (or a lost state file) may have created it already
    const existing = (await api.sidebarPages(space.spaceId)).find((p) => !p.parentPageId && p.title === title);
    if (existing && existing.id !== known) {
      this.state.filesPages[space.spaceId] = existing.id;
      await this.save();
      return existing.id;
    }
    const p = await api.createPage({ spaceId: space.spaceId, title, content: "" });
    this.state.filesPages[space.spaceId] = p.id;
    await this.save();
    try {
      await this.engine?.applyRemoteAdd(space.spaceId, { parentId: null, data: p });
    } catch {}
    return p.id;
  }
}
