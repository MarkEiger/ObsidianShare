import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
} from "@hocuspocus/provider";
import * as Y from "yjs";
import {
  applyMarkdown,
  parseMarkdown as parseMarkdownImpl,
  pmToY as pmToYImpl,
  fragmentToMarkdown,
  mdOffsetToYPosition,
  yPositionToMdOffset,
  withResolveContext,
} from "./markdown";
import { dbg, dbgStack } from "./debug";

// Conversion lives in ./markdown; re-exported for existing callers/tests.
export {
  applyMarkdown,
  fragmentBlockMds,
  fragmentToMarkdown,
  markdownToPmDoc,
  mdOffsetToYPosition,
  parseMarkdown,
  pmDocToMarkdown,
  pmToY,
  serializeFragment,
  setLinkResolver,
  getLinkResolver,
  yPositionToMdOffset,
  yToPm,
  withResolveContext,
  getResolveContext,
} from "./markdown";
export type { LinkResolver, EmbedKind, PMNode, PMMark, ResolveContext } from "./markdown";

export type CollabStatus = "disconnected" | "connecting" | "connected" | "error";

export interface CollabSessionEvents {
  onRemoteMarkdown: (md: string) => void;
  onStatus: (status: CollabStatus) => void;
  // First server sync only: given the server's markdown, return what the
  // document should become (3-way merge with the local file, see
  // merge.ts), or null to keep the server state. Replaces seedIfEmpty.
  resolveInitial?: (remoteMd: string) => string | null;
}

