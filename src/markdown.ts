// Markdown (Obsidian flavour) <-> native Docmost document (TipTap /
// ProseMirror schema, stored as a Yjs XmlFragment by y-prosemirror).
//
// The server always holds NATIVE Docmost content, so a Docmost web user sees
// a normal page; Obsidian is the side that translates.
//
//   parseMarkdown(md)        markdown            -> ProseMirror JSON nodes
//   pmToY(nodes)             ProseMirror JSON    -> prelim Y.XmlElements
//   yToPm(node)              Y types             -> ProseMirror JSON
//   serializeFragment(frag)  Y.XmlFragment       -> markdown + position maps
//   applyMarkdown(frag, md)  minimal in-place patch of a live fragment
//
// One serializer (Y -> md) is the single source of truth: block equality in
// the differ, cursor offsets and REST pulls (PM JSON -> Y -> md) all go
// through it, so they can never disagree.
//
// Dialect written/read:
//   paragraphs (single "\n" inside = hardBreak), # headings, ``` fences,
//   > quotes, > [!type] callouts, > [!details]- summary (Docmost toggle),
//   - / 1. / - [ ] lists (nested), GFM tables, ---, $$ math $$,
//   ![alt|width](src) for image/video/audio/pdf/attachment blocks,
//   **bold** *italic* ~~strike~~ `code` [text](href) ==highlight==
//   <u>underline</u> <sub>x</sub> <sup>x</sup> $inline math$,
//   [[pageId|label]] page mentions,
//   <span data-docmost="{json}">text</span> / <div data-docmost="{json}">text</div>
//   for any Docmost node with no markdown equivalent (lossless round trip).

import * as Y from "yjs";

// ---- types -----------------------------------------------------------------

export interface PMMark {
  type: string;
  attrs?: Record<string, any>;
}

export interface PMNode {
  type: string;
  attrs?: Record<string, any>;
  content?: PMNode[];
  text?: string;
  marks?: PMMark[];
}

// ---- link / embed resolver ---------------------------------------------------
//
// Hook for the attachment sync layer. The converter never does I/O; it only
// asks the resolver how to spell a link.
//
//   toLocal(src, node)   Docmost src/url (e.g. "/api/files/<id>/a.png") ->
//                        the target written into markdown (e.g. a vault path).
//   toRemote(target, kind)  markdown target -> Docmost src, optionally with
//                        extra node attrs (attachmentId, size, mime, ...).
//   pageToLink / linkToPage  optional: page mention <-> [[wikilink]] target.
//                        Default: target is the page UUID (matches the
//                        plugin's idAsFilename mode, where files are <pageId>.md).
//
// Defaults are identity, i.e. the Docmost URL is written verbatim.

export type EmbedKind = "image" | "video" | "audio" | "pdf" | "attachment";

export interface LinkResolver {
  toLocal(src: string, node: { type: string; attrs: Record<string, any> }): string;
  // `type` overrides the node type guessed from the extension.
  toRemote(target: string, kind: EmbedKind): string | { src: string; attrs?: Record<string, any>; type?: EmbedKind };
  pageToLink?(pageId: string, label: string): string;
  linkToPage?(target: string): { pageId: string; label?: string; slugId?: string } | null;
  // optional: plain link hrefs ([text](href)) and non-page [[wikilinks]].
  // hrefToLocal maps a stored href to what is written in markdown;
  // hrefToRemote maps a markdown href/wikilink target to the stored href,
  // or null to leave it alone (a wikilink then stays plain text).
  hrefToLocal?(href: string): string;
  hrefToRemote?(target: string): string | null;
}

// Which page a conversion is for. Set synchronously around a conversion
// (CollabSession, api.ts) so a resolver can place downloads in the right
// space and resolve relative links without extra parameters.
export interface ResolveContext {
  pageId?: string;
  spaceId?: string;
  sourcePath?: string;
}

let resolveCtx: ResolveContext = {};

export function withResolveContext<T>(ctx: ResolveContext, fn: () => T): T {
  const prev = resolveCtx;
  // a different page never inherits the outer page's paths
  resolveCtx = ctx.pageId && ctx.pageId !== prev.pageId ? { ...ctx } : { ...prev, ...ctx };
  try {
    return fn();
  } finally {
    resolveCtx = prev;
  }
}

export function getResolveContext(): ResolveContext {
  return resolveCtx;
}

const identityResolver: LinkResolver = {
  toLocal: (src) => src,
  toRemote: (target) => target,
};

let resolver: LinkResolver = identityResolver;

export function setLinkResolver(r: LinkResolver | null): void {
  resolver = r ?? identityResolver;
}

