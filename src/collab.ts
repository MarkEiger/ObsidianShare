import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
} from "@hocuspocus/provider";
import * as Y from "yjs";

export type CollabStatus = "disconnected" | "connecting" | "connected" | "error";

export interface CollabSessionEvents {
  onRemoteMarkdown: (md: string) => void;
  onStatus: (status: CollabStatus) => void;
}

const FIELD = "default";
const LOG = "[docmost-collab]";

export class CollabClient {
  private socket: HocuspocusProviderWebsocket | null = null;
  private sessions = new Map<string, CollabSession>();

  constructor(
    private collabUrl: string,
    private getToken: () => Promise<string>,
  ) {
    console.log(LOG, "CollabClient created url=", collabUrl);
  }

  private async ensureSocket(): Promise<HocuspocusProviderWebsocket> {
    if (!this.socket) {
      console.log(LOG, "creating websocket to", this.collabUrl);
      this.socket = new HocuspocusProviderWebsocket({ url: this.collabUrl });
    }
    return this.socket;
  }

  async open(pageId: string, events: CollabSessionEvents): Promise<CollabSession> {
    const existing = this.sessions.get(pageId);
    if (existing) {
      console.log(LOG, "reusing session for", pageId);
      return existing;
    }
    const socket = await this.ensureSocket();
    const token = await this.getToken();
    console.log(LOG, "opening session pageId=", pageId, "tokenLen=", token.length);
    const session = new CollabSession(pageId, socket, token, events, () =>
      this.sessions.delete(pageId),
    );
    this.sessions.set(pageId, session);
    return session;
  }

  get(pageId: string): CollabSession | undefined {
    return this.sessions.get(pageId);
  }

  async closeAll(): Promise<void> {
    console.log(LOG, "closeAll, count=", this.sessions.size);
    for (const s of [...this.sessions.values()]) s.close();
    this.sessions.clear();
    this.socket?.destroy();
    this.socket = null;
  }
}

export class CollabSession {
  readonly doc: Y.Doc;
  readonly fragment: Y.XmlFragment;
  readonly documentName: string;
  private provider: HocuspocusProvider;
  private suppressEmit = false;
  private lastEmittedMd = "";
  private synced = false;
  private pendingSeed: string | null = null;