// Another participant on the same page, as exposed by Hocuspocus awareness.
// anchor/head are positions into OUR markdown rendering of the doc (the
// same text the Obsidian editor shows); anchor !== head means they have
// text selected. Both null when no cursor is placed.
export interface RemotePeer {
  clientId: number;
  name: string;
  color: string;
  anchor: number | null;
  head: number | null;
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
  }

  private async ensureSocket(): Promise<HocuspocusProviderWebsocket> {
    if (!this.socket) {
      this.socket = new HocuspocusProviderWebsocket({ url: this.collabUrl });
    }
    return this.socket;
  }

  private pending = new Map<string, Promise<CollabSession>>();

  // Sessions are shared and reference counted: every open() must be paired
  // with one session.close(). Concurrent opens of one page share a session.
  async open(pageId: string, events: CollabSessionEvents): Promise<CollabSession> {
    const existing = this.sessions.get(pageId);
    if (existing) {
      existing.retain(events);
      return existing;
    }
    const inFlight = this.pending.get(pageId);
    if (inFlight) {
      const s = await inFlight;
      s.retain(events);
      return s;
    }
    const created = (async () => {
      const socket = await this.ensureSocket();
      const token = await this.getToken();
      const session: CollabSession = new CollabSession(pageId, socket, token, events, () => {
        if (this.sessions.get(pageId) === session) this.sessions.delete(pageId);
      });
      this.sessions.set(pageId, session);
      return session;
    })();
    this.pending.set(pageId, created);
    try {
      return await created;
    } finally {
      this.pending.delete(pageId);
    }
  }

  get(pageId: string): CollabSession | undefined {
    return this.sessions.get(pageId);
  }

  async closeAll(): Promise<void> {
    for (const s of [...this.sessions.values()]) s.destroy();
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
        const map: Record<WebSocketStatus | string, CollabStatus> = {
          connected: "connected",
          connecting: "connecting",
          disconnected: "disconnected",
        };
        try {
          events.onStatus(map[status] ?? "disconnected");
        } catch (e) {
        }
      },
      onSynced: ({ state }) => {
        const first = !this.synced;
        this.synced = true;
        const md = this.render();
        if (first && this.events.resolveInitial) {
          this.pendingSeed = null;
          this.runInitial();
          return;
        }
        if (this.pendingSeed !== null) {
          const seed = this.pendingSeed;
          this.pendingSeed = null;
          if (md.length === 0 && seed.length > 0) {
            this.setMarkdown(seed);
          } else {
            this.events.onRemoteMarkdown(md);
            this.lastEmittedMd = md;
          }
        } else if (md.length > 0) {
          this.events.onRemoteMarkdown(md);
          this.lastEmittedMd = md;
        }
      },
      onAuthenticated: () => {},
      onAuthenticationFailed: () => {
        events.onStatus("error");
      },
      onClose: () => {},
      onDisconnect: () => {},
    });

    this.fragment.observeDeep(() => {
      if (this.suppressEmit) return;
      const md = this.render();
      if (md === this.lastEmittedMd) return;
      this.lastEmittedMd = md;
      this.events.onRemoteMarkdown(md);
    });
  }

  // Patch the live document towards `md` (see applyMarkdown): unchanged
  // blocks are untouched, changed blocks are patched in place down to the
  // character, so concurrent edits merge and Docmost-only data (ids, comment
  // marks, colours, unsupported nodes) survives Obsidian edits.
  setMarkdown(md: string): void {
    dbgStack("collab.setMarkdown", this.pageId, JSON.stringify(md.slice(0, 80)), "len", md.length);
    this.suppressEmit = true;
    try {
      this.inCtx(() => applyMarkdown(this.fragment, md));
      this.lastEmittedMd = this.render();
    } finally {
      this.suppressEmit = false;
    }
  }

  getMarkdown(): string {
    return this.render();
  }

  // Every conversion of this page's document runs with the page as the
  // link-resolver context (attachment placement, relative links).
  private inCtx<T>(fn: () => T): T {
    return withResolveContext({ pageId: this.pageId }, fn);
  }

  private render(): string {
    return this.inCtx(() => fragmentToMarkdown(this.fragment));
  }

  // ---- presence (cursors of other users) ---------------------------------
  //
  // Docmost's editor uses y-prosemirror's collaboration-cursor: each client
  // publishes awareness fields `user` ({name, color}) and `cursor`
  // ({anchor, head} as JSON-encoded Y.RelativePositions). We speak the same
  // protocol so web users see us and we see them.

  get awareness(): any {
    return (this.provider as any).awareness;
  }

  // A background holder (a page embedded in the open note): Docmost users
  // see no visitor on the page.
  hidePresence(): void {
    try {
      this.awareness?.setLocalState(null);
    } catch {}
  }

  setLocalUser(name: string, color: string): void {
    try {
      this.awareness?.setLocalStateField("user", { name, color });
    } catch {}
  }

  // Publish our caret or selection (markdown offsets) to other clients.
  // anchor !== head shows up as a highlighted range in Docmost.
  setLocalSelection(anchor: number | null, head: number | null = anchor): void {
    const aw = this.awareness;
    if (!aw) return;
    try {
      if (anchor === null || head === null) {
        aw.setLocalStateField("cursor", null);
        return;
      }
      const aPos = this.inCtx(() => mdOffsetToYPosition(this.fragment, anchor));
      const hPos = anchor === head ? aPos : this.inCtx(() => mdOffsetToYPosition(this.fragment, head));
      if (!aPos || !hPos) {
        aw.setLocalStateField("cursor", null);
        return;
      }
      const aJson = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(aPos.type, aPos.index));
      const hJson =
        anchor === head
          ? aJson
          : Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(hPos.type, hPos.index));
      aw.setLocalStateField("cursor", { anchor: aJson, head: hJson });
    } catch {}
  }

  setLocalCursorAtMdOffset(offset: number | null): void {
    this.setLocalSelection(offset, offset);
  }

  // Subscribe to other participants' cursors. Returns an unsubscribe fn.
  onPeers(cb: (peers: RemotePeer[]) => void): () => void {
    const aw = this.awareness;
    if (!aw) return () => {};
    const emit = () => {
      const peers: RemotePeer[] = [];
      const decode = (relJson: any): number | null => {
        try {
          const rel = Y.createRelativePositionFromJSON(relJson);
          const abs = Y.createAbsolutePositionFromRelativePosition(rel, this.doc);
          return abs ? this.inCtx(() => yPositionToMdOffset(this.fragment, abs.type, abs.index)) : null;
        } catch {
          return null;
        }
      };
      for (const [clientId, state] of aw.getStates()) {
        if (clientId === aw.clientID) continue;
        const user = (state as any)?.user;
        const cursor = (state as any)?.cursor;
        const head = cursor?.head ? decode(cursor.head) : null;
        const anchor = cursor?.anchor ? decode(cursor.anchor) : head;
        peers.push({
          clientId,
          name: String(user?.name ?? "user"),
          color: String(user?.color ?? "#f783ac"),
          anchor: anchor ?? head,
          head,
        });
      }
      try {
        cb(peers);
      } catch {}
    };
    aw.on("change", emit);
    emit();
    return () => {
      try {
        aw.off("change", emit);
      } catch {}
    };
  }

  seedIfEmpty(md: string): void {
    if (!this.synced) {
      this.pendingSeed = md;
      return;
    }
    const have = this.render();
    if (have.length === 0 && md.length > 0) {
      this.setMarkdown(md);
    } else {
    }
  }

  // Server granted only read access (page trashed, or no edit permission).
  isReadOnly(): boolean {
    return (this.provider as any).authorizedScope === "readonly";
  }

  // Local Yjs updates the server has not acknowledged yet.
  hasUnsyncedChanges(): boolean {
    return (this.provider as any).hasUnsyncedChanges === true;
  }

  isSynced(): boolean {
    return this.synced;
  }

  // First-sync handshake with the owner (see CollabSessionEvents).
  private initialDone = false;
  private runInitial(): void {
    if (this.initialDone || !this.events.resolveInitial) return;
    this.initialDone = true;
    const md = this.render();
    let want: string | null = null;
    try {
      want = this.events.resolveInitial(md);
    } catch {}
    dbg("collab.resolveInitial", this.pageId, "remoteLen", md.length, "want", want === null ? null : want.length);
    if (want !== null && want !== md && !this.isReadOnly()) this.setMarkdown(want);
    const out = this.render();
    this.lastEmittedMd = out;
    this.events.onRemoteMarkdown(out);
  }

  private holds = 1;
  private destroyed = false;

  // Another holder. An owner (with resolveInitial: the editor) takes over
  // the callbacks; if the document already synced for a passive holder (a
  // background merge), its first-sync handshake runs now.
  retain(events: CollabSessionEvents): void {
    this.holds++;
    if (events.resolveInitial) {
      this.events = events;
      this.initialDone = false;
      if (this.synced) this.runInitial();
    }
  }

  // Release one hold; the connection closes with the last one.
  close(): void {
    if (this.destroyed) return;
    if (--this.holds > 0) return;
    this.destroy();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    try { this.setLocalSelection(null); } catch {}
    this.provider.destroy();
    this.doc.destroy();
    this.onClose();
  }

  isClosed(): boolean {
    return this.destroyed;
  }
}