export function getLinkResolver(): LinkResolver {
  return resolver;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pageToLink(pageId: string, label: string): string {
  return resolver.pageToLink ? resolver.pageToLink(pageId, label) : pageId;
}

function linkToPage(target: string): { pageId: string; label?: string; slugId?: string } | null {
  if (resolver.linkToPage) return resolver.linkToPage(target);
  return UUID_RE.test(target) ? { pageId: target } : null;
}

// ---- schema knowledge ----------------------------------------------------------

const TEXTBLOCKS = new Set(["paragraph", "heading", "codeBlock", "detailsSummary"]);
const EMBEDS = new Set(["image", "video", "audio", "pdf", "attachment"]);
const BLOCK_ATOMS = new Set(["horizontalRule", "mathBlock", ...EMBEDS]);
const INLINE_ATOMS = new Set(["hardBreak", "mathInline", "mention"]);
const CONTAINERS = new Set([
  "blockquote",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "table",
  "tableRow",
  "tableHeader",
  "tableCell",
  "callout",
  "details",
  "detailsContent",
]);
// Node types the markdown dialect can express; everything else is opaque.
const KNOWN = new Set([...TEXTBLOCKS, ...BLOCK_ATOMS, ...INLINE_ATOMS, ...CONTAINERS]);

// Attributes markdown can carry, per node type. [name, removable]: a
// non-removable attribute is only ever set from markdown, never cleared
// (e.g. an image width of "100%" that markdown can't spell survives edits).
const REP_ATTRS: Record<string, Array<[string, boolean]>> = {
  heading: [["level", false]],
  codeBlock: [["language", true]],
  orderedList: [["start", false]],
  taskItem: [["checked", false]],
  callout: [["type", false]],
  details: [["open", false]],
  mathBlock: [["text", false]],
  mathInline: [["text", false]],
  image: [["src", false], ["alt", true], ["width", false]],
  video: [["src", false], ["alt", true], ["width", false]],
  audio: [["src", false]],
  pdf: [["src", false], ["name", true]],
  attachment: [["url", false], ["name", true]],
  mention: [["entityId", false], ["label", false], ["entityType", false]],
};

// Marks markdown can express. Others (comment, textStyle colour, ...) are
// "hidden": not written, and kept on text the user doesn't touch.
const REP_MARKS = ["link", "bold", "italic", "strike", "underline", "highlight", "subscript", "superscript", "code"];
const REP_MARK_SET = new Set(REP_MARKS);

const CALLOUT_TYPES = new Set(["info", "success", "warning", "danger"]);
const CALLOUT_ALIASES: Record<string, string> = {
  note: "info",
  info: "info",
  abstract: "info",
  summary: "info",
  tldr: "info",
  todo: "info",
  question: "info",
  help: "info",
  faq: "info",
  example: "info",
  quote: "info",
  cite: "info",
  tip: "success",
  hint: "success",
  important: "success",
  success: "success",
  check: "success",
  done: "success",
  warning: "warning",
  caution: "warning",
  attention: "warning",
  danger: "danger",
  error: "danger",
  failure: "danger",
  fail: "danger",
  missing: "danger",
  bug: "danger",
};

function markName(key: string): string {
  // y-prosemirror stores overlapping marks of one type as "name--<hash>"
  const i = key.indexOf("--");
  return i < 0 ? key : key.slice(0, i);
}

// ---- Y <-> ProseMirror JSON --------------------------------------------------

export function yToPm(node: any): PMNode[] {
  if (node instanceof Y.XmlText) {
    const out: PMNode[] = [];
    for (const op of node.toDelta() as any[]) {
      if (typeof op.insert !== "string" || !op.insert) continue;
      const marks: PMMark[] = [];
      for (const [k, v] of Object.entries(op.attributes ?? {})) {
        if (v === null || v === undefined) continue;
        const m: PMMark = { type: markName(k) };
        if (v && typeof v === "object" && Object.keys(v).length) m.attrs = { ...(v as any) };
        marks.push(m);
      }
      const t: PMNode = { type: "text", text: op.insert };
      if (marks.length) t.marks = marks;
      out.push(t);
    }
    return out;
  }
  if (node instanceof Y.XmlElement) {
    const n: PMNode = { type: node.nodeName };
    const attrs = node.getAttributes() as Record<string, any>;
    if (Object.keys(attrs).length) n.attrs = { ...attrs };
    const content: PMNode[] = [];
    for (let i = 0; i < node.length; i++) content.push(...yToPm(node.get(i)));
    if (content.length) n.content = content;
    return [n];
  }
  return [];
}

export function fragmentToPm(frag: Y.XmlFragment): PMNode {
  const content: PMNode[] = [];
  for (let i = 0; i < frag.length; i++) content.push(...yToPm(frag.get(i)));
  return { type: "doc", content };
}

function markAttrsObj(m: PMMark): Record<string, any> {
  return m.attrs ? { ...m.attrs } : {};
}

// Prelim Y types for ProseMirror JSON nodes (y-prosemirror layout: element
// per node, consecutive text nodes merged into one XmlText with formats).
export function pmToY(nodes: PMNode[]): Array<Y.XmlElement | Y.XmlText> {
  const out: Array<Y.XmlElement | Y.XmlText> = [];
  let text: Y.XmlText | null = null;
  let textLen = 0;
  for (const n of nodes) {
    if (n.type === "text") {
      if (!n.text) continue;
      if (!text) {
        text = new Y.XmlText();
        textLen = 0;
        out.push(text);
      }
      const attrs: Record<string, any> = {};
      for (const m of n.marks ?? []) attrs[m.type] = markAttrsObj(m);
      text.insert(textLen, n.text, attrs);
      textLen += n.text.length;
      continue;
    }
    text = null;
    const el = new Y.XmlElement(n.type);
    for (const [k, v] of Object.entries(n.attrs ?? {})) {
      if (v === null || v === undefined) continue;
      el.setAttribute(k, v as any);
    }
    const kids = pmToY(n.content ?? []);
    if (kids.length) el.insert(0, kids);
    out.push(el);
  }
  return out;
}

// ---- serializer: Y -> markdown ---------------------------------------------------

export interface SerializeResult {
  md: string;
  // per top-level child: [start, end) in md; empty paragraphs get start === end
  blocks: Array<[number, number]>;
  // md offset of every character of every XmlText (arr[len] = end)
  textMap: Map<Y.XmlText, number[]>;
  // md offset of each child boundary of every element / the fragment
  elMap: Map<any, number[]>;
}

class Out {
  s = "";
  private prefixes: string[] = [];
  private pending = false;
  textMap = new Map<Y.XmlText, number[]>();
  elMap = new Map<any, number[]>();
  constructor(private track: boolean) {}

  private get prefix(): string {
    return this.prefixes.join("");
  }
  private flush(): void {
    if (this.pending) {
      this.s += this.prefix;
      this.pending = false;
    }
  }
  // offset where the next written character will land
  pos(): number {
    return this.s.length + (this.pending ? this.prefix.length : 0);
  }
  nl(): void {
    if (this.pending) this.s += this.prefix.trimEnd();
    this.s += "\n";
    this.pending = true;
  }
  write(str: string): void {
    const parts = str.split("\n");
    for (let k = 0; k < parts.length; k++) {
      if (k) this.nl();
      if (parts[k]) {
        this.flush();
        this.s += parts[k];
      }
    }
  }
  push(p: string): void {
    this.prefixes.push(p);
  }
  pop(): void {
    this.prefixes.pop();
  }
  recText(t: Y.XmlText, idx: number, len: number): void {
    if (!this.track) return;
    let arr = this.textMap.get(t);
    if (!arr) {
      arr = new Array(len + 1).fill(-1);
      this.textMap.set(t, arr);
    }
    arr[idx] = this.pos();
  }
  recEl(el: any, idx: number, len: number): void {
    if (!this.track) return;
    let arr = this.elMap.get(el);
    if (!arr) {
      arr = new Array(len + 1).fill(-1);
      this.elMap.set(el, arr);
    }
    arr[idx] = this.pos();
  }
}

// ---- inline serialization ---------------------------------------------------------

interface InlineRec {
  off: number;
  kind: "t" | "e";
  ref: any;
  idx: number;
  len: number;
}

interface InlineBuf {
  str: string;
  recs: InlineRec[];
}

type InlineMode = "para" | "heading" | "cell";

const ASCII_PUNCT = /[!-\/:-@\[-`{-~]/;

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function plainText(n: PMNode): string {
  if (n.type === "text") return n.text ?? "";
  if (n.type === "hardBreak") return " ";
  if (n.attrs?.label) return String(n.attrs.label);
  if (n.attrs?.text && typeof n.attrs.text === "string") return n.attrs.text;
  return (n.content ?? []).map(plainText).join(n.content && n.content.some((c) => c.type !== "text") ? " " : "");
}

function placeholderInline(n: PMNode): string {
  const label = plainText(n).replace(/\s+/g, " ").trim() || n.type;
  return `<span data-docmost="${escapeHtml(JSON.stringify(n))}">${escapeHtml(label)}</span>`;
}

function placeholderBlock(n: PMNode): string {
  let label = plainText(n).replace(/\s+/g, " ").trim();
  if (label.length > 200) label = label.slice(0, 200) + "…";
  return `<div data-docmost="${escapeHtml(JSON.stringify(n))}">${escapeHtml(label || n.type)}</div>`;
}

function destination(href: string): string {
  if (/[\s()<>]/.test(href)) return "<" + href.replace(/[<>]/g, (c) => encodeURIComponent(c)) + ">";
  return href;
}

function repMarks(attrs: Record<string, any> | undefined | null): Record<string, any> {
  const found: Record<string, any> = {};
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined) continue;
      const name = markName(k);
      if (!REP_MARK_SET.has(name)) continue;
      found[name] = name === "link" ? String((v as any)?.href ?? "") : true;
    }
  }
  // canonical key order, so signatures compare equal regardless of how the
  // marks were stored
  const r: Record<string, any> = {};
  const keys = found.code ? ["link", "code"] : REP_MARKS;
  for (const m of keys) if (found[m] !== undefined) r[m] = found[m];
  return r;
}

function escapeChar(ch: string, prev: string, next: string, rest: string, level: number, mode: InlineMode): string {
  if (ch === "\\") return next === "" || ASCII_PUNCT.test(next) || level >= 2 ? "\\\\" : "\\";
  if (mode === "cell" && ch === "|") return "\\|";
  if (level === 0) return ch;
  if (level >= 2) {
    if ("`*_[]$<~=".includes(ch)) return "\\" + ch;
    if (ch === "!" && next === "[") return "\\!";
    return ch;
  }
  switch (ch) {
    case "`":
    case "[":
    case "<":
      return "\\" + ch;
    case "*":
      return isWs(prev) && isWs(next) ? ch : "\\" + ch;
    case "_":
      return (isWs(prev) && isWs(next)) || (isAlnum(prev) && isAlnum(next)) ? ch : "\\" + ch;
    case "~":
    case "=":
      return next === ch || prev === ch ? "\\" + ch : ch;
    case "$":
      return rest.indexOf("$", 1) > 0 ? "\\" + ch : ch;
    default:
      return ch;
  }
}

function serializeInline(el: Y.XmlElement, mode: InlineMode, level: number): InlineBuf {
  const full = level >= 2;
  let str = "";
  const recs: InlineRec[] = [];
  const nkids = el.length;
  const open: Array<{ name: string; close: string }> = [];
  let lineStart = true;

  const markOpen = (name: string, val: any): [string, string] => {
    switch (name) {
      case "bold":
        return closedAt === str.length && str.endsWith("*") ? ["__", "__"] : ["**", "**"];
      case "italic":
        return closedAt === str.length && str.endsWith("*") ? ["_", "_"] : ["*", "*"];
      case "strike":
        return ["~~", "~~"];
      case "highlight":
        return ["==", "=="];
      case "underline":
        return ["<u>", "</u>"];
      case "subscript":
        return ["<sub>", "</sub>"];
      case "superscript":
        return ["<sup>", "</sup>"];
      case "link": {
        const href = String(val);
        return ["[", "](" + destination(resolver.hrefToLocal ? resolver.hrefToLocal(href) : href) + ")"];
      }
      default:
        return ["", ""];
    }
  };

  // end of the last closing delimiter written: a new "*" delimiter right
  // after a closing "*" would merge into one run, so switch to "_"
  let closedAt = -1;
  const closeTop = () => {
    str += open.pop()!.close;
    closedAt = str.length;
  };
  const closeAll = () => {
    while (open.length) closeTop();
  };

  const emitText = (piece: string) => {
    str += piece;
    if (piece) lineStart = piece.endsWith("\n");
  };

  for (let ci = 0; ci < nkids; ci++) {
    const child = el.get(ci) as any;
    recs.push({ off: str.length, kind: "e", ref: el, idx: ci, len: nkids });
    if (child instanceof Y.XmlText) {
      const delta = child.toDelta() as any[];
      const tlen = child.length;
      let idx = 0;
      for (let di = 0; di < delta.length; di++) {
        const op = delta[di];
        if (typeof op.insert !== "string") continue;
        const marks = repMarks(op.attributes);
        let text: string = op.insert;
        if (marks.code) {
          // close marks not wanted, open the rest, then the code span
          const want = REP_MARKS.filter((m) => m !== "code" && marks[m] !== undefined);
          let keepC = 0;
          while (keepC < open.length && want.includes(open[keepC].name) && sameMarkVal(open[keepC], marks)) keepC++;
          while (open.length > keepC) closeTop();
          for (const m of want) {
            if (open.some((o) => o.name === m)) continue;
            const [o, c] = markOpen(m, marks[m]);
            str += o;
            open.push({ name: m, close: c, href: marks[m] } as any);
          }
          let ticks = 1;
          const runs = text.match(/`+/g);
          if (runs) ticks = Math.max(...runs.map((r) => r.length)) + 1;
          const fence = "`".repeat(ticks);
          const pad =
            text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && text.trim())
              ? " "
              : "";
          str += fence + pad;
          for (let k = 0; k < text.length; k++) {
            recs.push({ off: str.length, kind: "t", ref: child, idx: idx + k, len: tlen });
            const ch = text[k];
            str += ch === "\n" ? " " : mode === "cell" && ch === "|" ? "\\|" : ch;
          }
          idx += text.length;
          str += pad + fence;
          lineStart = false;
          continue;
        }
        // whitespace at the edges of a run goes outside marks that open or
        // close right there ("** x**" is not bold in markdown)
        const want = REP_MARKS.filter((m) => marks[m] !== undefined);
        let keep = 0;
        while (keep < open.length && want.includes(open[keep].name) && sameMarkVal(open[keep], marks)) keep++;
        while (open.length > keep) closeTop();
        const toOpen = want.filter((m) => !open.some((o) => o.name === m));
        let nextMarks: Record<string, any> = {};
        for (let nd = di + 1; nd < delta.length; nd++) {
          if (typeof delta[nd].insert === "string") {
            nextMarks = repMarks(delta[nd].attributes);
            break;
          }
        }
        const closing = want.filter((m) => nextMarks[m] === undefined || (m === "link" && nextMarks.link !== marks.link));
        const lead = toOpen.length ? text.match(/^\s*/)![0] : "";
        const trail = closing.length && lead.length < text.length ? text.match(/\s*$/)![0] : "";
        const core = text.slice(lead.length, text.length - trail.length);
        const writeChars = (s: string, base: number) => {
          for (let k = 0; k < s.length; k++) {
            recs.push({ off: str.length, kind: "t", ref: child, idx: base + k, len: tlen });
            const ch = s[k];
            const next = k + 1 < s.length ? s[k + 1] : "";
            if (ch === "\n") {
              emitText(mode === "para" ? "\n" : "<br>");
              continue;
            }
            const prev = k > 0 ? s[k - 1] : str[str.length - 1] ?? "";
            let piece = escapeChar(ch, prev, next, s.slice(k), level, mode);
            if (full && mode === "para" && piece === ch) {
              if (lineStart && "-+#>|=".includes(ch)) piece = "\\" + ch;
              else if ((ch === "." || ch === ")") && /^\d+$/.test(str.slice(str.lastIndexOf("\n") + 1))) piece = "\\" + ch;
            }
            emitText(piece);
          }
        };
        if (lead) writeChars(lead, idx);
        if (core) {
          for (const m of toOpen) {
            const [o, c] = markOpen(m, marks[m]);
            str += o;
            open.push({ name: m, close: c, href: marks[m] } as any);
            lineStart = false;
          }
        }
        writeChars(core, idx + lead.length);
        if (trail) {
          while (open.some((o) => closing.includes(o.name))) closeTop();
          writeChars(trail, idx + lead.length + core.length);
        }
        idx += text.length;
      }
      recs.push({ off: str.length, kind: "t", ref: child, idx: tlen, len: tlen });
      continue;
    }
    closeAll();
    if (child instanceof Y.XmlElement) {
      const name = child.nodeName;
      if (name === "hardBreak") {
        // a newline that would leave an empty line (start, end, or two in a
        // row) would split the paragraph: spell those as <br>
        const lonely = str === "" || str.endsWith("\n") || str.endsWith("<br>") || ci === nkids - 1;
        emitText(mode === "para" && !lonely ? "\n" : "<br>");
      } else if (name === "mathInline") {
        emitText("$" + String(child.getAttribute("text") ?? "") + "$");
      } else if (name === "mention" && child.getAttribute("entityType") === "page" && child.getAttribute("entityId")) {
        const label = String(child.getAttribute("label") ?? "");
        const target = pageToLink(String(child.getAttribute("entityId")), label);
        emitText("[[" + target + (label && label !== target ? "|" + label.replace(/[\]|]/g, " ") : "") + "]]");
      } else {
        emitText(placeholderInline(yToPm(child)[0]));
      }
    }
  }
  closeAll();
  recs.push({ off: str.length, kind: "e", ref: el, idx: nkids, len: nkids });
  return { str, recs };
}

