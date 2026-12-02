// Node-side mock of the `obsidian` module — just enough surface for
// src/api.ts and src/sync.ts to run under tsx against a live server.
// The vault is an in-memory tree; every mutation fires the same events
// Obsidian would so main.ts-style handlers can be exercised too.

export function normalizePath(p: string): string {
  let s = (p ?? "").replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  s = s.replace(/^\//, "").replace(/\/$/, "");
  return s;
}

export class Notice {
  static log: string[] = [];
  constructor(msg?: string | DocumentFragment, _timeout?: number) {
    const text = String(msg ?? "");
    Notice.log.push(text);
    if (process.env.VERBOSE) console.log(`  [notice] ${text}`);
  }
}

// ---- requestUrl over fetch -------------------------------------------------

export interface RequestUrlParam {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  throw?: boolean;
  contentType?: string;
}

export interface RequestUrlResponse {
  status: number;
  headers: Record<string, string | string[]>;
  text: string;
  json: any;
  arrayBuffer: ArrayBuffer;
}

export async function requestUrl(params: RequestUrlParam): Promise<RequestUrlResponse> {
  const res = await fetch(params.url, {
    method: params.method ?? "GET",
    headers: params.headers,
    body: params.body as any,
  });
  const arrayBuffer = await res.arrayBuffer();
  const text = new TextDecoder().decode(arrayBuffer);
  const headers: Record<string, string | string[]> = {};
  res.headers.forEach((v, k) => (headers[k] = v));
  const setCookie = (res.headers as any).getSetCookie?.() as string[] | undefined;
  if (setCookie?.length) headers["set-cookie"] = setCookie;
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (params.throw !== false && (res.status < 200 || res.status >= 300)) {
    throw new Error(`Request failed, status ${res.status}`);
  }
  return { status: res.status, headers, text, json, arrayBuffer };
}

// ---- vault tree ------------------------------------------------------------

export class TAbstractFile {
  constructor(public vault: Vault, public path: string) {}
  get name(): string {
    return this.path.split("/").pop() ?? "";
  }
  get parent(): TFolder | null {
    const i = this.path.lastIndexOf("/");
    const dir = i < 0 ? "" : this.path.slice(0, i);
    const f = this.vault.getAbstractFileByPath(dir);
    return f instanceof TFolder ? f : null;
  }
}

export class TFile extends TAbstractFile {
  get basename(): string {
    return this.name.replace(/\.[^.]+$/, "");
  }
  get extension(): string {
    const m = this.name.match(/\.([^.]+)$/);
    return m ? m[1] : "";
  }
}

export class TFolder extends TAbstractFile {
  get children(): TAbstractFile[] {
    return this.vault._childrenOf(this.path);
  }
  isRoot(): boolean {
    return this.path === "" || this.path === "/";
  }
}

type VaultEvent = "create" | "modify" | "delete" | "rename";
type Handler = (...args: any[]) => void;

export class Vault {
  // path -> content: string for text, ArrayBuffer for binary files. Typed
  // loosely so existing suites can keep calling string methods on .get().
  files = new Map<string, any>();
  folders = new Set<string>(); // folder paths (no trailing slash)
  private handlers = new Map<VaultEvent, Set<Handler>>();
  adapter = {
    read: async (path: string): Promise<string> => {
      const p = normalizePath(path);
      if (!this.files.has(p)) throw new Error(`ENOENT: ${p}`);
      const v = this.files.get(p)!;
      return typeof v === "string" ? v : new TextDecoder().decode(v);
    },
    readBinary: async (path: string): Promise<ArrayBuffer> => {
      const p = normalizePath(path);
      if (!this.files.has(p)) throw new Error(`ENOENT: ${p}`);
      return toBuffer(this.files.get(p)!);
    },
    write: async (path: string, content: string): Promise<void> => {
      const p = normalizePath(path);
      const existed = this.files.has(p);
      this._mkdirp(dirOf(p));
      this.files.set(p, content);
      this.emit(existed ? "modify" : "create", this.getAbstractFileByPath(p));
    },
    exists: async (path: string): Promise<boolean> => {
      const p = normalizePath(path);
      return p === "" || this.files.has(p) || this.folders.has(p);
    },
    mkdir: async (path: string): Promise<void> => {
      this._mkdirp(normalizePath(path));
    },
  };

  on(name: VaultEvent, cb: Handler): { name: VaultEvent; cb: Handler } {
    if (!this.handlers.has(name)) this.handlers.set(name, new Set());
    this.handlers.get(name)!.add(cb);
    return { name, cb };
  }
  off(name: VaultEvent, cb: Handler): void {
    this.handlers.get(name)?.delete(cb);
  }
  private emit(name: VaultEvent, ...args: any[]): void {
    for (const cb of this.handlers.get(name) ?? []) cb(...args);
  }

  _mkdirp(path: string): void {
    const p = normalizePath(path);
    if (!p) return;
    const parts = p.split("/");
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.folders.has(cur) && !this.files.has(cur)) {
        this.folders.add(cur);
        this.emit("create", this.getAbstractFileByPath(cur));
      }
    }
  }

  _childrenOf(path: string): TAbstractFile[] {
    const p = normalizePath(path);
    const prefix = p ? p + "/" : "";
    const out: TAbstractFile[] = [];
    const seen = new Set<string>();
    const direct = (full: string) => {
      if (!full.startsWith(prefix) || full === p) return null;
      const rest = full.slice(prefix.length);
      const head = rest.split("/")[0];
      return prefix + head;
    };
    for (const f of [...this.folders, ...this.files.keys()]) {
      const c = direct(f);
      if (c && !seen.has(c)) {
        seen.add(c);
        out.push(this.getAbstractFileByPath(c)!);
      }
    }
    return out;
  }

  getRoot(): TFolder {
    return new TFolder(this, "");
  }

  getAbstractFileByPath(path: string): TAbstractFile | null {
    const p = normalizePath(path);
    if (p === "") return this.getRoot();
    if (this.files.has(p)) return new TFile(this, p);
    if (this.folders.has(p)) return new TFolder(this, p);
    return null;
  }

  getFiles(): TFile[] {
    return [...this.files.keys()].map((p) => new TFile(this, p));
  }

  async readBinary(file: TFile): Promise<ArrayBuffer> {
    return this.adapter.readBinary(file.path);
  }

  async createBinary(path: string, data: ArrayBuffer): Promise<TFile> {
    const p = normalizePath(path);
    if (this.files.has(p)) throw new Error(`File already exists: ${p}`);
    this._mkdirp(dirOf(p));
    this.files.set(p, data.slice(0));
    const f = new TFile(this, p);
    this.emit("create", f);
    return f;
  }

  async modifyBinary(file: TFile, data: ArrayBuffer): Promise<void> {
    if (!this.files.has(file.path)) throw new Error(`ENOENT: ${file.path}`);
    this.files.set(file.path, data.slice(0));
    this.emit("modify", file);
  }

  getMarkdownFiles(): TFile[] {
    return [...this.files.keys()]
      .filter((p) => p.endsWith(".md"))
      .map((p) => new TFile(this, p));
  }

  async read(file: TFile): Promise<string> {
    return this.adapter.read(file.path);
  }
  async cachedRead(file: TFile): Promise<string> {
    return this.adapter.read(file.path);
  }

  async create(path: string, content: string): Promise<TFile> {
    const p = normalizePath(path);
    if (this.files.has(p)) throw new Error(`File already exists: ${p}`);
    this._mkdirp(dirOf(p));
    this.files.set(p, content);
    const f = new TFile(this, p);
    this.emit("create", f);
    return f;
  }

  async createFolder(path: string): Promise<TFolder> {
    this._mkdirp(normalizePath(path));
    return this.getAbstractFileByPath(normalizePath(path)) as TFolder;
  }

  async modify(file: TFile, content: string): Promise<void> {
    if (!this.files.has(file.path)) throw new Error(`ENOENT: ${file.path}`);
    this.files.set(file.path, content);
    this.emit("modify", file);
  }

  async delete(file: TAbstractFile, _force = false): Promise<void> {
    this._deletePath(file.path);
  }
  async trash(file: TAbstractFile, _system = false): Promise<void> {
    this._deletePath(file.path);
  }

  _deletePath(path: string): void {
    const p = normalizePath(path);
    if (this.files.has(p)) {
      this.files.delete(p);
      this.emit("delete", new TFile(this, p));
      return;
    }
    if (this.folders.has(p)) {
      // depth-first: children first, like Obsidian's recursive delete
      for (const child of this._childrenOf(p)) this._deletePath(child.path);
      this.folders.delete(p);
      this.emit("delete", new TFolder(this, p));
    }
  }

  _rename(oldPath: string, newPath: string): void {
    const o = normalizePath(oldPath);
    const n = normalizePath(newPath);
    if (this.files.has(o)) {
      if (this.files.has(n)) throw new Error(`Destination exists: ${n}`);
      this._mkdirp(dirOf(n));
      this.files.set(n, this.files.get(o)!);
      this.files.delete(o);
      this.emit("rename", new TFile(this, n), o);
      return;
    }
    if (this.folders.has(o)) {
      this._mkdirp(dirOf(n));
      this.folders.delete(o);
      this.folders.add(n);
      // rekey descendants, firing child rename events like Obsidian does
      const prefix = o + "/";
      for (const f of [...this.folders]) {
        if (f.startsWith(prefix)) {
          this.folders.delete(f);
          this.folders.add(n + f.slice(o.length));
        }
      }
      const moves: Array<[string, string]> = [];
      for (const f of [...this.files.keys()]) {
        if (f.startsWith(prefix)) moves.push([f, n + f.slice(o.length)]);
      }
      for (const [from, to] of moves) {
        this.files.set(to, this.files.get(from)!);
        this.files.delete(from);
      }
      this.emit("rename", new TFolder(this, n), o);
      for (const [from, to] of moves) this.emit("rename", new TFile(this, to), from);
      return;
    }
    throw new Error(`ENOENT: ${o}`);
  }
}

export class App {
  vault = new Vault();
  fileManager = {
    renameFile: async (file: TAbstractFile, newPath: string): Promise<void> => {
      this.vault._rename(file.path, newPath);
    },
  };
  workspace = {
    getActiveFile: (): TFile | null => null,
    getActiveViewOfType: (_t: any): any => null,
    on: (_n: string, _cb: Handler): any => ({}),
    onLayoutReady: (cb: () => void): void => void cb(),
    iterateAllLeaves: (_cb: (leaf: any) => void): void => {},
  };
}

function toBuffer(v: string | ArrayBuffer): ArrayBuffer {
  if (typeof v !== "string") return v.slice(0);
  const u = new TextEncoder().encode(v);
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
}

function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

// Stubs referenced by settings.ts / main.ts (not exercised in node tests)
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class FuzzySuggestModal {}
export class MarkdownView {}
export class Modal {}