  constructor(
    public pageId: string,
    socket: HocuspocusProviderWebsocket,
    token: string,
    private events: CollabSessionEvents,
    private onClose: () => void,
  ) {
    this.documentName = `page.${pageId}`;
    console.log(LOG, "CollabSession ctor pageId=", pageId, "documentName=", this.documentName);
    this.doc = new Y.Doc();
    this.fragment = this.doc.getXmlFragment(FIELD);

    // hot-path logging removed for latency; re-enable for deep debug:
    // this.doc.on("update", (u, o) => console.log(LOG, "update", u.byteLength, o === this.provider ? "REMOTE" : "LOCAL"));

    this.provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: this.documentName,
      document: this.doc,
      token,
      onStatus: ({ status }) => {
        console.log(LOG, pageId, "status=", status);
        const map: Record<WebSocketStatus | string, CollabStatus> = {
          connected: "connected",
          connecting: "connecting",
          disconnected: "disconnected",
        };
        try {
          events.onStatus(map[status] ?? "disconnected");
        } catch (e) {
          console.error(LOG, pageId, "onStatus handler threw", e);
        }
      },
      onSynced: ({ state }) => {
        this.synced = true;
        const md = fragmentToMarkdown(this.fragment);
        console.log(
          LOG,
          pageId,
          "onSynced state=",
          state,
          "fragLen=",
          this.fragment.length,
          "mdLen=",
          md.length,
          "preview=",
          md.slice(0, 80),
        );
        if (this.pendingSeed !== null) {
          const seed = this.pendingSeed;
          this.pendingSeed = null;
          if (md.length === 0 && seed.length > 0) {
            console.log(LOG, pageId, "applying pendingSeed len=", seed.length);
            this.setMarkdown(seed);
          } else {
            console.log(LOG, pageId, "pendingSeed dropped (remote has content)");
            this.events.onRemoteMarkdown(md);
            this.lastEmittedMd = md;
          }
        } else if (md.length > 0) {
          this.events.onRemoteMarkdown(md);
          this.lastEmittedMd = md;
        }
      },
      onAuthenticated: () => console.log(LOG, pageId, "authenticated"),
      onAuthenticationFailed: (err) => {
        console.error(LOG, pageId, "auth failed", err);
        events.onStatus("error");
      },
      onClose: ({ event }) =>
        console.log(LOG, pageId, "ws close", event?.code, event?.reason),
      onDisconnect: () => console.log(LOG, pageId, "disconnect"),
    });

    this.fragment.observeDeep(() => {
      if (this.suppressEmit) return;
      const md = fragmentToMarkdown(this.fragment);
      if (md === this.lastEmittedMd) return;
      this.lastEmittedMd = md;
      this.events.onRemoteMarkdown(md);
    });
  }

  setMarkdown(md: string): void {
    const t = this.ensureSinglePara();
    const current = t.toString();
    if (current === md) return;

    let i = 0;
    const min = Math.min(current.length, md.length);
    while (i < min && current.charCodeAt(i) === md.charCodeAt(i)) i++;
    let j = 0;
    while (
      j < current.length - i &&
      j < md.length - i &&
      current.charCodeAt(current.length - 1 - j) ===
        md.charCodeAt(md.length - 1 - j)
    )
      j++;
    const delLen = current.length - i - j;
    const ins = md.substring(i, md.length - j);
    if (delLen === 0 && ins.length === 0) return;

    this.suppressEmit = true;
    this.lastEmittedMd = md;
    try {
      this.doc.transact(() => {
        if (delLen > 0) t.delete(i, delLen);
        if (ins.length > 0) t.insert(i, ins);
      });
    } finally {
      this.suppressEmit = false;
    }
  }

  private ensureSinglePara(): Y.XmlText {
    let para: Y.XmlElement | null = null;
    if (this.fragment.length === 0) {
      this.doc.transact(() => {
        const p = new Y.XmlElement("paragraph");
        const t = new Y.XmlText();
        p.insert(0, [t]);
        this.fragment.insert(0, [p]);
      });
      para = this.fragment.get(0) as Y.XmlElement;
    } else {
      const first = this.fragment.get(0);
      if (first instanceof Y.XmlElement && first.nodeName === "paragraph" && this.fragment.length === 1) {
        para = first;
      } else {
        const flat = fragmentToMarkdown(this.fragment);
        this.doc.transact(() => {
          this.fragment.delete(0, this.fragment.length);
          const p = new Y.XmlElement("paragraph");
          const t = new Y.XmlText();
          if (flat.length) t.insert(0, flat);
          p.insert(0, [t]);
          this.fragment.insert(0, [p]);
        });
        para = this.fragment.get(0) as Y.XmlElement;
      }
    }
    let t = para!.get(0);
    if (!(t instanceof Y.XmlText)) {
      const fresh = new Y.XmlText();
      this.doc.transact(() => {
        if (para!.length > 0) para!.delete(0, para!.length);
        para!.insert(0, [fresh]);
      });
      t = fresh;
    }
    return t as Y.XmlText;
  }

  getMarkdown(): string {
    return fragmentToMarkdown(this.fragment);
  }

  seedIfEmpty(md: string): void {
    if (!this.synced) {
      console.log(LOG, this.pageId, "seedIfEmpty queued len=", md.length);
      this.pendingSeed = md;
      return;
    }
    const have = fragmentToMarkdown(this.fragment);
    if (have.length === 0 && md.length > 0) {
      console.log(LOG, this.pageId, "seedIfEmpty applying immediately len=", md.length);
      this.setMarkdown(md);
    } else {
      console.log(LOG, this.pageId, "seedIfEmpty skipped (have len=", have.length, ")");
    }
  }

  isSynced(): boolean {
    return this.synced;
  }

  close(): void {
    console.log(LOG, this.pageId, "session close");
    this.provider.destroy();
    this.doc.destroy();
    this.onClose();
  }
}

function nodeText(node: Y.XmlElement | Y.XmlText | Y.XmlHook | Y.AbstractType<any>): string {
  if (node instanceof Y.XmlText) return node.toString();
  if (node instanceof Y.XmlElement) {
    let out = "";
    for (let i = 0; i < node.length; i++) {
      const child = node.get(i) as any;
      out += nodeText(child);
    }
    return out;
  }
  return "";
}