function sameMarkVal(o: { name: string }, marks: Record<string, any>): boolean {
  if (o.name !== "link") return true;
  return (o as any).href === marks.link;
}

// Signature of inline content for verification: text + representable marks.
function inlineSigFromPm(nodes: PMNode[]): string {
  const parts: string[] = [];
  for (const n of nodes) {
    if (n.type === "text") {
      const attrs: Record<string, any> = {};
      for (const m of n.marks ?? []) attrs[m.type] = m.attrs ?? {};
      const r = repMarks(attrs);
      for (const ch of n.text ?? "") parts.push(ch + JSON.stringify(r));
    } else {
      parts.push("@" + n.type + JSON.stringify(n.attrs ?? {}));
    }
  }
  return parts.join("\u0000");
}

function inlineSigFromY(el: Y.XmlElement): string {
  const nodes: PMNode[] = [];
  for (let i = 0; i < el.length; i++) nodes.push(...yToPm(el.get(i)));
  return inlineSigFromPm(normalizeInlineForSig(nodes));
}

// Compare only attributes markdown carries for inline atoms.
function normalizeInlineForSig(nodes: PMNode[]): PMNode[] {
  return nodes.map((n) => {
    if (n.type === "text") return n;
    if (n.type === "hardBreak") return { type: "hardBreak" };
    if (n.type === "mathInline") return { type: "mathInline", attrs: { text: String(n.attrs?.text ?? "") } };
    if (n.type === "mention" && n.attrs?.entityType === "page")
      return { type: "mention", attrs: { entityId: n.attrs?.entityId } };
    return { type: n.type, attrs: n.attrs ?? {} };
  });
}

function inlineBuf(el: Y.XmlElement, mode: InlineMode): InlineBuf {
  const want = inlineSigFromY(el);
  const check = (b: InlineBuf): boolean => {
    let nodes: PMNode[];
    if (mode === "para") {
      const blocks = parseMarkdown(b.str);
      if (b.str === "") nodes = [];
      else if (blocks.length !== 1 || blocks[0].type !== "paragraph") return false;
      else nodes = blocks[0].content ?? [];
    } else {
      nodes = parseInline(b.str, mode);
    }
    return inlineSigFromPm(normalizeInlineForSig(nodes)) === want;
  };
  for (const level of [0, 1]) {
    const buf = serializeInline(el, mode, level);
    if (check(buf)) return buf;
  }
  return serializeInline(el, mode, 2);
}

function commitInline(out: Out, buf: InlineBuf): void {
  const recs = buf.recs.slice().sort((a, b) => a.off - b.off);
  let r = 0;
  const apply = (upto: number) => {
    while (r < recs.length && recs[r].off <= upto) {
      const rec = recs[r++];
      if (rec.kind === "t") out.recText(rec.ref, rec.idx, rec.len);
      else out.recEl(rec.ref, rec.idx, rec.len);
    }
  };
  const s = buf.str;
  let chunk = "";
  for (let i = 0; i < s.length; i++) {
    if (r < recs.length && recs[r].off <= i) {
      if (chunk) {
        out.write(chunk);
        chunk = "";
      }
      apply(i);
    }
    if (s[i] === "\n") {
      if (chunk) {
        out.write(chunk);
        chunk = "";
      }
      out.nl();
    } else chunk += s[i];
  }
  if (chunk) out.write(chunk);
  apply(Number.MAX_SAFE_INTEGER);
}

// ---- block serialization -----------------------------------------------------------

function attr(el: Y.XmlElement, k: string): any {
  return el.getAttribute(k) as any;
}

function isEmptyParagraph(n: any): boolean {
  return n instanceof Y.XmlElement && n.nodeName === "paragraph" && inlineIsEmpty(n);
}

function inlineIsEmpty(el: Y.XmlElement): boolean {
  for (let i = 0; i < el.length; i++) {
    const c = el.get(i) as any;
    if (c instanceof Y.XmlText) {
      if (c.length > 0) return false;
    } else return false;
  }
  return true;
}

function embedMd(el: Y.XmlElement): string {
  const name = el.nodeName;
  const attrs = el.getAttributes() as Record<string, any>;
  const src = String((name === "attachment" ? attrs.url : attrs.src) ?? "");
  const local = resolver.toLocal(src, { type: name, attrs });
  let alt = String((name === "attachment" || name === "pdf" ? attrs.name : attrs.alt) ?? "");
  alt = alt.replace(/[\[\]|\n]/g, " ");
  const w = attrs.width;
  const width =
    (name === "image" || name === "video") && w !== null && w !== undefined && /^\d+(px)?$/.test(String(w))
      ? "|" + String(w).replace(/px$/, "")
      : "";
  return `![${alt}${width}](${destination(local)})`;
}

function tableShapeOk(table: Y.XmlElement): boolean {
  if (table.length === 0) return false;
  let cols = -1;
  for (let r = 0; r < table.length; r++) {
    const row = table.get(r) as any;
    if (!(row instanceof Y.XmlElement) || row.nodeName !== "tableRow") return false;
    if (cols < 0) cols = row.length;
    if (row.length !== cols || cols === 0) return false;
    for (let c = 0; c < row.length; c++) {
      const cell = row.get(c) as any;
      if (!(cell instanceof Y.XmlElement)) return false;
      if (cell.nodeName !== "tableCell" && cell.nodeName !== "tableHeader") return false;
      if (r > 0 && cell.nodeName === "tableHeader") return false;
      if (Number(cell.getAttribute("colspan") ?? 1) !== 1 || Number(cell.getAttribute("rowspan") ?? 1) !== 1)
        return false;
      if (cell.length > 1) return false;
      if (cell.length === 1) {
        const p = cell.get(0) as any;
        if (!(p instanceof Y.XmlElement) || p.nodeName !== "paragraph") return false;
      }
    }
  }
  // header row must be all-header or all-body
  const first = table.get(0) as Y.XmlElement;
  const kinds = new Set<string>();
  for (let c = 0; c < first.length; c++) kinds.add((first.get(c) as Y.XmlElement).nodeName);
  return kinds.size === 1;
}

