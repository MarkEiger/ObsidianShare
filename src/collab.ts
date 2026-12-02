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

  async open(pageId: string, events: CollabSessionEvents): Promise<CollabSession> {
    const existing = this.sessions.get(pageId);
    if (existing) {
      return existing;
    }
    const socket = await this.ensureSocket();
    const token = await this.getToken();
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
        const md = fragmentToMarkdown(this.fragment);
        if (first && this.events.resolveInitial) {
          this.pendingSeed = null;
          let want: string | null = null;
          try {
            want = this.events.resolveInitial(md);
          } catch {}
          if (want !== null && want !== md && !this.isReadOnly()) this.setMarkdown(want);
          const out = fragmentToMarkdown(this.fragment);
          this.lastEmittedMd = out;
          this.events.onRemoteMarkdown(out);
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
      const md = fragmentToMarkdown(this.fragment);
      if (md === this.lastEmittedMd) return;
      this.lastEmittedMd = md;
      this.events.onRemoteMarkdown(md);
    });
  }

  // Block-level diff: find the run of leading/trailing blocks that are
  // unchanged and replace only the middle, using real ProseMirror node
  // types (heading/codeBlock/list/…). The old implementation flattened the
  // WHOLE document into a single paragraph of raw markdown text, which
  // destroyed structured pages on the Docmost side at the first keystroke.
  setMarkdown(md: string): void {
    const curBlocks = fragmentBlockMds(this.fragment);
    const newBlocks = splitBlocks(md);
    const max = Math.min(curBlocks.length, newBlocks.length);
    let i = 0;
    while (i < max && curBlocks[i] === newBlocks[i]) i++;
    let j = 0;
    while (j < max - i && curBlocks[curBlocks.length - 1 - j] === newBlocks[newBlocks.length - 1 - j]) j++;
    const delCount = curBlocks.length - i - j;
    const insBlocks = newBlocks.slice(i, newBlocks.length - j);
    if (delCount === 0 && insBlocks.length === 0) return;

    this.suppressEmit = true;
    try {
      // Single plain paragraph edited in place → character-level diff into
      // its XmlText, so concurrent edits to the same paragraph can merge.
      if (delCount === 1 && insBlocks.length === 1) {
        const child = this.fragment.get(i);
        if (
          child instanceof Y.XmlElement &&
          child.nodeName === "paragraph" &&
          child.length === 1 &&
          child.get(0) instanceof Y.XmlText
        ) {
          const probe = markdownToNodes(insBlocks[0]);
          if (probe.length === 1 && probe[0].nodeName === "paragraph") {
            const t = child.get(0) as Y.XmlText;
            this.charDiffInto(t, t.toString(), insBlocks[0]);
            this.lastEmittedMd = fragmentToMarkdown(this.fragment);
            return;
          }
        }
      }
      this.doc.transact(() => {
        if (delCount > 0) this.fragment.delete(i, delCount);
        if (insBlocks.length > 0) {
          this.fragment.insert(i, markdownToNodes(insBlocks.join("\n\n")));
        }
        // Tiptap documents always have at least one block node.
        if (this.fragment.length === 0) {
          const p = new Y.XmlElement("paragraph");
          this.fragment.insert(0, [p]);
        }
      });
      this.lastEmittedMd = fragmentToMarkdown(this.fragment);
    } finally {
      this.suppressEmit = false;
    }
  }

  private charDiffInto(t: Y.XmlText, current: string, next: string): void {
    if (current === next) return;
    let i = 0;
    const min = Math.min(current.length, next.length);
    while (i < min && current.charCodeAt(i) === next.charCodeAt(i)) i++;
    let j = 0;
    while (
      j < current.length - i &&
      j < next.length - i &&
      current.charCodeAt(current.length - 1 - j) === next.charCodeAt(next.length - 1 - j)
    )
      j++;
    const delLen = current.length - i - j;
    const ins = next.substring(i, next.length - j);
    if (delLen === 0 && ins.length === 0) return;
    this.doc.transact(() => {
      if (delLen > 0) t.delete(i, delLen);
      if (ins.length > 0) t.insert(i, ins);
    });
  }

  getMarkdown(): string {
    return fragmentToMarkdown(this.fragment);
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
      const aPos = mdOffsetToYPosition(this.fragment, anchor);
      const hPos = anchor === head ? aPos : mdOffsetToYPosition(this.fragment, head);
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
          return abs ? yPositionToMdOffset(this.fragment, abs.type, abs.index) : null;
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
    const have = fragmentToMarkdown(this.fragment);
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

  close(): void {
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

// Markdown for ONE top-level fragment child. fragmentToMarkdown and the
// block-level differ in setMarkdown both build on this so their notions of
// "a block" can never drift apart.
function blockMd(child: any): string {
  if (child instanceof Y.XmlElement) {
    const attrs = child.getAttributes();
    const text = nodeText(child);
    switch (child.nodeName) {
      case "heading": {
        const lvl = Math.max(1, Math.min(6, Number(attrs.level ?? 1)));
        return "#".repeat(lvl) + " " + text;
      }
      case "codeBlock":
        return "```" + (attrs.language ?? "") + "\n" + text + "\n```";
      case "blockquote":
        return text.split("\n").map((l) => "> " + l).join("\n");
      case "bulletList":
      case "orderedList":
        return listToMarkdown(child, child.nodeName === "orderedList");
      case "horizontalRule":
        return "---";
      default:
        return text;
    }
  }
  if (child instanceof Y.XmlText) return child.toString();
  return "";
}

export function fragmentBlockMds(frag: Y.XmlFragment): string[] {
  const blocks: string[] = [];
  for (let i = 0; i < frag.length; i++) blocks.push(blockMd(frag.get(i) as any));
  return blocks;
}

export function fragmentToMarkdown(frag: Y.XmlFragment): string {
  return fragmentBlockMds(frag).join("\n\n");
}

// Split markdown into top-level blocks on blank lines — EXCEPT inside code
// fences, where blank lines belong to the block. Used by markdownToNodes
// and the setMarkdown differ so both sides agree on block boundaries.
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
  const blocks = splitBlocks(md);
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
      const items: Y.XmlElement[] = [];
      for (const l of lines) {
        const t = l.replace(/^([-*]|\d+\.)\s+/, "");
        const item = new Y.XmlElement("listItem");
        const p = new Y.XmlElement("paragraph");
        const text = new Y.XmlText();
        text.insert(0, t);
        p.insert(0, [text]);
        item.insert(0, [p]);
        items.push(item);
      }
      list.insert(0, items);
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

// ---- Yjs position ↔ markdown offset --------------------------------------
//
// Awareness cursors arrive as positions inside the Yjs doc (an XmlText +
// character index). The Obsidian editor only knows markdown offsets, so we
// translate using the same block model as fragmentToMarkdown/blockMd.
// Paragraphs, headings, code blocks and blockquotes map exactly; lists and
// anything else degrade to the block start.

function blockStartOffset(blocks: string[], i: number): number {
  let off = 0;
  for (let k = 0; k < i; k++) off += blocks[k].length + 2; // "\n\n" separators
  return off;
}

export function yPositionToMdOffset(frag: Y.XmlFragment, type: any, index: number): number | null {
  const blocks = fragmentBlockMds(frag);
  if (type === frag) {
    const i = Math.max(0, Math.min(index, blocks.length));
    if (i >= blocks.length) {
      return blocks.length ? blockStartOffset(blocks, blocks.length) - 2 : 0;
    }
    return blockStartOffset(blocks, i);
  }
  // climb to the top-level fragment child that contains `type`
  let node: any = type;
  while (node && node.parent && node.parent !== frag) node = node.parent;
  if (!node || node.parent !== frag) return null;
  let childIdx = -1;
  for (let i = 0; i < frag.length; i++) {
    if (frag.get(i) === node) {
      childIdx = i;
      break;
    }
  }
  if (childIdx < 0) return null;
  const start = blockStartOffset(blocks, childIdx);

  // character index within the concatenated text of the block
  let textIndex = index;
  if (type instanceof Y.XmlText && type !== node) {
    let acc = 0;
    let found = false;
    const walk = (n: any): void => {
      if (found) return;
      if (n instanceof Y.XmlText) {
        if (n === type) {
          found = true;
          return;
        }
        acc += n.toString().length;
        return;
      }
      if (n instanceof Y.XmlElement) for (let i = 0; i < n.length; i++) walk(n.get(i));
    };
    walk(node);
    textIndex = (found ? acc : 0) + index;
  }

  if (!(node instanceof Y.XmlElement)) return start + textIndex;
  switch (node.nodeName) {
    case "paragraph":
      return start + textIndex;
    case "heading": {
      const lvl = Math.max(1, Math.min(6, Number(node.getAttribute("level") ?? 1)));
      return start + lvl + 1 + textIndex;
    }
    case "codeBlock": {
      const lang = String(node.getAttribute("language") ?? "");
      return start + 3 + lang.length + 1 + textIndex;
    }
    case "blockquote": {
      const text = nodeText(node);
      let line = 0;
      for (let i = 0; i < Math.min(textIndex, text.length); i++) if (text[i] === "\n") line++;
      return start + 2 * (line + 1) + textIndex;
    }
    default:
      return start; // lists / hr / unknown → block start
  }
}

export function mdOffsetToYPosition(
  frag: Y.XmlFragment,
  offset: number,
): { type: Y.XmlText; index: number } | null {
  const blocks = fragmentBlockMds(frag);
  const firstText = (n: any): Y.XmlText | null => {
    if (n instanceof Y.XmlText) return n;
    if (n instanceof Y.XmlElement) {
      for (let j = 0; j < n.length; j++) {
        const r = firstText(n.get(j));
        if (r) return r;
      }
    }
    return null;
  };
  let pos = 0;
  for (let i = 0; i < frag.length; i++) {
    const end = pos + (blocks[i]?.length ?? 0);
    if (offset <= end) {
      const within = Math.max(0, offset - pos);
      const child = frag.get(i) as any;
      const t = firstText(child);
      if (!t) return null;
      let textIdx = 0;
      if (child instanceof Y.XmlElement) {
        switch (child.nodeName) {
          case "paragraph":
            textIdx = within;
            break;
          case "heading": {
            const lvl = Math.max(1, Math.min(6, Number(child.getAttribute("level") ?? 1)));
            textIdx = Math.max(0, within - lvl - 1);
            break;
          }
          case "codeBlock": {
            const lang = String(child.getAttribute("language") ?? "");
            textIdx = Math.max(0, within - (3 + lang.length + 1));
            break;
          }
          default:
            textIdx = 0;
        }
      } else {
        textIdx = within;
      }
      return { type: t, index: Math.min(textIdx, t.toString().length) };
    }
    pos = end + 2;
  }
  // past the end → caret at the end of the last text node
  for (let i = frag.length - 1; i >= 0; i--) {
    const t = firstText(frag.get(i) as any);
    if (t) return { type: t, index: t.toString().length };
  }
  return null;
}

export function deriveCollabUrl(serverUrl: string): string {
  const u = new URL(serverUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = u.pathname.replace(/\/+$/, "") + "/collab";
  u.search = "";
  return u.toString();
}