export function fragmentToMarkdown(frag: Y.XmlFragment): string {
  const blocks: string[] = [];
  for (let i = 0; i < frag.length; i++) {
    const child = frag.get(i) as any;
    if (child instanceof Y.XmlElement) {
      const attrs = child.getAttributes();
      const text = nodeText(child);
      switch (child.nodeName) {
        case "heading": {
          const lvl = Math.max(1, Math.min(6, Number(attrs.level ?? 1)));
          blocks.push("#".repeat(lvl) + " " + text);
          break;
        }
        case "codeBlock":
          blocks.push("```" + (attrs.language ?? "") + "\n" + text + "\n```");
          break;
        case "blockquote":
          blocks.push(text.split("\n").map((l) => "> " + l).join("\n"));
          break;
        case "bulletList":
        case "orderedList":
          blocks.push(listToMarkdown(child, child.nodeName === "orderedList"));
          break;
        case "horizontalRule":
          blocks.push("---");
          break;
        default:
          blocks.push(text);
      }
    } else if (child instanceof Y.XmlText) {
      blocks.push(child.toString());
    }
  }
  return blocks.join("\n\n");
}

function listToMarkdown(list: Y.XmlElement, ordered: boolean): string {
  const lines: string[] = [];
  let n = 1;
  for (let i = 0; i < list.length; i++) {
    const item = list.get(i) as any;
    if (item instanceof Y.XmlElement) {
      const t = nodeText(item).trim();
      lines.push((ordered ? `${n}. ` : "- ") + t);
      n++;
    }
  }
  return lines.join("\n");
}

export function markdownToNodes(md: string): Y.XmlElement[] {
  const blocks = md.replace(/\r\n?/g, "\n").split(/\n{2,}/);
  const nodes: Y.XmlElement[] = [];
  for (const raw of blocks) {
    const block = raw.replace(/\n+$/, "");
    if (!block.trim()) continue;

    const heading = block.match(/^(#{1,6})\s+(.*)$/s);
    if (heading) {
      const el = new Y.XmlElement("heading");
      el.setAttribute("level", String(heading[1].length));
      const text = new Y.XmlText();
      text.insert(0, heading[2]);
      el.insert(0, [text]);
      nodes.push(el);
      continue;
    }

    const code = block.match(/^```(\w*)\n([\s\S]*?)\n```$/);
    if (code) {
      const el = new Y.XmlElement("codeBlock");
      if (code[1]) el.setAttribute("language", code[1]);
      const text = new Y.XmlText();
      text.insert(0, code[2]);
      el.insert(0, [text]);
      nodes.push(el);
      continue;
    }

    if (/^>\s/m.test(block) && block.split("\n").every((l) => l.startsWith(">"))) {
      const stripped = block.split("\n").map((l) => l.replace(/^>\s?/, "")).join("\n");
      const el = new Y.XmlElement("blockquote");
      const p = new Y.XmlElement("paragraph");
      const text = new Y.XmlText();
      text.insert(0, stripped);
      p.insert(0, [text]);
      el.insert(0, [p]);
      nodes.push(el);
      continue;
    }

    const lines = block.split("\n");
    const isBullet = lines.every((l) => /^[-*]\s+/.test(l));
    const isOrdered = lines.every((l) => /^\d+\.\s+/.test(l));
    if (isBullet || isOrdered) {
      const list = new Y.XmlElement(isOrdered ? "orderedList" : "bulletList");
      for (const l of lines) {
        const t = l.replace(/^([-*]|\d+\.)\s+/, "");
        const item = new Y.XmlElement("listItem");
        const p = new Y.XmlElement("paragraph");
        const text = new Y.XmlText();
        text.insert(0, t);
        p.insert(0, [text]);
        item.insert(0, [p]);
        list.insert(list.length, [item]);
      }
      nodes.push(list);
      continue;
    }

    if (/^---+$/.test(block.trim())) {
      nodes.push(new Y.XmlElement("horizontalRule"));
      continue;
    }

    const p = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    text.insert(0, block);
    p.insert(0, [text]);
    nodes.push(p);
  }

  if (!nodes.length) {
    const p = new Y.XmlElement("paragraph");
    nodes.push(p);
  }
  return nodes;
}

export function deriveCollabUrl(serverUrl: string): string {
  const u = new URL(serverUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = u.pathname.replace(/\/+$/, "") + "/collab";
  u.search = "";
  return u.toString();
}
