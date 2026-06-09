// Node-compatible mirror of src/api.ts (no `obsidian` import).
// Only the endpoints needed by the test runner are implemented.

function unwrapList<T>(r: any): T[] {
  if (Array.isArray(r)) return r;
  if (Array.isArray(r?.items)) return r.items;
  if (Array.isArray(r?.data)) return r.data;
  if (Array.isArray(r?.data?.items)) return r.data.items;
  return [];
}

function unwrapItem<T>(r: any): T {
  if (r && typeof r === "object" && "data" in r && r.data && typeof r.data === "object" && !Array.isArray(r.data)) {
    return r.data as T;
  }
  return r as T;
}

export class TestApi {
  serverUrl: string;
  token: string;

  constructor(serverUrl: string, token = "") {
    this.serverUrl = serverUrl.replace(/\/+$/, "");
    this.token = token;
  }

  private base(): string {
    return `${this.serverUrl}/api`;
  }

  private async req<T = any>(path: string, body?: unknown, method: "POST" | "GET" = "POST"): Promise<T> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
      headers["Cookie"] = `authToken=${this.token}`;
    }
    const url = `${this.base()}${path}`;
    console.log(`[API] ${method} ${path} -> ${JSON.stringify(body)}`);
    const res = await fetch(url, {
      method,
      headers,
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }

  async listSpaces(): Promise<Array<{ id: string; name: string }>> {
    const r = await this.req<any>("/spaces", { page: 1, limit: 100 });
    return unwrapList(r);
  }

  async sidebarPages(spaceId: string, pageId?: string): Promise<Array<{ id: string; title: string; parentPageId?: string | null }>> {
    // Cursor-paginated server-side; `page` numbers are ignored.
    const out: any[] = [];
    let cursor: string | undefined;
    let guard = 0;
    while (true) {
      const body: Record<string, unknown> = { spaceId, limit: 100 };
      if (pageId) body.pageId = pageId;
      if (cursor) body.cursor = cursor;
      const r = await this.req<any>("/pages/sidebar-pages", body);
      const batch = unwrapList<any>(r);
      out.push(...batch);
      const meta = r?.meta ?? r?.data?.meta;
      const next: string | undefined = meta?.nextCursor ?? undefined;
      if (!meta?.hasNextPage || !next || next === cursor || batch.length === 0) break;
      cursor = next;
      if (++guard > 100) break;
    }
    return out;
  }

  async getPageMarkdown(pageId: string): Promise<{ id: string; title: string; content: string }> {
    const r = await this.req<any>("/pages/info", { pageId, format: "markdown" });
    const p = unwrapItem<any>(r);
    return { ...p, content: typeof p.content === "string" ? p.content : "" };
  }

  async updatePageMarkdown(pageId: string, content: string): Promise<any> {
    const r = await this.req<any>("/pages/update", {
      pageId,
      content,
      format: "markdown",
      operation: "replace",
    });
    return unwrapItem(r);
  }

  async updatePageTitle(pageId: string, title: string): Promise<any> {
    const r = await this.req<any>("/pages/update", { pageId, title });
    return unwrapItem(r);
  }

  async collabToken(): Promise<string> {
    const r = await this.req<any>("/auth/collab-token");
    return unwrapItem<{ token: string }>(r).token;
  }
}