export function deriveCollabUrl(serverUrl: string): string {
  const u = new URL(serverUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = u.pathname.replace(/\/+$/, "") + "/collab";
  u.search = "";
  return u.toString();
}

// Prelim Y nodes for markdown (kept for callers/tests).
export function markdownToNodes(md: string): Y.XmlElement[] {
  const nodes = pmToYNodes(md);
  return nodes.length ? nodes : [new Y.XmlElement("paragraph")];
}

function pmToYNodes(md: string): Y.XmlElement[] {
  return pmToYImpl(parseMarkdownImpl(md)).filter((n): n is Y.XmlElement => n instanceof Y.XmlElement);
}

// Top-level blocks of `md` as the parser sees them (fences keep their blank
// lines). Kept for tests; the differ works on parsed nodes.
export function splitBlocks(md: string): string[] {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let cur: string[] = [];
  let inFence = false;
  const flush = () => {
    while (cur.length && cur[cur.length - 1].trim() === "") cur.pop();
    if (cur.length && cur.join("\n").trim()) blocks.push(cur.join("\n"));
    cur = [];
  };
  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      cur.push(line);
      if (!inFence) flush();
      continue;
    }
    if (!inFence && line.trim() === "") {
      flush();
      continue;
    }
    cur.push(line);
  }
  flush();
  return blocks;
}
