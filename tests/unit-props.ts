// Property tests for the markdown <-> Docmost document mapping (no server).
// Instead of single examples, every property is checked over a corpus of
// documents AND over seeded random documents, so whole classes of bugs
// (lossy round trips, caret drift, churn) fail here first.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/unit-props.ts
//      SEED=123 N=2000 … for a longer / different random run

import * as Y from "yjs";
import {
  applyMarkdown,
  fragmentToMarkdown,
  mdOffsetToYPosition,
  offsetMapper,
  markdownToPmDoc,
  parseMarkdown,
  pmDocToMarkdown,
  rebaseEditorText,
  setLinkResolver,
  yPositionToMdOffset,
} from "../src/markdown";
import { suite, test, assert, assertEq, summary } from "./harness";

const PAGE = "0195f3a2-1111-7222-8333-444455556666";
const resolver = {
  toLocal: (s: string) => s,
  toRemote: (s: string) => s,
  pageToLink: (id: string) => (id === PAGE ? "Other Note" : id),
  linkToPage: (t: string) => (t === "Other Note" ? { pageId: PAGE, label: "Other Note" } : null),
} as any;

function live(md: string): { doc: Y.Doc; frag: Y.XmlFragment } {
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment("default");
  applyMarkdown(frag, md);
  return { doc, frag };
}
function updatesDuring(doc: Y.Doc, fn: () => void): number {
  let n = 0;
  const h = () => n++;
  doc.on("update", h);
  fn();
  doc.off("update", h);
  return n;
}

// What real notes look like: every construct, empty lines everywhere.
export const CORPUS = [
  "a\n\nb",
  "a\n\n\nb",
  "\n# Intro\n\n\n\ntext\n\n",
  "Hello **world** and *friends* with `code` and ~~gone~~ and ==mark==.",
  "- one\n- two\n- three",
  "1. one\n2. two\n3. three",
  "- [ ] task\n- [x] done",
  "- a\n  - nested\n    - deeper\n- b",
  "- a\n\n\n- b",
  "1. a\n\n<!-- -->\n\n1. b",
  "> quote line\n> second",
  "> [!warning]\n> careful here",
  "| a | b |\n| --- | --- |\n| c | d |",
  "```js\nconst x = 1;\n\n\nreturn x;\n```",
  "# H1\n\n## H2\n\n### H3\n\ntext",
  "see [[Other Note]] and ![[Other Note]] here",
  "![[Other Note]]",
  "[[Other Note#Section]] and ![[Other Note#Part two]]",
  "\\![[Other Note]]",
  "![[Unknown Page]]",
  "a [link](https://example.com) b",
  "line one\nline two",
  "$$\nx^2\n$$",
  "inline $x$ math",
  "---\n\ntext after rule",
  "text\n\n---\n\nmore",
  "- a\n\n\n  continued",
  "x\n",
  "x\n\n",
];

// ---- seeded random documents -------------------------------------------------
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomDoc(r: () => number): string {
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)];
  const word = () => pick(["alpha", "beta", "gamma", "delta", "x", "Hello", "two words", "a1", "end."]);
  const inline = () => {
    const parts: string[] = [];
    const n = 1 + Math.floor(r() * 4);
    for (let i = 0; i < n; i++) {
      const w = word();
      parts.push(pick([w, w, `**${w}**`, `*${w}*`, `\`${w}\``, `[[Other Note]]`, `![[Other Note]]`, `[[Other Note#Sec]]`, `[${w}](https://e.com)`]));
    }
    return parts.join(" ");
  };
  const block = (): string =>
    pick([
      () => inline(),
      () => inline(),
      () => `# ${word()}`,
      () => `## ${word()}`,
      () => Array.from({ length: 1 + Math.floor(r() * 3) }, () => `- ${inline()}`).join("\n"),
      () => Array.from({ length: 1 + Math.floor(r() * 3) }, (_, i) => `${i + 1}. ${inline()}`).join("\n"),
      () => Array.from({ length: 1 + Math.floor(r() * 3) }, () => `- [${r() < 0.5 ? " " : "x"}] ${inline()}`).join("\n"),
      () => `- ${word()}\n  - ${word()}`,
      () => `> ${inline()}`,
      () => `> [!note]\n> ${inline()}`,
      () => "```\n" + word() + (r() < 0.3 ? "\n\n\n" + word() : "") + "\n```",
      () => `| ${word()} | ${word()} |\n| --- | --- |\n| ${word()} | ${word()} |`,
    ])();
  const n = 1 + Math.floor(r() * 6);
  let md = r() < 0.2 ? "\n".repeat(1 + Math.floor(r() * 2)) : "";
  for (let i = 0; i < n; i++) {
    if (i) md += "\n\n" + "\n".repeat(r() < 0.3 ? Math.floor(r() * 3) : 0);
    md += block();
  }
  if (r() < 0.2) md += "\n".repeat(1 + Math.floor(r() * 2));
  return md;
}

