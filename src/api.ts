import { requestUrl, RequestUrlParam } from "obsidian";
import { Page, Space } from "./types";
import { markdownToPmDoc, pmDocToMarkdown, withResolveContext, ResolveContext } from "./markdown";

type Paginated<T> =
  | T[]
  | { items: T[] }
  | { data: T[] | { items: T[] } }
  | Record<string, unknown>;

function unwrapList<T>(r: Paginated<T>): T[] {
  if (Array.isArray(r)) return r;
  const obj = r as any;
  if (Array.isArray(obj?.items)) return obj.items;
  if (Array.isArray(obj?.data)) return obj.data;
  if (Array.isArray(obj?.data?.items)) return obj.data.items;
  return [];
}

function unwrapItem<T>(r: any): T {
  if (r && typeof r === "object" && "data" in r && r.data && typeof r.data === "object" && !Array.isArray(r.data)) {
    return r.data as T;
  }
  return r as T;
}

const LOG = "[docmost-api]";

export class DocmostApi {
  serverUrl: string;
  token: string;

  constructor(serverUrl: string, token = "") {
    this.serverUrl = serverUrl.replace(/\/+$/, "");
    this.token = token;
  }

  private base(): string {
    return `${this.serverUrl}/api`;
  }

  private async request<T = any>(
    path: string,
    body?: unknown,
    method: "POST" | "GET" = "POST",
  ): Promise<T> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
      headers["Cookie"] = `authToken=${this.token}`;
    }
    const url = `${this.base()}${path}`;
    const payload = method === "POST" ? (body ?? {}) : body;
    const params: RequestUrlParam = {
      url,
      method,
      headers,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      throw: false,
    };
    const res = await requestUrl(params);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        `Docmost ${method} ${path} -> ${res.status}: ${res.text?.slice(0, 200)}`,
      );
    }
    if (path === "/auth/login") {
      const h: any = res.headers || {};
      const setCookie = h["set-cookie"] ?? h["Set-Cookie"];
      const cookies: string[] = Array.isArray(setCookie)
        ? setCookie
        : typeof setCookie === "string"
        ? [setCookie]
        : [];
      for (const c of cookies) {
        const m = c.match(/authToken=([^;]+)/);
        if (m) {
          this.token = decodeURIComponent(m[1]);
          break;
        }
      }
    }
    let parsed: any;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      parsed = res.text;
    }
    return parsed as T;
  }

  async login(email: string, password: string): Promise<void> {
    await this.request("/auth/login", { email, password });
    if (!this.token) throw new Error("Login succeeded but no authToken cookie was returned");
  }

  async testCookieOnly(): Promise<{ ok: boolean; status: number; body: string }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      Cookie: `authToken=${this.token}`,
    };
    const res = await requestUrl({
      url: `${this.base()}/users/me`,
      method: "POST",
      headers,
      body: JSON.stringify({}),
      throw: false,
    });
    return { ok: res.status >= 200 && res.status < 300, status: res.status, body: res.text?.slice(0, 300) ?? "" };
  }

  async collabToken(): Promise<string> {
    const r = await this.request<{ token: string } | { data: { token: string } }>("/auth/collab-token");
    return unwrapItem<{ token: string }>(r).token;
  }

  async listSpaces(): Promise<Space[]> {
    const r = await this.request<Paginated<Space>>("/spaces", {
      page: 1,
      limit: 100,
    });
    const items = unwrapList<Space>(r);
    return items;
  }

  async sidebarPages(spaceId: string, pageId?: string): Promise<Page[]> {
    // The server paginates this endpoint by CURSOR — a `page` number is
    // accepted but ignored, so page-based looping returns the first slice
    // forever. Follow meta.nextCursor instead.
    const items: Page[] = [];
    const limit = 100;
    let cursor: string | undefined;
    let guard = 0;
    while (true) {
      const body: Record<string, unknown> = { spaceId, limit };
      if (pageId) body.pageId = pageId;
      if (cursor) body.cursor = cursor;
      const r = await this.request<any>("/pages/sidebar-pages", body);
      const batch = unwrapList<Page>(r);
      items.push(...batch);
      const meta = r?.meta ?? r?.data?.meta;
      const next: string | undefined = meta?.nextCursor ?? undefined;
      if (!meta?.hasNextPage || !next || next === cursor || batch.length === 0) break;
      cursor = next;
      if (++guard > 100) break;
    }
    return items;
  }

  // Most-recently-updated pages in a space — the cheap poll primitive
  // (one request per space) behind SyncEngine.pollSpaces.
  async recentPages(spaceId: string, limit = 50): Promise<Page[]> {
    const r = await this.request<any>("/pages/recent", { spaceId, page: 1, limit });
    return unwrapList<Page>(r);
  }

  // Content travels as native ProseMirror JSON and is converted with the
  // same converter as the live (Yjs) path, so a REST pull and a live session
  // always produce identical markdown (the server's own markdown export
  // differs: ":::callout" blocks, no ==highlight==, etc.).
  async getPageMarkdown(pageId: string): Promise<Page & { content: string }> {
    const r = await this.request<any>("/pages/info", { pageId, format: "json" });
    const page = unwrapItem<Page & { content?: any }>(r);
    let content = "";
    if (typeof page.content === "string") content = page.content;
    else if (page.content && typeof page.content === "object") {
      const doc = page.content;
      content = withResolveContext({ pageId, spaceId: (page as any).spaceId }, () => pmDocToMarkdown(doc));
    }
    return { ...page, content } as Page & { content: string };
  }

  async createPage(opts: {
    spaceId: string;
    title: string;
    content?: string;
    parentPageId?: string;
    sourcePath?: string;
  }): Promise<Page> {
    const content = opts.content;
    const r = await this.request<any>("/pages/create", {
      spaceId: opts.spaceId,
      title: opts.title,
      parentPageId: opts.parentPageId,
      ...(content
        ? {
            content: withResolveContext({ spaceId: opts.spaceId, sourcePath: opts.sourcePath }, () =>
              markdownToPmDoc(content),
            ),
            format: "json",
          }
        : {}),
    });
    return unwrapItem<Page>(r);
  }

  async updatePageTitle(pageId: string, title: string): Promise<Page> {
    const r = await this.request<any>("/pages/update", { pageId, title });
    return unwrapItem<Page>(r);
  }

  async movePage(pageId: string, position: string, parentPageId: string | null): Promise<Page> {
    const body: Record<string, unknown> = { pageId, position };
    body.parentPageId = parentPageId;
    const r = await this.request<any>("/pages/move", body);
    return unwrapItem<Page>(r);
  }

  async movePageToSpace(pageId: string, spaceId: string): Promise<Page> {
    const r = await this.request<any>("/pages/move-to-space", { pageId, spaceId });
    return unwrapItem<Page>(r);
  }

  async updatePageMarkdown(
    pageId: string,
    content: string,
    title?: string,
    ctx: Omit<ResolveContext, "pageId"> = {},
  ): Promise<Page> {
    const r = await this.request<any>("/pages/update", {
      pageId,
      title,
      content: withResolveContext({ ...ctx, pageId }, () => markdownToPmDoc(content)),
      format: "json",
      operation: "replace",
    });
    return unwrapItem<Page>(r);
  }

  async deletePage(pageId: string): Promise<void> {
    await this.request("/pages/delete", { pageId });
  }

  async appendPageMarkdown(pageId: string, content: string): Promise<Page> {
    const r = await this.request<any>("/pages/update", {
      pageId,
      content,
      format: "markdown",
      operation: "append",
    });
    return unwrapItem<Page>(r);
  }

  // ---- attachments -------------------------------------------------------

  private authHeaders(): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.token) {
      h["Authorization"] = `Bearer ${this.token}`;
      h["Cookie"] = `authToken=${this.token}`;
    }
    return h;
  }

  // Multipart upload to POST /api/files/upload. requestUrl has no FormData
  // support, so the body is assembled by hand (binary-safe).
  async uploadFile(
    pageId: string,
    fileName: string,
    data: ArrayBuffer,
    mimeType = "application/octet-stream",
  ): Promise<AttachmentInfo> {
    const boundary = "----docmostsync" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const enc = new TextEncoder();
    const safeName = fileName.replace(/["\r\n]/g, "_");
    const parts: Uint8Array[] = [
      enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="pageId"\r\n\r\n${pageId}\r\n`),
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
      ),
      new Uint8Array(data),
      enc.encode(`\r\n--${boundary}--\r\n`),
    ];
    const total = parts.reduce((n, p) => n + p.byteLength, 0);
    const body = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      body.set(p, off);
      off += p.byteLength;
    }
    const contentType = `multipart/form-data; boundary=${boundary}`;
    const res = await requestUrl({
      url: `${this.base()}/files/upload`,
      method: "POST",
      headers: { ...this.authHeaders(), "Content-Type": contentType, Accept: "application/json" },
      contentType,
      body: body.buffer,
      throw: false,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Docmost POST /files/upload -> ${res.status}: ${res.text?.slice(0, 200)}`);
    }
    return unwrapItem<AttachmentInfo>(JSON.parse(res.text));
  }

  // GET a file by its server URL ("/api/files/<id>/<name>" or absolute).
  async downloadFile(src: string): Promise<ArrayBuffer> {
    const url = /^https?:\/\//i.test(src) ? src : `${this.serverUrl}${src.startsWith("/") ? "" : "/"}${src}`;
    const res = await requestUrl({ url, method: "GET", headers: this.authHeaders(), throw: false });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Docmost GET ${src} -> ${res.status}`);
    }
    return res.arrayBuffer;
  }

  async fileInfo(attachmentId: string): Promise<AttachmentInfo> {
    const r = await this.request<any>("/files/info", { attachmentId });
    return unwrapItem<AttachmentInfo>(r);
  }
}

export interface AttachmentInfo {
  id: string;
  fileName: string;
  fileSize?: number;
  fileExt?: string;
  mimeType?: string;
  pageId?: string;
  spaceId?: string;
}