function serializeTable(out: Out, table: Y.XmlElement): void {
  const first = table.get(0) as Y.XmlElement;
  const headerless = (first.get(0) as Y.XmlElement).nodeName === "tableCell";
  const cols = first.length;
  const writeRow = (row: Y.XmlElement | null) => {
    out.write("|");
    for (let c = 0; c < cols; c++) {
      out.write(" ");
      if (row) {
        const cell = row.get(c) as Y.XmlElement;
        out.recEl(row, c, cols);
        out.recEl(cell, 0, cell.length);
        if (cell.length === 1) commitInline(out, inlineBuf(cell.get(0) as Y.XmlElement, "cell"));
        out.recEl(cell, cell.length, cell.length);
      }
      out.write(" |");
    }
  };
  if (headerless) {
    writeRow(null);
    out.nl();
    out.write("|" + " --- |".repeat(cols));
    out.nl();
  }
  for (let r = 0; r < table.length; r++) {
    out.recEl(table, r, table.length);
    writeRow(table.get(r) as Y.XmlElement);
    if (r === 0 && !headerless) {
      out.nl();
      out.write("|" + " --- |".repeat(cols));
    }
    if (r < table.length - 1) out.nl();
  }
  out.recEl(table, table.length, table.length);
}

function serializeChildren(out: Out, el: Y.XmlElement, tightLists: boolean): void {
  const n = el.length;
  let wrote = false;
  for (let i = 0; i < n; i++) {
    const c = el.get(i) as any;
    out.recEl(el, i, n);
    if (wrote) {
      out.nl();
      const isList = c instanceof Y.XmlElement && /^(bulletList|orderedList|taskList)$/.test(c.nodeName);
      if (!(tightLists && isList)) out.nl();
    }
    serializeBlock(out, c, tightLists && i === 0);
    wrote = true;
  }
  out.recEl(el, n, n);
}

function serializeList(out: Out, list: Y.XmlElement): void {
  const name = list.nodeName;
  const n = list.length;
  let num = Number(attr(list, "start") ?? 1);
  if (!Number.isFinite(num)) num = 1;
  for (let i = 0; i < n; i++) {
    const item = list.get(i) as any;
    out.recEl(list, i, n);
    if (i) out.nl();
    if (!(item instanceof Y.XmlElement)) continue;
    let marker: string;
    let indent: string;
    if (name === "orderedList") {
      marker = `${num + i}. `;
      indent = " ".repeat(marker.length);
    } else if (name === "taskList" || item.nodeName === "taskItem") {
      const checked = item.getAttribute("checked") as any;
      marker = checked === true || checked === "true" ? "- [x] " : "- [ ] ";
      indent = "  ";
    } else {
      marker = "- ";
      indent = "  ";
    }
    out.write(marker);
    out.push(indent);
    serializeItem(out, item, name);
    out.pop();
  }
  out.recEl(list, n, n);
}

function serializeItem(out: Out, item: Y.XmlElement, listName: string): void {
  const n = item.length;
  let wrote = false;
  for (let i = 0; i < n; i++) {
    const c = item.get(i) as any;
    out.recEl(item, i, n);
    const isList = c instanceof Y.XmlElement && /^(bulletList|orderedList|taskList)$/.test(c.nodeName);
    if (wrote) {
      out.nl();
      if (!isList) out.nl();
    }
    if (i === 0 && c instanceof Y.XmlElement && c.nodeName === "paragraph") {
      // "[ ] x" as the first text of a bullet item would turn it into a task
      const buf = inlineBuf(c, "para");
      if (listName !== "orderedList" && /^\[[ xX]\]( |$)/.test(buf.str)) {
        buf.str = "\\" + buf.str;
        shiftRecs(buf, 1);
      }
      out.recEl(c, 0, c.length);
      commitInline(out, buf);
    } else if (i === 0 && isList) {
      // item starting directly with a list: keep the marker line empty
      out.nl();
      serializeBlock(out, c, false);
    } else {
      serializeBlock(out, c, false);
    }
    wrote = true;
  }
  out.recEl(item, n, n);
}

function shiftRecs(buf: InlineBuf, by: number): void {
  for (const r of buf.recs) r.off += by;
}

function serializeBlock(out: Out, node: any, _first: boolean): void {
  if (node instanceof Y.XmlText) {
    // stray text directly in a container (not produced by Docmost)
    out.write(node.toString());
    return;
  }
  if (!(node instanceof Y.XmlElement)) return;
  const name = node.nodeName;
  switch (name) {
    case "paragraph":
      commitInline(out, inlineBuf(node, "para"));
      return;
    case "heading": {
      const lvl = Math.max(1, Math.min(6, Number(attr(node, "level") ?? 1)));
      out.write("#".repeat(lvl) + " ");
      commitInline(out, inlineBuf(node, "heading"));
      return;
    }
    case "codeBlock": {
      const lang = String(attr(node, "language") ?? "");
      let text = "";
      for (let i = 0; i < node.length; i++) {
        const c = node.get(i) as any;
        if (c instanceof Y.XmlText) text += c.toString();
      }
      const runs = text.match(/`{3,}/g);
      const fence = "`".repeat(runs ? Math.max(...runs.map((r) => r.length)) + 1 : 3);
      out.write(fence + lang);
      out.nl();
      out.recEl(node, 0, node.length);
      for (let i = 0; i < node.length; i++) {
        const c = node.get(i) as any;
        if (!(c instanceof Y.XmlText)) continue;
        const s = c.toString();
        for (let k = 0; k < s.length; k++) {
          out.recText(c, k, s.length);
          if (s[k] === "\n") out.nl();
          else out.write(s[k]);
        }
        out.recText(c, s.length, s.length);
      }
      out.recEl(node, node.length, node.length);
      out.nl();
      out.write(fence);
      return;
    }
    case "blockquote":
      out.write("> ");
      out.push("> ");
      serializeChildren(out, node, false);
      out.pop();
      return;
    case "callout": {
      const type = String(attr(node, "type") ?? "info");
      out.write(`> [!${type}]`);
      out.push("> ");
      if (node.length) out.nl();
      serializeChildren(out, node, false);
      out.pop();
      return;
    }
    case "details": {
      const summary = node.get(0) as any;
      const content = node.get(1) as any;
      if (
        node.length !== 2 ||
        !(summary instanceof Y.XmlElement) ||
        summary.nodeName !== "detailsSummary" ||
        !(content instanceof Y.XmlElement) ||
        content.nodeName !== "detailsContent"
      ) {
        out.write(placeholderBlock(yToPm(node)[0]));
        return;
      }
      const open = attr(node, "open");
      out.write(`> [!details]${open === true || open === "true" ? "+" : "-"} `);
      out.recEl(node, 0, 2);
      commitInline(out, inlineBuf(summary, "heading"));
      out.push("> ");
      out.recEl(node, 1, 2);
      if (content.length && !(content.length === 1 && isEmptyParagraph(content.get(0)))) {
        out.nl();
        serializeChildren(out, content, false);
      }
      out.pop();
      out.recEl(node, 2, 2);
      return;
    }
    case "bulletList":
    case "orderedList":
    case "taskList":
      serializeList(out, node);
      return;
    case "table":
      if (!tableShapeOk(node)) {
        out.write(placeholderBlock(yToPm(node)[0]));
        return;
      }
      serializeTable(out, node);
      return;
    case "horizontalRule":
      out.write("---");
      return;
    case "mathBlock":
      out.write("$$");
      out.nl();
      out.write(String(attr(node, "text") ?? ""));
      out.nl();
      out.write("$$");
      return;
    case "image":
    case "video":
    case "audio":
    case "pdf":
    case "attachment":
      out.write(embedMd(node));
      return;
    default:
      out.write(placeholderBlock(yToPm(node)[0]));
  }
}

export function serializeFragment(frag: Y.XmlFragment | Y.XmlElement, track = true): SerializeResult {
  const out = new Out(track);
  const blocks: Array<[number, number]> = [];
  const n = frag.length;
  let wrote = false;
  for (let i = 0; i < n; i++) {
    const c = frag.get(i) as any;
    if (isEmptyParagraph(c)) {
      // Docmost uses empty paragraphs as spacing; markdown can't spell them.
      const p = wrote ? out.pos() + 2 : out.pos();
      if (track) {
        const arr = out.elMap.get(frag) ?? new Array(n + 1).fill(-1);
        arr[i] = p;
        out.elMap.set(frag, arr);
        out.elMap.set(c, [p]);
      }
      blocks.push([p, p]);
      continue;
    }
    if (wrote) {
      out.nl();
      out.nl();
    }
    out.recEl(frag, i, n);
    const start = out.pos();
    serializeBlock(out, c, true);
    blocks.push([start, out.s.length]);
    wrote = true;
  }
  out.recEl(frag, n, n);
  // empty-paragraph positions past the end of the text clamp to it
  const len = out.s.length;
  for (const b of blocks) {
    if (b[0] > len) b[0] = b[1] = len;
  }
  if (track) {
    for (const arr of out.elMap.values()) for (let k = 0; k < arr.length; k++) if (arr[k] > len) arr[k] = len;
  }
  return { md: out.s, blocks, textMap: out.textMap, elMap: out.elMap };
}

// Markdown of ONE node, standalone (used as an equality signature).
export function nodeToMarkdown(node: any): string {
  if (node instanceof Y.XmlText) return node.toString();
  const out = new Out(false);
  serializeBlock(out, node, true);
  return out.s;
}

export function fragmentToMarkdown(frag: Y.XmlFragment): string {
  return serializeFragment(frag, false).md;
}

export function fragmentBlockMds(frag: Y.XmlFragment): string[] {
  const r = serializeFragment(frag, false);
  return r.blocks.filter(([a, b]) => b > a).map(([a, b]) => r.md.slice(a, b));
}

// ProseMirror JSON (REST format "json") -> markdown, via the same serializer.
export function pmDocToMarkdown(doc: PMNode | PMNode[] | null | undefined): string {
  const nodes = Array.isArray(doc) ? doc : doc?.type === "doc" ? doc.content ?? [] : doc ? [doc] : [];
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment("default");
  ydoc.transact(() => frag.insert(0, pmToY(nodes) as any));
  const md = fragmentToMarkdown(frag);
  ydoc.destroy();
  return md;
}

export function markdownToPmDoc(md: string): PMNode {
  const content = parseMarkdown(md);
  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

// ---- parser: markdown -> ProseMirror JSON --------------------------------------------

function expandTabs(line: string): string {
  // leading tabs only (Obsidian indents nested lists with tabs)
  const m = line.match(/^[\t ]*/)![0];
  if (!m.includes("\t")) return line;
  let col = 0;
  for (const ch of m) col = ch === "\t" ? col + 4 - (col % 4) : col + 1;
  return " ".repeat(col) + line.slice(m.length);
}

function indentOf(line: string): number {
  return line.match(/^ */)![0].length;
}

function isBlank(line: string): boolean {
  return line.trim() === "";
}

interface ListMarker {
  indent: number;
  ordered: boolean;
  num: number;
  contentCol: number;
  rest: string;
}

function listMarker(line: string): ListMarker | null {
  const m = line.match(/^( *)([-*+]|\d{1,9}[.)])( +|$)(.*)$/);
  if (!m) return null;
  const indent = m[1].length;
  const ordered = /\d/.test(m[2]);
  let spaces = m[3].length;
  if (spaces > 4) spaces = 1;
  if (spaces === 0) spaces = 1;
  // "---" / "***" are rules, not list items
  if (!ordered && /^ *([-*+])( *\1){2,} *$/.test(line)) return null;
  const rest = m[3].length > 4 ? " ".repeat(m[3].length - 1) + m[4] : m[4];
  return { indent, ordered, num: ordered ? parseInt(m[2], 10) : 0, contentCol: indent + m[2].length + spaces, rest };
}

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HR_RE = /^ {0,3}([-*_])( *\1){2,} *$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t](.*))?$/;
const DELIM_ROW_RE = /^ *\|? *:?-+:? *(\| *:?-+:? *)*\|? *$/;
const DIV_PH_RE = /^<div data-docmost="([^"]*)">(.*)<\/div>\s*$/;
const EMBED_LINE_RE = /^ {0,3}!\[([^\]\n]*)\]\((<[^>\n]*>|[^)\s]*)(?:\s+"[^"]*")?\)\s*$/;
const WIKI_EMBED_LINE_RE = /^ {0,3}!\[\[([^\]\n]+)\]\]\s*$/;
const FILE_LINK_LINE_RE = /^ {0,3}(?:\[\[([^\]|\n]+)(?:\|([^\]\n]*))?\]\]|\[([^\]\n]*)\]\((<[^>\n]*>|[^)\s]*)\))\s*$/;