const SEED = Number(process.env.SEED ?? 20261204);
const N = Number(process.env.N ?? 400);
function allDocs(): string[] {
  const r = rng(SEED);
  return [...CORPUS, ...Array.from({ length: N }, () => randomDoc(r))];
}

// lines of md that hold Docmost text (a caret there must stay on that line)
function textLines(md: string, frag: Y.XmlFragment): Set<number> {
  const lines = new Set<number>();
  const lineOf = (o: number) => md.slice(0, o).split("\n").length - 1;
  for (let o = 0; o <= md.length; o++) {
    const y = mdOffsetToYPosition(frag, o);
    if (!y) continue;
    const back = yPositionToMdOffset(frag, y.type, y.index);
    if (back === o) lines.add(lineOf(o));
  }
  return lines;
}

export async function run(): Promise<void> {
  setLinkResolver(resolver);
  try {
    suite("props: markdown is a faithful spelling of the Docmost document");

    await test(`round trip is a fixed point, and re-applying changes nothing (${CORPUS.length} + ${N} docs, seed ${SEED})`, () => {
      for (const md0 of allDocs()) {
        const { doc, frag } = live(md0);
        const md1 = fragmentToMarkdown(frag);
        // what Obsidian shows parses back to the same document…
        const { frag: f2 } = live(md1);
        assertEq(fragmentToMarkdown(f2), md1, `fixed point for ${JSON.stringify(md0)}`);
        // …and saving it again sends nothing to Docmost
        assertEq(updatesDuring(doc, () => applyMarkdown(frag, md1)), 0, `no churn for ${JSON.stringify(md0)}`);
      }
    });

    await test("what the user wrote survives exactly (corpus)", () => {
      // canonical spellings must come back byte for byte
      for (const md of CORPUS) {
        if (md === "- a\n\n\n  continued") continue; // not representable (documented)
        assertEq(fragmentToMarkdown(live(md).frag), md, `exact ${JSON.stringify(md)}`);
      }
    });

    await test("blank lines = empty Docmost paragraphs, one for one", () => {
      for (const md0 of allDocs()) {
        const { frag } = live(md0);
        const md = fragmentToMarkdown(frag);
        // count top-level empty paragraphs vs extra blank lines outside code
        let empties = 0;
        for (let i = 0; i < frag.length; i++) {
          const c = frag.get(i) as any;
          if (c instanceof Y.XmlElement && c.nodeName === "paragraph" && c.length === 0) empties++;
        }
        const body = md.replace(/```[\s\S]*?```/g, "C").replace(/\$\$[\s\S]*?\$\$/g, "M");
        const lead = body.match(/^\n*/)![0].length;
        // (at the end every newline is an empty line, as in Obsidian's editor)
        const trail = body.length > lead ? body.match(/\n*$/)![0].length : 0;
        let mid = 0;
        for (const m of body.slice(lead, body.length - trail).matchAll(/\n{3,}(?=\S)/g)) mid += m[0].length - 2;
        assertEq(lead + trail + mid, empties, `blank lines vs empty paragraphs in ${JSON.stringify(md)}`);
      }
    });

    suite("props: carets land where the user sees them");

    await test("every Docmost caret position shows in Obsidian and maps back to itself", () => {
      for (const md0 of allDocs()) {
        const { frag } = live(md0);
        const md = fragmentToMarkdown(frag);
        const visit = (n: any) => {
          if (n instanceof Y.XmlText) {
            for (let k = 0; k <= n.length; k++) {
              const o = yPositionToMdOffset(frag, n, k);
              assert(o !== null, `no offset for text ${JSON.stringify(n.toString())}@${k} in ${JSON.stringify(md)}`);
              const y = mdOffsetToYPosition(frag, o!)!;
              const same = y.type === n && y.index === k;
              // two Docmost positions may share one markdown spot (end of a
              // text and start of the next); then they must map to it
              assert(same || yPositionToMdOffset(frag, y.type, y.index) === o, `text ${JSON.stringify(n.toString())}@${k} -> md ${o} -> elsewhere, in ${JSON.stringify(md)}`);
            }
          } else if (n instanceof Y.XmlElement) {
            if (n.nodeName === "paragraph" && n.length === 0) {
              const o = yPositionToMdOffset(frag, n, 0)!;
              const y = mdOffsetToYPosition(frag, o)!;
              assert(y.type === n, `empty line at md ${o} maps elsewhere in ${JSON.stringify(md)}`);
            }
            n.toArray().forEach(visit);
          }
        };
        frag.toArray().forEach(visit);
      }
    });

    await test("every Obsidian caret after a Docmost character comes back there (only hidden syntax between)", () => {
      for (const md0 of allDocs()) {
        const { frag } = live(md0);
        const md = fragmentToMarkdown(frag);
        // md offsets that ARE Docmost characters
        const charAt = new Set<number>();
        const visit = (n: any) => {
          if (n instanceof Y.XmlText) {
            for (let k = 0; k < n.length; k++) charAt.add(yPositionToMdOffset(frag, n, k)!);
          } else if (n instanceof Y.XmlElement) n.toArray().forEach(visit);
        };
        frag.toArray().forEach(visit);
        for (const c of charAt) {
          const o = c + (md[c] === "\\" ? 2 : 1); // caret right after that character
          const y = mdOffsetToYPosition(frag, o)!;
          const back = yPositionToMdOffset(frag, y.type, y.index)!;
          if (back === o) continue;
          const between = md.slice(Math.min(o, back), Math.max(o, back));
          const syntaxOnly = /^[*_`~=\\[]+$/.test(between) || /^\]\([^)\n]*\)$/.test(between) || /^\]\]$/.test(between) || /^\$$/.test(between);
          assert(syntaxOnly, `caret after ${JSON.stringify(md.slice(Math.max(0, o - 6), o))} came back at ${JSON.stringify(md.slice(Math.max(0, back - 6), back))}| in ${JSON.stringify(md)}`);
        }
      }
    });

    await test("a caret on a line Docmost has (list marker, empty line, heading mark) stays on that line", () => {
      for (const md0 of allDocs()) {
        const { frag } = live(md0);
        const md = fragmentToMarkdown(frag);
        const has = textLines(md, frag);
        const lineOf = (o: number) => md.slice(0, o).split("\n").length - 1;
        for (let o = 0; o <= md.length; o++) {
          const ln = lineOf(o);
          if (!has.has(ln)) continue; // fences, table rule, callout title: no Docmost line
          const y = mdOffsetToYPosition(frag, o)!;
          const back = yPositionToMdOffset(frag, y.type, y.index)!;
          assertEq(lineOf(back), ln, `caret at ${o} (line ${ln} ${JSON.stringify(md.split("\n")[ln])}) in ${JSON.stringify(md)}`);
        }
      }
    });

    await test("carets survive Obsidian's own spellings (tabs, * bullets, loose lists)", () => {
      const variants = [
        "- a\n\t- nested\n\t\t- deeper\n- b",
        "* star\n* bullets",
        "+ plus\n+ list",
        "- a\n\n- b\n\n- c",
        "-   wide\n-   gap",
        "- [ ] t1\n\t- [x] t2",
        "1) one\n2) two",
        "__bold__ and _it_",
        // tight blocks Obsidian lets you type; Docmost separates them
        "1. first\n2. second\n- [ ] todo item\n## Heading here\n\nplain end",
      ];
      for (const ed of variants) {
        const { frag } = live(ed);
        const shared = fragmentToMarkdown(frag);
        const toShared = offsetMapper(ed, shared);
        const toEd = offsetMapper(shared, ed);
        for (let o = 0; o <= ed.length; o++) {
          if (!/[a-z]/.test(ed[o - 1] ?? "")) continue;
          if (ed[o - 2] === "[" && ed[o] === "]") continue; // the x of a [x] checkbox
          const y = mdOffsetToYPosition(frag, toShared(o))!;
          const back = toEd(yPositionToMdOffset(frag, y.type, y.index)!);
          // and a caret at a line start stays at that line's start
          if (ed[o] !== undefined) {
            const ls = ed.lastIndexOf("\n", o - 1) + 1;
            const m = toShared(ls);
            assert(m === 0 || shared[m - 1] === "\n", `line start ${JSON.stringify(ed.slice(ls, ls + 12))} -> mid-line ${JSON.stringify(shared.slice(m - 6, m) + "|" + shared.slice(m, m + 6))}`);
          }
          assertEq(back, o, `caret after ${JSON.stringify(ed.slice(Math.max(0, o - 6), o))} in ${JSON.stringify(ed)} (shared ${JSON.stringify(shared)})`);
        }
      }
    });

    suite("props: Obsidian-only syntax stays invisible in Docmost");

    await test("![[Page]] is a plain page mention in Docmost and keeps its ! in Obsidian", () => {
      const { frag } = live("x ![[Other Note]] y [[Other Note]] z");
      const p = frag.get(0) as Y.XmlElement;
      const text = p.toArray().filter((c) => c instanceof Y.XmlText).map((c) => c.toString()).join("");
      assert(!text.includes("!") && !text.includes("[["), "no link syntax in Docmost text: " + JSON.stringify(text));
      const mentions = p.toArray().filter((c: any) => c.nodeName === "mention") as Y.XmlElement[];
      assertEq(mentions.length, 2, "two mentions");
      assertEq(mentions.map((m) => m.getAttribute("label")), ["Other Note", "Other Note"], "same label");
      assertEq(fragmentToMarkdown(frag), "x ![[Other Note]] y [[Other Note]] z", "obsidian keeps the difference");
      // toggling the ! updates the document
      applyMarkdown(frag, "x [[Other Note]] y [[Other Note]] z");
      assertEq(fragmentToMarkdown(frag), "x [[Other Note]] y [[Other Note]] z", "! removed");
    });

    await test("no Obsidian syntax leaks into Docmost text (random docs)", () => {
      for (const md0 of allDocs()) {
        const { frag } = live(md0);
        const texts: string[] = [];
        const walk = (n: any) => {
          if (n instanceof Y.XmlText) texts.push(n.toString());
          else if (n instanceof Y.XmlElement && n.nodeName !== "codeBlock") n.toArray().forEach(walk);
        };
        frag.toArray().forEach(walk);
        const t = texts.join("\n");
        assert(!/\[\[Other Note\]\]/.test(t), `resolvable wikilink left as text in ${JSON.stringify(md0)}: ${JSON.stringify(t)}`);
        assert(!/(^|\n)(#{1,6} |- |\d+\. |> )/.test(t), `block syntax left as text in ${JSON.stringify(md0)}: ${JSON.stringify(t)}`);
      }
    });

    suite("props: every line is what Obsidian's editor shows it as");

    await test("line rules recorded from Obsidian 1.15's editor (markers need a space, one marker per line, no lazy list lines)", () => {
      // [markdown, what Obsidian shows per line] — kinds: p, ul, ol, task, task-x, h1.., quote
      const OBSIDIAN: Array<[string, string[]]> = [
        ["-", ["p:-"]], ["*", ["p:*"]], ["+", ["p:+"]], ["1.", ["p:1."]], ["1)", ["p:1)"]],
        ["- ", ["ul:"]], ["* ", ["ul:"]], ["1. ", ["ol:"]], ["1) a", ["ol:a"]], ["-\tx", ["ul:x"]],
        ["- [ ]", ["ul:[ ]"]], ["- [x]", ["ul:[x]"]], ["- []", ["ul:[]"]], ["- [", ["ul:["]], ["- [ ]x", ["ul:[ ]x"]],
        ["- [ ] ", ["task:"]], ["- [ ] t", ["task:t"]], ["- [ ]\tx", ["task:x"]], ["* [ ] t", ["task:t"]],
        ["#", ["h1:"]], ["# ", ["h1:"]], ["##", ["h2:"]], ["#x", ["p:#x"]], ["#\tx", ["p:#\tx"]], [" # x", ["p: # x"]],
        [">", ["quote:"]], ["> ", ["quote:"]], [" > x", ["quote:x"]],
        ["- asd\n- asdasd\n-", ["ul:asd", "ul:asdasd", "p:-"]],
        ["- asd\n-a", ["ul:asd", "p:-a"]], ["- asd\ncontinued", ["ul:asd", "p:continued"]],
        ["text\n- ", ["p:text", "ul:"]], ["text\n-", ["p:text\n-"]], ["text\n1. ", ["p:text", "ol:"]],
        ["- - x", ["ul:- x"]], ["- 1. x", ["ul:1. x"]], ["- > x", ["ul:> x"]], ["- # x", ["ul:# x"]], ["1. - x", ["ol:- x"]], ["- [ ] - x", ["task:- x"]],
        [" - x", ["ul:x"]], ["   - x", ["ul:x"]], ["    - x", ["p:    - x"]], ["\t- x", ["p:\t- x"]],
        // Enter inside a quote: a new, empty quoted line
        ["> quoted\n> ", ["quote:quoted", "quote:"]], ["> a\n>\n>\n> b", ["quote:a", "quote:", "quote:b"]], ["> \n> a", ["quote:", "quote:a"]], ["> quoted\nplain", ["quote:quoted\nplain"]],
        // a plain line right after ANY quote line is quoted (probed in Obsidian 1.15)
        ["> \nafter", ["quote:", "quote:after"]], ["> \n\nafter", ["quote:", "p:after"]], ["> quote\n- x", ["quote:quote", "ul:x"]], ["> quote\n# h", ["quote:quote", "h1:h"]],
        ["- [ ] t\nnext", ["task:t", "p:next"]],
        // one tab before text (no marker) leaves the list; a tab before a marker nests
        ["- item\n\ttwo", ["ul:item", "p:\ttwo"]], ["- item\n\n\n\ttwo", ["ul:item", "p:", "p:\ttwo"]], ["two words\n\n\n\txx", ["p:two words", "p:", "p:\txx"]], ["> q\n![[Plans]]", ["quote:q", "p:![[Plans]]"]], ["> q\n![[Plans]] x", ["quote:q\n![[Plans]] x"]], ["1. num\n\n\n\t- b", ["ol:num", "p:", "ul:b"]], ["- a\n\n\n  - b", ["ul:a", "p:", "ul:b"]], ["- a\n\n  - b", ["ul:a", "ul:b"]], ["p\n\n\tab \n\t\n\n\t- - ", ["p:p", "p:\tab ", "p:", "p:\t- - "]], ["> q\n\t   - x", ["quote:q\n- x"]], ["> q\n    - x", ["quote:q\n- x"]], ["1. a\n\tb", ["ol:a", "p:\tb"]],
        ["- a\n\t- b", ["ul:a", "ul:b"]], ["- item\n  two", ["ul:item\ntwo"]], ["- a\n\t\tc", ["ul:a\nc"]], ["- a\n \tb", ["ul:a\nb"]],
        ["x\n  - nested\n\t  e", ["p:x", "ul:nested", "p:\t  e"]],
        // an empty marker line with an indented line under it: two lines
        ["- \n  ords", ["ul:", "p:ords"]], ["- a\n- \n  b", ["ul:a", "ul:", "p:b"]],
        // a numbered checkbox is a checkbox
        ["1. [x] done", ["task:done"]], ["1. [ ] ", ["task:"]], ["1. a\n2. [ ] b\n3. c", ["ol:a", "task:b", "ol:c"]],
      ];
      const kinds = (md: string): string[] => {
        const out: string[] = [];
        // (a continuation line's leading whitespace is not part of its kind)
        const text = (n: any): string => (n.content ?? []).map((c: any) => (c.type === "text" ? c.text : c.type === "hardBreak" ? "\n" : text(c))).join("").replace(/\n[ \t]+/g, "\n");
        const walk = (n: any) => {
          if (n.type === "paragraph") out.push("p:" + text(n));
          else if (n.type === "heading") out.push(`h${n.attrs.level}:` + text(n));
          else if (n.type === "blockquote") for (const c of n.content ?? []) out.push("quote:" + text(c));
          else if (n.type === "bulletList" || n.type === "orderedList" || n.type === "taskList")
            for (const it of n.content ?? []) {
              const k = n.type === "taskList" ? "task" : n.type === "orderedList" ? "ol" : "ul";
              out.push(`${k}:` + text(it.content?.[0] ?? {}));
              for (const c of (it.content ?? []).slice(1)) walk(c);
            }
          else out.push(n.type);
        };
        for (const n of parseMarkdown(md)) walk(n);
        return out;
      };
      const bad: string[] = [];
      for (const [md, want] of OBSIDIAN) {
        const got = kinds(md);
        if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`${JSON.stringify(md)}: Obsidian ${JSON.stringify(want)}, Docmost ${JSON.stringify(got)}`);
      }
      assertEq(bad, [], "lines that look different in Docmost");
    });

    await test("Enter at the end of a note's last line: Docmost gets that empty line and the caret is on it, both ways", () => {
      for (const body of ["asdasdasdasd", "- one\n- two", "# head", "> quote", "x\n\ny"]) {
        for (const enters of [1, 2, 3]) {
          const md = body + "\n".repeat(enters);
          const d = new Y.Doc(); const f = d.getXmlFragment("default"); applyMarkdown(f, md);
          assertEq(fragmentToMarkdown(f), md, `${JSON.stringify(md)} round trip`);
          const last = f.get(f.length - 1) as Y.XmlElement;
          assert(last.nodeName === "paragraph" && last.length === 0, `${JSON.stringify(md)} ends with an empty Docmost line`);
          const pos = mdOffsetToYPosition(f, md.length)!;
          assert(pos.type === last, `caret at the end of ${JSON.stringify(md)} is in the last empty line`);
          assertEq(yPositionToMdOffset(f, last, 0), md.length, `Docmost caret in the last empty line of ${JSON.stringify(md)}`);
        }
      }
    });

    await test("a Docmost line starting with spaces then -, +, >, 1. stays plain text (not a bullet or quote in Obsidian)", () => {
      for (const t of [" - - ab ", " - ab", "  - ab", "   - x", " + x", " > ab", " 1. ab", " 2) ab", " - [ ] x", " # ab"]) {
        for (const wrap of ["p", "after-break", "li"]) {
          const T = (x: string) => ({ type: "text", text: x });
          const para = wrap === "after-break" ? { type: "paragraph", content: [T("first"), { type: "hardBreak" }, T(t)] } : { type: "paragraph", content: [T(t)] };
          const block = wrap === "li" ? { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [T("item")] }, para] }] } : para;
          const md = pmDocToMarkdown({ type: "doc", content: [block] } as any);
          const back = parseMarkdown(md);
          assertEq(JSON.stringify(back), JSON.stringify([block]), `${JSON.stringify(t)} (${wrap}) via ${JSON.stringify(md)}`);
        }
      }
    });

    await test("empty lines inside a bullet (before its sub-bullets or a second paragraph) survive both ways, and a caret on one is on that Docmost line", () => {
      const P = (x?: string) => ({ type: "paragraph", ...(x ? { content: [{ type: "text", text: x }] } : {}) });
      const ul = (...items: any[]) => ({ type: "bulletList", content: items.map((c) => ({ type: "listItem", content: c })) });
      for (const [inner, want] of [
        [[P("a"), P(), ul([P("b")])], "- a\n\n\n  - b"],
        [[P("a"), P(), P(), ul([P("b")])], "- a\n\n\n\n  - b"],
        [[P("a"), P(), P("b")], "- a\n\n\n  b"],
        [[P("a"), ul([P("b")]), P(), ul([P("c")])], "- a\n  - b\n\n\n  - c"],
        [[P("a"), ul([P("b")])], "- a\n  - b"],
      ] as Array<[any[], string]>) {
        const doc = { type: "doc", content: [ul(inner)] };
        const md = pmDocToMarkdown(doc as any);
        assertEq(md, want, "spelling");
        assertEq(JSON.stringify(parseMarkdown(md)), JSON.stringify(doc.content), `${JSON.stringify(md)} reads back`);
        // the caret on each blank line beyond the separator is in an empty paragraph
        const d = new Y.Doc(); const f = d.getXmlFragment("default"); applyMarkdown(f, md);
        const lines = md.split("\n");
        let off = 0;
        lines.forEach((l, k) => {
          if (k > 0 && !l && !lines[k - 1]) {
            const pos = mdOffsetToYPosition(f, off)!;
            assert((pos.type as any).nodeName === "paragraph" && (pos.type as any).length === 0, `caret on blank line ${k} of ${JSON.stringify(md)} is in an empty Docmost line`);
          }
          off += l.length + 1;
        });
      }
    });

    await test("Shift+Enter in Docmost followed by only spaces keeps the break and the spaces (paragraph, list, quote)", () => {
      const T = (t: string) => ({ type: "text", text: t });
      const para = (c: any[]) => ({ type: "paragraph", content: c });
      for (const tail of [" ", "   ", "\t"]) {
        const inner = [T("nested "), { type: "hardBreak" }, T(tail)];
        for (const doc of [
          { type: "doc", content: [para(inner)] },
          { type: "doc", content: [{ type: "bulletList", content: [{ type: "listItem", content: [para(inner)] }] }] },
          { type: "doc", content: [{ type: "blockquote", content: [para(inner)] }] },
          { type: "doc", content: [para([...inner, { type: "hardBreak" }, T("x")])] },
        ]) {
          const md = pmDocToMarkdown(doc as any);
          const again = pmDocToMarkdown({ type: "doc", content: parseMarkdown(md) } as any);
          assertEq(again, md, `${JSON.stringify(md)} reads back the same`);
          assert(JSON.stringify(parseMarkdown(md)).includes("hardBreak"), `${JSON.stringify(md)} keeps its break`);
        }
      }
      // a line of only a tab or spaces, then Shift+Enter, then text
      for (const ws of ["\t", " ", "  "]) {
        const doc = { type: "doc", content: [para([T(ws), { type: "hardBreak" }, T("ab ")])] };
        const md = pmDocToMarkdown(doc as any);
        assertEq(JSON.stringify(parseMarkdown(md)), JSON.stringify(doc.content), `${JSON.stringify(ws)} then a break reads back via ${JSON.stringify(md)}`);
        const doc2 = { type: "doc", content: [para([T("a"), { type: "hardBreak" }, T(ws), { type: "hardBreak" }, T("b")])] };
        const md2 = pmDocToMarkdown(doc2 as any);
        assertEq(JSON.stringify(parseMarkdown(md2)), JSON.stringify(doc2.content), `a middle line of ${JSON.stringify(ws)} reads back via ${JSON.stringify(md2)}`);
      }
      // the older spelling (a line of only the space entity, left when the
      // Obsidian user joins two lines) reads as the space Obsidian shows
      assertEq(JSON.stringify(parseMarkdown("task words\n&#32;")), JSON.stringify([para([T("task words"), { type: "hardBreak" }, T(" ")])]), "space entity after a break");
    });

    await test("a Docmost line holding only spaces (a line started with a space) survives the round trip", () => {
      for (const ws of [" ", "  ", " \t"]) {
        const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }, { type: "paragraph" }, { type: "paragraph", content: [{ type: "text", text: ws }] }, { type: "paragraph", content: [{ type: "text", text: "b" }] }] };
        const md = pmDocToMarkdown(doc as any);
        assertEq(JSON.stringify(markdownToPmDoc(md).content), JSON.stringify(doc.content), `round trip of ${JSON.stringify(ws)} via ${JSON.stringify(md)}`);
      }
    });

    await test("a caret at the start of a line right after a list/heading stays at the start of that line's text", () => {
      for (const [E, o] of [["- \n[x] x\n", 3], ["- \nabc", 3], ["- a\nabc", 4], ["# \nabc", 3]] as [string, number][]) {
        const d = new Y.Doc();
        const f = d.getXmlFragment("default");
        applyMarkdown(f, E);
        const sh = fragmentToMarkdown(f);
        const r = mdOffsetToYPosition(f, offsetMapper(E, sh)(o))!;
        assertEq(r.type instanceof Y.XmlText ? r.type.toString().slice(r.index, r.index + 3) : (r.type as any).nodeName, E.slice(o, o + 3), `caret in ${JSON.stringify(E)} at ${o}`);
      }
    });

    await test("a caret next to a link or line break shows there in Docmost (start/end of a line that is only a link)", () => {
      for (const E of ["text\n![[Other Note]]", "text\n[[Other Note]] tail", "[[Other Note]]\nnext", "a [[Other Note]]\n[[Other Note]]", "- [[Other Note]]", "# [[Other Note]]"]) {
        const { frag } = live(E);
        const sh = fragmentToMarkdown(frag);
        const lines = sh.split("\n");
        let base = 0;
        for (const l of lines) {
          for (const o of [base, base + l.length]) {
            const pos = mdOffsetToYPosition(frag, o);
            assert(pos, "a place");
            const back = yPositionToMdOffset(frag, pos!.type, pos!.index)!;
            // same line, same side of the link
            const mark = (x: number) => JSON.stringify(sh.slice(0, x) + "|" + sh.slice(x));
            const lineStart = sh.lastIndexOf("\n", o - 1) + 1;
            const prefix = (sh.slice(lineStart).match(/^(?:- |# )/)?.[0].length ?? 0);
            assert(back === o || (o === lineStart && back === lineStart + prefix), `caret ${mark(o)} came back as ${mark(back)}`);
          }
          base += l.length + 1;
        }
      }
    });

    await test("a caret on a blank line lands on an empty Docmost line next to it, never at the end of the bullet above", () => {
      for (const E of ["- asd\n- asdasdasdasd\n\n\n", "- a\n\n\ntext", "- a\n\n\n\n\ntext", "a\n\n\nb", "# h\n\n\n", "> q\n\n\nx", "- [ ] t\n\n\n\nend"]) {
        const { frag } = live(E);
        const sh = fragmentToMarkdown(frag);
        const lines = sh.split("\n");
        let base = 0;
        // blank runs: [first line, last line]
        for (let i = 0; i < lines.length; i++) {
          const o = base;
          base += lines[i].length + 1;
          if (lines[i].trim() || i === 0) continue;
          let a = i; while (a > 0 && !lines[a - 1].trim()) a--;
          let b = i; while (b < lines.length - 1 && !lines[b + 1].trim()) b++;
          const runLines = b - a + 1;
          const pos = mdOffsetToYPosition(frag, o)!;
          const isEmpty = pos.type instanceof Y.XmlElement && (pos.type as Y.XmlElement).length === 0;
          // a run of one blank line between blocks has no Docmost line; longer runs do
          const hasEmpty = runLines > 1 || b === lines.length - 1;
          if (hasEmpty) assert(isEmpty, `caret on blank line ${i} of ${JSON.stringify(sh)} (from ${JSON.stringify(E)}) went to ${(pos.type as any).nodeName ?? JSON.stringify((pos.type as any).toString())}:${pos.index}`);
        }
      }
    });

    await test("text the other user adds after a line break at the end of a paragraph is a new line in Obsidian, not `<br>text`", () => {
      for (const [ed, md, want] of [
        ["> quote words<br>\n\nx", "> quote words\n> more\n\nx", "> quote words\n> more\n\nx"],
        ["para<br>\n\nx", "para\nmore\n\nx", "para\nmore\n\nx"],
        ["- item<br>\n\nx", "- item\n  more\n\nx", "- item\n  more\n\nx"],
        ["# head<br>\n\nx", "# head<br>more\n\nx", "# head<br>more\n\nx"],
      ]) {
        // the editor still spells the break `<br>` (it was at the end)
        const got = rebaseEditorText(ed, ed, md);
        assertEq(got, want, `editor ${JSON.stringify(ed)} + ${JSON.stringify(md)}`);
      }
    });

    await test("a caret at the start of a line's text, after indentation spelled differently (tab vs spaces), stays before that text", () => {
      for (const [ed, sh, word] of [
        ["> quote words\n- \n\t words\n- \n\nx", "> quote words\n\n- \n\n     words\n- \n\nx", "words"],
        ["- a\n\tb text\n", "- a\n  b text", "b text"],
      ]) {
        const at = ed.indexOf(word, ed.indexOf("\n"));
        // anywhere inside the line's indentation, or right before its text
        const ls = ed.lastIndexOf("\n", at - 1) + 1;
        for (let o = ls + 1; o <= at; o++) {
          const m = offsetMapper(ed, sh)(o);
          assertEq(sh.slice(m, m + word.length), word, `caret ${JSON.stringify(ed.slice(0, o) + "|" + ed.slice(o))} → ${JSON.stringify(sh.slice(0, m) + "|" + sh.slice(m))}`);
        }
      }
    });

    await test("a Docmost caret in a line its user emptied (word by word) shows on that line", () => {
      const d = new Y.Doc();
      const f = d.getXmlFragment("default");
      applyMarkdown(f, "a\n\nmid words\n\nend");
      const t = (f.get(1) as Y.XmlElement).get(0) as Y.XmlText;
      t.delete(0, t.length);
      const md = fragmentToMarkdown(f);
      const o = yPositionToMdOffset(f, t, 0);
      assert(o !== null, "has a place");
      assertEq(JSON.stringify(md.slice(0, o!) + "|" + md.slice(o!)), JSON.stringify("a\n\n|\nend"), "on the empty line");
    });

    await test("a caret in an empty note has a place in the (empty) Docmost page", () => {
      const d = new Y.Doc();
      const f = d.getXmlFragment("default");
      applyMarkdown(f, "x");
      applyMarkdown(f, "");
      const r = mdOffsetToYPosition(f, 0);
      assertEq(r ? (r.type as any).nodeName + ":" + r.index : null, "paragraph:0", "caret stop");
    });

    suite("props: Docmost updates never rewrite what the Obsidian user typed");

    await test("random typing, then a Docmost echo and a Docmost edit elsewhere: the typed text stays verbatim", () => {
      let seed = 99173;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      // realistic typing must never be rewritten; garbage (lone *, _, `,
      // |, \, [ jammed into emphasis) may fall back to Docmost's spelling,
      // but an echo still never rewrites and the meaning is always kept
      const REAL = ["- ", "-", " ", "1. ", "1.", "[ ] ", "[x] ", "# ", "#", "> ", ">", "ab", "x", " word", "\n", "\n", "\n\n", "\t", "+ ", "* ", "_it_", "*em*", "**b**", "`c`", "[[Other Note]]", "![[Other Note]]", "==hi=="];
      const GARBAGE = [...REAL, "*", "=", "|", "_", "**", "`", "~", "[", "]", "!", "\\"];
      const problems: string[] = [];
      const once = (t: string) => pmDocToMarkdown(markdownToPmDoc(t));
      const norm = (t: string) => { for (let k = 0; k < 5; k++) { const u = once(t); if (u === t) break; t = u; } return t; };
      for (let run = 0; run < 800 && problems.length < 6; run++) {
        const garbage = run % 2 === 1;
        const toks = garbage ? GARBAGE : REAL;
        const { frag } = live("");
        let ed = "";
        let lastAt = 0;
        for (let step = 0; step < 20; step++) {
          let pos = Math.floor(rnd() * (ed.length + 1));
          if (!garbage) {
            // people type at the end or the start of a line
            const starts = [0, ...[...ed.matchAll(/\n/g)].map((m) => m.index! + 1)];
            const ln = Math.floor(rnd() * starts.length);
            const lineEnd = ed.indexOf("\n", starts[ln]);
            pos = rnd() < 0.75 ? (lineEnd < 0 ? ed.length : lineEnd) : starts[ln];
          }
          if (rnd() < 0.2 && ed.length) {
            // backspace: anywhere in garbage mode; realistic = the last
            // character just typed
            ed = garbage ? ed.slice(0, Math.max(0, pos - 1)) + ed.slice(pos) : ed.slice(0, lastAt - 1) + ed.slice(lastAt);
            lastAt = Math.max(0, lastAt - 1);
          } else {
            const t = toks[Math.floor(rnd() * toks.length)];
            ed = ed.slice(0, pos) + t + ed.slice(pos);
            lastAt = pos + t.length;
          }
          applyMarkdown(frag, ed); // the keystroke reaches the shared doc
          const prev = fragmentToMarkdown(frag);
          // 1. Docmost tidies the document without changing it
          const echo = rebaseEditorText(ed, prev, prev);
          if (echo !== ed) { problems.push(`echo rewrote ${JSON.stringify(ed)} -> ${JSON.stringify(echo)}`); break; }
          // 2. the Docmost user adds a paragraph at the end (an edit of the
          //    shared document itself, as Docmost makes it)
          const d2 = new Y.Doc();
          Y.applyUpdate(d2, Y.encodeStateAsUpdate(frag.doc!));
          const f2 = d2.getXmlFragment("default");
          const para = new Y.XmlElement("paragraph");
          para.insert(0, [new Y.XmlText("remote words")]);
          f2.push([para]);
          const md = fragmentToMarkdown(f2);
          const res = rebaseEditorText(ed, prev, md);
          if (norm(res) !== norm(md)) { problems.push(`result means something else: ${JSON.stringify(ed)} + edit -> ${JSON.stringify(res)}`); break; }
          const kept = ed.replace(/\s+$/, "");
          if (garbage) continue;
          if (!res.startsWith(kept) && res !== md) { problems.push(`typed text rewritten: ${JSON.stringify(ed)} -> ${JSON.stringify(res)}`); break; }
          if (res === md && md !== ed && !res.startsWith(kept)) { problems.push(`fell back to a full rewrite: ${JSON.stringify(ed)} -> ${JSON.stringify(res)}`); break; }
        }
      }
      assertEq(problems, [], "rewrites");
    });
  } finally {
    setLinkResolver(null);
  }
}

if (process.argv[1] && /unit-props/.test(process.argv[1])) {
  run().then(() => {
    const code = summary();
    setTimeout(() => process.exit(code), 100);
  });
}