function startsBlock(line: string, next?: string): boolean {
  if (FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line)) return true;
  if (/^ {0,3}>/.test(line)) return true;
  if (/^ {0,3}\$\$/.test(line)) return true;
  if (DIV_PH_RE.test(line) || EMBED_LINE_RE.test(line) || WIKI_EMBED_LINE_RE.test(line)) return true;
  const lm = listMarker(line);
  if (lm && lm.indent < 4 && (lm.rest.trim() !== "" || false)) return true;
  if (next !== undefined && line.includes("|") && DELIM_ROW_RE.test(next) && next.includes("-")) return true;
  return false;
}

export function parseMarkdown(md: string): PMNode[] {
  const lines = md.replace(/\r\n?/g, "\n").split("\n").map(expandTabs);
  return parseBlocks(lines);
}

function parseBlocks(lines: string[]): PMNode[] {
  const out: PMNode[] = [];
  let i = 0;
  const n = lines.length;
  while (i < n) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }

    // fenced code
    const fm = line.match(FENCE_RE);
    if (fm) {
      const ind = fm[1].length;
      const fch = fm[2][0];
      const flen = fm[2].length;
      const info = fm[3].trim();
      if (!(fch === "`" && info.includes("`"))) {
        const body: string[] = [];
        let j = i + 1;
        let closed = false;
        for (; j < n; j++) {
          const cm = lines[j].match(/^( {0,3})(`{3,}|~{3,})\s*$/);
          if (cm && cm[2][0] === fch && cm[2].length >= flen) {
            closed = true;
            break;
          }
          let l = lines[j];
          let k = 0;
          while (k < ind && l[k] === " ") k++;
          body.push(l.slice(k));
        }
        const node: PMNode = { type: "codeBlock" };
        const lang = info.split(/\s+/)[0];
        if (lang) node.attrs = { language: lang };
        const text = body.join("\n");
        if (text) node.content = [{ type: "text", text }];
        out.push(node);
        i = closed ? j + 1 : j;
        continue;
      }
    }

    // $$ math block $$
    const mm = line.match(/^ {0,3}\$\$(.*)$/);
    if (mm) {
      const restOne = mm[1];
      const single = restOne.match(/^(.*)\$\$\s*$/);
      if (single && single[1].trim()) {
        out.push({ type: "mathBlock", attrs: { text: single[1].trim() } });
        i++;
        continue;
      }
      const body: string[] = [];
      if (restOne.trim()) body.push(restOne.trim());
      let j = i + 1;
      let closed = false;
      for (; j < n; j++) {
        const cl = lines[j].match(/^(.*?)\$\$\s*$/);
        if (cl) {
          if (cl[1].trim()) body.push(cl[1]);
          closed = true;
          break;
        }
        body.push(lines[j]);
      }
      if (closed) {
        out.push({ type: "mathBlock", attrs: { text: body.join("\n") } });
        i = j + 1;
        continue;
      }
    }

    const hm = line.match(HEADING_RE);
    if (hm) {
      const node: PMNode = { type: "heading", attrs: { level: hm[1].length } };
      const content = parseInline(hm[2] ?? "", "heading");
      if (content.length) node.content = content;
      out.push(node);
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      out.push({ type: "horizontalRule" });
      i++;
      continue;
    }

    const ph = line.match(DIV_PH_RE);
    if (ph) {
      try {
        const node = JSON.parse(unescapeHtml(ph[1]));
        if (node && typeof node.type === "string") {
          out.push(node);
          i++;
          continue;
        }
      } catch {}
    }

    const em = line.match(EMBED_LINE_RE) ?? null;
    const wem = em ? null : line.match(WIKI_EMBED_LINE_RE);
    if (em || wem) {
      let alt: string;
      let target: string;
      if (em) {
        alt = em[1];
        target = em[2].startsWith("<") ? em[2].slice(1, -1) : em[2];
      } else {
        const parts = wem![1].split("|");
        target = parts[0];
        alt = parts.slice(1).join("|");
      }
      out.push(embedNode(target, alt));
      i++;
      continue;
    }

    // A line that is only a link to a FILE the resolver knows ([[x.pdf]],
    // [name](x.pdf)) becomes a native embed (attachment card), like
    // Docmost's own file links. Page links and URLs stay text.
    const fl = resolver.hrefToRemote ? line.match(FILE_LINK_LINE_RE) : null;
    if (fl) {
      const target = fl[1] !== undefined ? fl[1].trim() : fl[4].startsWith("<") ? fl[4].slice(1, -1) : fl[4];
      const label = (fl[1] !== undefined ? fl[2] : fl[3]) ?? "";
      if (target && resolver.hrefToRemote!(target)) {
        out.push(embedNode(target, label));
        i++;
        continue;
      }
    }

    // blockquote / callout / details
    if (/^ {0,3}>/.test(line)) {
      const inner: string[] = [];
      let j = i;
      while (j < n && /^ {0,3}>/.test(lines[j])) {
        inner.push(lines[j].replace(/^ {0,3}> ?/, ""));
        j++;
      }
      i = j;
      const head = inner[0].match(/^\[!([A-Za-z0-9_-]+)\]([+-]?)[ \t]*(.*)$/);
      if (head) {
        const kind = head[1].toLowerCase();
        if (kind === "details") {
          const summary: PMNode = { type: "detailsSummary" };
          const sc = parseInline(head[3], "heading");
          if (sc.length) summary.content = sc;
          let body = parseBlocks(inner.slice(1));
          if (!body.length) body = [{ type: "paragraph" }];
          const node: PMNode = {
            type: "details",
            content: [summary, { type: "detailsContent", content: body }],
          };
          if (head[2] === "+") node.attrs = { open: true };
          out.push(node);
          continue;
        }
        const type = CALLOUT_TYPES.has(kind) ? kind : CALLOUT_ALIASES[kind] ?? "info";
        const bodyLines = inner.slice(1);
        if (head[3].trim()) bodyLines.unshift(head[3]);
        let body = parseBlocks(bodyLines);
        if (!body.length) body = [{ type: "paragraph" }];
        out.push({ type: "callout", attrs: { type }, content: body });
        continue;
      }
      let body = parseBlocks(inner);
      if (!body.length) body = [{ type: "paragraph" }];
      out.push({ type: "blockquote", content: body });
      continue;
    }

    // GFM table
    if (i + 1 < n && line.includes("|") && DELIM_ROW_RE.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const header = splitRow(line);
      const cols = header.length;
      const rows: string[][] = [];
      let j = i + 2;
      while (j < n && !isBlank(lines[j]) && lines[j].includes("|")) {
        rows.push(splitRow(lines[j]));
        j++;
      }
      i = j;
      const mkRow = (cells: string[], kind: string): PMNode => ({
        type: "tableRow",
        content: Array.from({ length: cols }, (_, c) => {
          const inl = parseInline(cells[c] ?? "", "cell");
          const p: PMNode = { type: "paragraph" };
          if (inl.length) p.content = inl;
          return { type: kind, attrs: { colspan: 1, rowspan: 1 }, content: [p] };
        }),
      });
      const tableRows: PMNode[] = [];
      const headerless = header.every((c) => c.trim() === "");
      if (!headerless) tableRows.push(mkRow(header, "tableHeader"));
      for (const r of rows) tableRows.push(mkRow(r, "tableCell"));
      if (!tableRows.length) tableRows.push(mkRow(header, "tableCell"));
      out.push({ type: "table", content: tableRows });
      continue;
    }

    // lists
    const lm = listMarker(line);
    if (lm) {
      const [nodes, next] = parseList(lines, i, lm);
      out.push(...nodes);
      i = next;
      continue;
    }

    // paragraph
    const para: string[] = [line];
    let j = i + 1;
    while (j < n && !isBlank(lines[j]) && !startsBlock(lines[j], lines[j + 1])) {
      para.push(lines[j]);
      j++;
    }
    i = j;
    const content = parseInline(para.join("\n"), "para");
    const p: PMNode = { type: "paragraph" };
    if (content.length) p.content = content;
    out.push(p);
  }
  return out;
}

// GFM: cells split on unescaped "|" (code spans included); "\|" becomes
// "|" before the cell's inline content is parsed.
function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) {
    let bs = 0;
    for (let k = s.length - 2; k >= 0 && s[k] === "\\"; k--) bs++;
    if (bs % 2 === 0) s = s.slice(0, -1);
  }
  const cells: string[] = [];
  let cur = "";
  for (let k = 0; k < s.length; k++) {
    const ch = s[k];
    if (ch === "\\" && s[k + 1] === "|") {
      cur += "|";
      k++;
      continue;
    }
    if (ch === "\\" && k + 1 < s.length) {
      cur += ch + s[k + 1];
      k++;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico|tiff?)$/i;
const VIDEO_EXT = /\.(mp4|webm|mov|m4v|ogv|mkv)$/i;
const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|flac|aac|opus)$/i;
const PDF_EXT = /\.pdf$/i;

function embedKind(target: string): EmbedKind {
  const path = target.split(/[?#]/)[0];
  if (IMAGE_EXT.test(path)) return "image";
  if (VIDEO_EXT.test(path)) return "video";
  if (AUDIO_EXT.test(path)) return "audio";
  if (PDF_EXT.test(path)) return "pdf";
  return "attachment";
}

function embedNode(target: string, altRaw: string): PMNode {
  let alt = altRaw;
  let width: number | null = null;
  const wm = alt.match(/^(.*?)\|(\d+)(?:x\d+)?$/);
  if (wm) {
    alt = wm[1];
    width = parseInt(wm[2], 10);
  }
  const guessed = embedKind(target);
  const r = resolver.toRemote(target, guessed);
  const kind: EmbedKind = (typeof r !== "string" && r.type) || guessed;
  const src = typeof r === "string" ? r : r.src;
  const extra = typeof r === "string" ? {} : r.attrs ?? {};
  const attrs: Record<string, any> = {};
  if (kind === "attachment") {
    attrs.url = src;
    if (alt) attrs.name = alt;
  } else if (kind === "pdf") {
    attrs.src = src;
    if (alt) attrs.name = alt;
  } else {
    attrs.src = src;
    if (alt && kind !== "audio") attrs.alt = alt;
    if (width !== null && (kind === "image" || kind === "video")) attrs.width = width;
  }
  for (const [k, v] of Object.entries(extra)) if (attrs[k] === undefined) attrs[k] = v;
  return { type: kind, attrs };
}

function parseList(lines: string[], start: number, first: ListMarker): [PMNode[], number] {
  const n = lines.length;
  type Item = { lines: string[]; task: boolean; checked: boolean };
  const items: Item[] = [];
  let i = start;
  let cur: ListMarker = first;
  const ordered = first.ordered;
  while (i < n) {
    const m = listMarker(lines[i]);
    if (!m || m.ordered !== ordered || m.indent >= cur.contentCol || (items.length && m.indent > cur.indent + 3)) {
      if (items.length) break;
    }
    const mk = m!;
    cur = mk;
    const itemLines: string[] = [mk.rest];
    let j = i + 1;
    let pendingBlank = 0;
    while (j < n) {
      const l = lines[j];
      if (isBlank(l)) {
        pendingBlank++;
        j++;
        continue;
      }
      const ind = indentOf(l);
      if (ind >= mk.contentCol) {
        for (let b = 0; b < pendingBlank; b++) itemLines.push("");
        pendingBlank = 0;
        itemLines.push(l.slice(mk.contentCol));
        j++;
        continue;
      }
      const nm = listMarker(l);
      if (nm) break; // sibling item or the end of this list
      if (pendingBlank === 0 && !startsBlock(l, lines[j + 1]) && !isBlank(itemLines[itemLines.length - 1] ?? "")) {
        // lazy paragraph continuation
        itemLines.push(l.trimStart());
        j++;
        continue;
      }
      break;
    }
    let task = false;
    let checked = false;
    if (!ordered) {
      const tm = itemLines[0].match(/^\[([ xX])\](?: (.*)|$)/);
      if (tm) {
        task = true;
        checked = tm[1] !== " ";
        itemLines[0] = tm[2] ?? "";
      }
    }
    items.push({ lines: itemLines, task, checked });
    // continue with the next sibling only if it is a marker of this list
    let k = j;
    while (k < n && isBlank(lines[k])) k++;
    const nm = k < n ? listMarker(lines[k]) : null;
    if (!nm || nm.ordered !== ordered || nm.indent >= mk.contentCol) {
      i = j;
      break;
    }
    i = k;
  }

  const nodes: PMNode[] = [];
  let group: PMNode | null = null;
  for (const it of items) {
    let body = parseBlocks(it.lines);
    if (!body.length || body[0].type !== "paragraph") body = [{ type: "paragraph" }, ...body];
    const listType = ordered ? "orderedList" : it.task ? "taskList" : "bulletList";
    if (!group || group.type !== listType) {
      group = { type: listType, content: [] };
      if (ordered) group.attrs = { start: nodes.length === 0 ? first.num : 1 };
      nodes.push(group);
    }
    const item: PMNode = it.task
      ? { type: "taskItem", attrs: { checked: it.checked }, content: body }
      : { type: "listItem", content: body };
    group.content!.push(item);
  }
  return [nodes, i];
}

// ---- inline parser ------------------------------------------------------------------

function addMark(marks: PMMark[], m: PMMark): PMMark[] {
  if (m.type === "code") return [m, ...marks.filter((x) => x.type === "link")];
  if (marks.some((x) => x.type === "code")) return marks;
  return [...marks.filter((x) => x.type !== m.type), m];
}

function isWs(ch: string | undefined): boolean {
  return ch === undefined || ch === "" || /\s/.test(ch);
}

function isAlnum(ch: string | undefined): boolean {
  return !!ch && /[\p{L}\p{N}]/u.test(ch);
}

// Index of the closing delimiter for an emphasis-like run opened at `from`
// (just past the opener), skipping escapes and code spans. -1 if none.
function findCloser(s: string, from: number, delim: string, word: boolean): number {
  let k = from;
  let escapedAt = -1;
  while (k < s.length) {
    const ch = s[k];
    if (ch === "\\") {
      escapedAt = k + 1;
      k += 2;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (s[k + run] === "`") run++;
      const close = s.indexOf("`".repeat(run), k + run);
      if (close >= 0) {
        k = close + run;
        continue;
      }
      k += run;
      continue;
    }
    if (s.startsWith(delim, k) && k > from && !isWs(s[k - 1]) && (s[k - 1] !== delim[0] || escapedAt === k - 1)) {
      const dch = delim[0];
      let run = 0;
      while (s[k + run] === dch) run++;
      if (run === delim.length) {
        if (!word || !isAlnum(s[k + run])) return k;
      } else if (run === 3 || run > delim.length + 1) {
        // "***": an inner mark closes first, this one on the last chars
        const c2 = k + run - delim.length;
        if (!word || !isAlnum(s[c2 + delim.length])) return c2;
      }
      // a run of the other emphasis kind ("**" while closing "*")
      k += run;
      continue;
    }
    k++;
  }
  return -1;
}

function parseInline(s: string, mode: InlineMode | "para", marks: PMMark[] = []): PMNode[] {
  const out: PMNode[] = [];
  let buf = "";
  const flush = () => {
    if (!buf) return;
    const last = out[out.length - 1];
    if (last && last.type === "text" && JSON.stringify(last.marks ?? []) === JSON.stringify(marks)) last.text += buf;
    else {
      const t: PMNode = { type: "text", text: buf };
      if (marks.length) t.marks = marks;
      out.push(t);
    }
    buf = "";
  };
  const pushNodes = (nodes: PMNode[]) => {
    flush();
    for (const nd of nodes) {
      const last = out[out.length - 1];
      if (
        nd.type === "text" &&
        last &&
        last.type === "text" &&
        JSON.stringify(last.marks ?? []) === JSON.stringify(nd.marks ?? [])
      )
        last.text = (last.text ?? "") + (nd.text ?? "");
      else out.push(nd);
    }
  };

  let i = 0;
  while (i < s.length) {
    const ch = s[i];

    if (ch === "\\" && i + 1 < s.length && ASCII_PUNCT.test(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (ch === "\n") {
      pushNodes([{ type: "hardBreak" }]);
      i++;
      continue;
    }
    if (ch === "<") {
      if (/^<br\s*\/?>/i.test(s.slice(i, i + 6))) {
        const m = s.slice(i).match(/^<br\s*\/?>/i)!;
        pushNodes([{ type: "hardBreak" }]);
        i += m[0].length;
        continue;
      }
      const ph = s.slice(i).match(/^<span data-docmost="([^"]*)">([\s\S]*?)<\/span>/);
      if (ph) {
        try {
          const node = JSON.parse(unescapeHtml(ph[1]));
          if (node && typeof node.type === "string") {
            pushNodes([node]);
            i += ph[0].length;
            continue;
          }
        } catch {}
      }
      const tag = s.slice(i).match(/^<(u|sub|sup|mark)>/);
      if (tag) {
        const close = `</${tag[1]}>`;
        const end = s.indexOf(close, i + tag[0].length);
        if (end > 0) {
          const type =
            tag[1] === "u" ? "underline" : tag[1] === "sub" ? "subscript" : tag[1] === "sup" ? "superscript" : "highlight";
          pushNodes(parseInline(s.slice(i + tag[0].length, end), mode, addMark(marks, { type })));
          i = end + close.length;
          continue;
        }
      }
    }
    if (ch === "`") {
      let run = 1;
      while (s[i + run] === "`") run++;
      const fence = "`".repeat(run);
      let close = -1;
      let k = i + run;
      while (k < s.length) {
        const f = s.indexOf(fence, k);
        if (f < 0) break;
        if (s[f + run] !== "`" && s[f - 1] !== "`") {
          close = f;
          break;
        }
        k = f + 1;
        while (s[k] === "`") k++;
      }
      if (close >= 0) {
        let code = s.slice(i + run, close).replace(/\n/g, " ");
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
        if (code) pushNodes([{ type: "text", text: code, marks: addMark(marks, { type: "code" }) }]);
        i = close + run;
        continue;
      }
      buf += fence;
      i += run;
      continue;
    }
    if (ch === "$" && s[i + 1] !== "$" && !isWs(s[i + 1])) {
      let k = i + 1;
      let close = -1;
      while (k < s.length) {
        if (s[k] === "\\") {
          k += 2;
          continue;
        }
        if (s[k] === "\n") break;
        if (s[k] === "$") {
          if (!isWs(s[k - 1]) && !/\d/.test(s[k + 1] ?? "")) close = k;
          break;
        }
        k++;
      }
      if (close > i + 1) {
        pushNodes([{ type: "mathInline", attrs: { text: s.slice(i + 1, close) } }]);
        i = close + 1;
        continue;
      }
    }
    if (ch === "[" && s[i + 1] === "[") {
      const end = s.indexOf("]]", i + 2);
      if (end > 0 && !s.slice(i + 2, end).includes("\n")) {
        const inner = s.slice(i + 2, end);
        const [target, ...labelParts] = inner.split("|");
        const page = linkToPage(target.split("#")[0].trim());
        if (page) {
          const label = labelParts.join("|") || page.label || target;
          pushNodes([
            {
              type: "mention",
              attrs: {
                id: randomId(),
                label,
                entityType: "page",
                entityId: page.pageId,
                ...(page.slugId ? { slugId: page.slugId } : {}),
              },
            },
          ]);
          i = end + 2;
          continue;
        }
        const fileHref = resolver.hrefToRemote ? resolver.hrefToRemote(target.trim()) : null;
        if (fileHref) {
          const label = labelParts.join("|") || target.trim();
          pushNodes(parseInline(label, mode, addMark(marks, { type: "link", attrs: { href: fileHref } })));
          i = end + 2;
          continue;
        }
        buf += "[[" + inner + "]]";
        i = end + 2;
        continue;
      }
    }
    if (ch === "[") {
      const link = matchLink(s, i);
      if (link) {
        const href = (resolver.hrefToRemote && resolver.hrefToRemote(link.href)) || link.href;
        pushNodes(parseInline(link.text, mode, addMark(marks, { type: "link", attrs: { href } })));
        i = link.end;
        continue;
      }
    }
    // emphasis-like delimiters
    const delims: Array<[string, string, boolean]> = [
      ["**", "bold", false],
      ["__", "bold", true],
      ["~~", "strike", false],
      ["==", "highlight", false],
      ["*", "italic", false],
      ["_", "italic", true],
    ];
    let matched = false;
    for (const [d, type, word] of delims) {
      if (!s.startsWith(d, i)) continue;
      if (isWs(s[i + d.length])) continue;
      if (word && isAlnum(s[i - 1])) continue;
      const close = findCloser(s, i + d.length, d, word);
      if (close < 0) continue;
      pushNodes(parseInline(s.slice(i + d.length, close), mode, addMark(marks, { type })));
      i = close + d.length;
      matched = true;
      break;
    }
    if (matched) continue;
    buf += ch;
    i++;
  }
  flush();
  return out;
}

function matchLink(s: string, i: number): { text: string; href: string; end: number } | null {
  // [text](dest) with balanced brackets in text
  let depth = 0;
  let k = i;
  for (; k < s.length; k++) {
    const ch = s[k];
    if (ch === "\\") {
      k++;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (s[k + run] === "`") run++;
      const close = s.indexOf("`".repeat(run), k + run);
      if (close > 0) k = close + run - 1;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) break;
    } else if (ch === "\n" && s[k + 1] === "\n") return null;
  }
  if (depth !== 0 || s[k + 1] !== "(") return null;
  const text = s.slice(i + 1, k);
  let p = k + 2;
  let href = "";
  if (s[p] === "<") {
    const end = s.indexOf(">", p);
    if (end < 0) return null;
    href = s.slice(p + 1, end);
    p = end + 1;
  } else {
    let par = 0;
    const st = p;
    while (p < s.length && !/\s/.test(s[p])) {
      if (s[p] === "\\") {
        p += 2;
        continue;
      }
      if (s[p] === "(") par++;
      else if (s[p] === ")") {
        if (par === 0) break;
        par--;
      }
      p++;
    }
    href = s.slice(st, p).replace(/\\([!-\/:-@\[-`{-~])/g, "$1");
  }
  // optional title
  const tm = s.slice(p).match(/^\s+"[^"]*"/);
  if (tm) p += tm[0].length;
  while (s[p] === " ") p++;
  if (s[p] !== ")") return null;
  return { text, href, end: p + 1 };
}

function randomId(): string {
  const c: any = (globalThis as any).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export { parseInline as _parseInline };

// ---- Yjs position <-> markdown offset ----------------------------------------------
//
// Awareness cursors are (Y type, index) pairs; the Obsidian editor speaks
// markdown offsets. Both directions use the serializer's position maps, so
// syntax characters (`**`, `- `, `> `, escapes) are accounted for exactly.

export function yPositionToMdOffset(frag: Y.XmlFragment, type: any, index: number): number | null {
  const r = serializeFragment(frag, true);
  if (type instanceof Y.XmlText) {
    const arr = r.textMap.get(type);
    if (!arr) return null;
    const v = arr[Math.max(0, Math.min(index, arr.length - 1))];
    return v >= 0 ? v : null;
  }
  const arr = r.elMap.get(type);
  if (!arr) return null;
  let i = Math.max(0, Math.min(index, arr.length - 1));
  // unrecorded boundary → nearest recorded one before it
  while (i > 0 && arr[i] < 0) i--;
  return arr[i] >= 0 ? arr[i] : null;
}

export function mdOffsetToYPosition(
  frag: Y.XmlFragment,
  offset: number,
): { type: Y.AbstractType<any>; index: number } | null {
  const r = serializeFragment(frag, true);
  let best: { type: Y.AbstractType<any>; index: number; d: number } | null = null;
  for (const [t, arr] of r.textMap) {
    const len = arr.length - 1;
    const a = arr[0];
    const b = arr[len];
    if (a < 0 || b < 0) continue;
    if (offset >= a && offset <= b) {
      // largest k with arr[k] <= offset; positions inside syntax between
      // two characters snap to the boundary after the earlier one
      let lo = 0;
      let hi = len;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (arr[mid] <= offset) lo = mid;
        else hi = mid - 1;
      }
      const idx = arr[lo] === offset ? lo : Math.min(len, lo + 1);
      return { type: t, index: idx };
    }
    const d = offset < a ? a - offset : offset - b;
    if (!best || d < best.d) best = { type: t, index: offset < a ? 0 : len, d };
  }
  if (best) return { type: best.type, index: best.index };
  // no text at all: nearest empty textblock
  for (const [el, arr] of r.elMap) {
    if (!(el instanceof Y.XmlElement) || !TEXTBLOCKS.has(el.nodeName)) continue;
    const d = Math.abs((arr[0] ?? 0) - offset);
    if (!best || d < best.d) best = { type: el, index: 0, d };
  }
  return best ? { type: best.type, index: best.index } : null;
}

// ---- applying markdown to a live fragment ------------------------------------------
//
// Parse the new markdown into a scratch Y doc, then patch the live fragment
// towards it with the smallest change we can find:
//   1. children are aligned by their markdown (LCS); equal ones are untouched,
//   2. a changed node of the same type is patched in place (attributes markdown
//      carries are updated; ids, colours, comment marks etc. are kept),
//   3. inline content is diffed character by character,
//   4. anything else is replaced.
// Empty top-level paragraphs (Docmost spacing) are invisible in markdown and
// never deleted by this.

export function applyMarkdown(frag: Y.XmlFragment, md: string): void {
  const scratch = new Y.Doc();
  const sfrag = scratch.getXmlFragment("default");
  scratch.transact(() => sfrag.insert(0, pmToY(parseMarkdown(md)) as any));
  const doc = frag.doc;
  const run = () => {
    patchChildren(frag, sfrag, true);
    if (frag.length === 0) frag.insert(0, [new Y.XmlElement("paragraph")]);
  };
  if (doc) doc.transact(run);
  else run();
  scratch.destroy();
}

function sigOf(node: any, cache: Map<any, string>): string {
  let s = cache.get(node);
  if (s === undefined) {
    s = node instanceof Y.XmlElement ? node.nodeName + "\u0000" + nodeToMarkdown(node) : "#text\u0000" + node.toString();
    cache.set(node, s);
  }
  return s;
}

function cloneNode(n: any): any {
  return n.clone();
}

function lcs(a: string[], b: string[]): Array<[number, number]> {
  // prefix / suffix trimming first; the middle is usually tiny
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const pairs: Array<[number, number]> = [];
  for (let k = 0; k < p; k++) pairs.push([k, k]);
  const A = a.slice(p, a.length - s);
  const B = b.slice(p, b.length - s);
  if (A.length && B.length && A.length * B.length <= 4_000_000) {
    const m = A.length;
    const n = B.length;
    const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--)
      for (let j = n - 1; j >= 0; j--)
        dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (A[i] === B[j]) {
        pairs.push([p + i, p + j]);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
      else j++;
    }
  }
  for (let k = 0; k < s; k++) pairs.push([a.length - s + k, b.length - s + k]);
  return pairs;
}

function children(parent: any): any[] {
  const out: any[] = [];
  for (let i = 0; i < parent.length; i++) out.push(parent.get(i));
  return out;
}

function patchChildren(oldP: any, newP: any, top: boolean): void {
  const cache = new Map<any, string>();
  const oldAll = children(oldP);
  const newKids = children(newP);
  // indices (into oldAll) of children that take part in the alignment;
  // at the top level, empty paragraphs (Docmost spacing) are left alone
  const oldIdx: number[] = [];
  for (let i = 0; i < oldAll.length; i++) if (!(top && isEmptyParagraph(oldAll[i]))) oldIdx.push(i);
  const newIdx: number[] = [];
  for (let i = 0; i < newKids.length; i++) if (!(top && isEmptyParagraph(newKids[i]))) newIdx.push(i);
  const oldSig = oldIdx.map((i) => sigOf(oldAll[i], cache));
  const newSig = newIdx.map((i) => sigOf(newKids[i], cache));
  const pairs = lcs(oldSig, newSig);

  // gaps between anchors, as ranges of the filtered lists
  type Gap = { o0: number; o1: number; n0: number; n1: number };
  const gaps: Gap[] = [];
  let po = 0;
  let pn = 0;
  for (const [a, b] of [...pairs, [oldSig.length, newSig.length] as [number, number]]) {
    if (a > po || b > pn) gaps.push({ o0: po, o1: a, n0: pn, n1: b });
    po = a + 1;
    pn = b + 1;
  }

  // apply from the last gap backwards so earlier indices stay valid
  for (let g = gaps.length - 1; g >= 0; g--) {
    const { o0, o1, n0, n1 } = gaps[g];
    const olds = oldIdx.slice(o0, o1); // indices into the live parent
    const news = newIdx.slice(n0, n1).map((i) => newKids[i]);
    // pair up same-typed nodes from the start of the gap and patch them
    let k = 0;
    while (k < olds.length && k < news.length && patchNode(oldAll[olds[k]], news[k])) k++;
    for (let d = olds.length - 1; d >= k; d--) oldP.delete(olds[d], 1);
    if (k < news.length) {
      let at: number;
      if (k > 0) at = olds[k - 1] + 1;
      else if (olds.length) at = olds[0];
      else if (o0 > 0) at = oldIdx[o0 - 1] + 1;
      else at = oldIdx.length ? oldIdx[0] : oldAll.length;
      oldP.insert(at, news.slice(k).map(cloneNode));
    }
  }
}

function attrEq(a: any, b: any): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return String(a) === String(b);
}

function patchNode(old: any, neu: any): boolean {
  if (!(old instanceof Y.XmlElement) || !(neu instanceof Y.XmlElement)) return false;
  const name = old.nodeName;
  if (name !== neu.nodeName || !KNOWN.has(name)) return false;
  if (name === "table" && !tableShapeOk(old)) return false;
  if (name === "details" && (old.length !== 2 || neu.length !== 2)) return false;
  for (const [k, removable] of REP_ATTRS[name] ?? []) {
    const nv = neu.getAttribute(k) as any;
    const ov = old.getAttribute(k) as any;
    if (nv === undefined || nv === null) {
      if (removable && ov !== undefined && ov !== null) old.removeAttribute(k);
    } else if (!attrEq(ov, nv)) old.setAttribute(k, nv);
  }
  if (TEXTBLOCKS.has(name)) patchInline(old, neu);
  else if (CONTAINERS.has(name)) patchChildren(old, neu, false);
  return true;
}

// ---- inline diff ----------------------------------------------------------------------

type Item =
  | { kind: "c"; ch: string; key: string; attrs: Record<string, any>; child: number; off: number }
  | { kind: "a"; key: string; child: number };

function inlineItems(el: Y.XmlElement): Item[] {
  const items: Item[] = [];
  for (let ci = 0; ci < el.length; ci++) {
    const c = el.get(ci) as any;
    if (c instanceof Y.XmlText) {
      let off = 0;
      for (const op of c.toDelta() as any[]) {
        if (typeof op.insert !== "string") continue;
        const attrs = op.attributes ?? {};
        const key = JSON.stringify(repMarks(attrs));
        for (let k = 0; k < op.insert.length; k++) {
          const ch = op.insert[k];
          items.push({ kind: "c", ch, key: ch + key, attrs, child: ci, off });
          off++;
        }
      }
    } else if (c instanceof Y.XmlElement) {
      const pm = normalizeInlineForSig(yToPm(c));
      items.push({ kind: "a", key: "\u0001" + c.nodeName + JSON.stringify(pm[0]?.attrs ?? {}), child: ci });
    }
  }
  return items;
}

function patchInline(old: Y.XmlElement, neu: Y.XmlElement): void {
  const A = inlineItems(old);
  const B = inlineItems(neu);
  let p = 0;
  while (p < A.length && p < B.length && A[p].key === B[p].key) p++;
  let s = 0;
  while (s < A.length - p && s < B.length - p && A[A.length - 1 - s].key === B[B.length - 1 - s].key) s++;
  const delA = A.slice(p, A.length - s);
  const insB = B.slice(p, B.length - s);
  if (!delA.length && !insB.length) return;

  const atoms = insB.some((x) => x.kind === "a") || delA.some((x) => x.kind === "a");
  // where plain characters go: an existing text child + offset
  let target: { child: number; off: number } | null = null;
  if (!atoms) {
    const at = A[p];
    const before = A[p - 1];
    if (at && at.kind === "c") target = { child: at.child, off: at.off };
    else if (before && before.kind === "c") target = { child: before.child, off: before.off + 1 };
  }
  if (atoms || (!target && A.length > 0)) {
    // structural inline change (atoms added/removed, or text between atoms
    // with no text node to extend): rebuild this node's inline content
    if (old.length) old.delete(0, old.length);
    const kids = children(neu).map(cloneNode);
    if (kids.length) old.insert(0, kids);
    return;
  }

  // delete removed characters, last first
  const byChild = new Map<number, Array<{ off: number; len: number }>>();
  for (const it of delA) {
    if (it.kind !== "c") continue;
    const arr = byChild.get(it.child) ?? [];
    const last = arr[arr.length - 1];
    if (last && last.off + last.len === it.off) last.len++;
    else arr.push({ off: it.off, len: 1 });
    byChild.set(it.child, arr);
  }
  for (const ci of [...byChild.keys()].sort((a, b) => b - a)) {
    const t = old.get(ci) as Y.XmlText;
    const ranges = byChild.get(ci)!;
    for (let r = ranges.length - 1; r >= 0; r--) t.delete(ranges[r].off, ranges[r].len);
  }

  if (insB.length) {
    let t: Y.XmlText;
    let off: number;
    let fresh = false;
    if (target) {
      t = old.get(target.child) as Y.XmlText;
      off = target.off;
    } else {
      t = new Y.XmlText();
      off = 0;
      fresh = true;
    }
    const runs: Array<{ text: string; attrs: Record<string, any> }> = [];
    for (const it of insB as Array<Extract<Item, { kind: "c" }>>) {
      const last = runs[runs.length - 1];
      if (last && JSON.stringify(last.attrs) === JSON.stringify(it.attrs)) last.text += it.ch;
      else runs.push({ text: it.ch, attrs: it.attrs });
    }
    for (const r of runs) {
      t.insert(off, r.text, { ...r.attrs });
      off += r.text.length;
    }
    if (fresh) old.insert(0, [t]);
  }
  // drop text children left empty
  for (let ci = old.length - 1; ci >= 0; ci--) {
    const c = old.get(ci) as any;
    if (c instanceof Y.XmlText && c.length === 0) old.delete(ci, 1);
  }
}
