// Unit tests for src/markdown.ts (no server needed).
// Run: npx tsx --tsconfig tests/tsconfig.json tests/unit-markdown.ts

import * as Y from "yjs";
import {
  PMNode,
  applyMarkdown,
  fragmentToMarkdown,
  fragmentToPm,
  markdownToPmDoc,
  mdOffsetToYPosition,
  parseMarkdown,
  pmDocToMarkdown,
  pmToY,
  serializeFragment,
  setLinkResolver,
  yPositionToMdOffset,
} from "../src/markdown";
import { splitFrontmatter, bodyOf, withAlias } from "../src/frontmatter";
import { AttachmentManager, parseFileUrl } from "../src/attachments";
import { suite, test, assert, assertEq, summary } from "./harness";

function docFrom(nodes: PMNode[]): { doc: Y.Doc; frag: Y.XmlFragment } {
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment("default");
  doc.transact(() => frag.insert(0, pmToY(nodes) as any));
  return { doc, frag };
}

function mdRoundTrip(md: string): string {
  const { frag } = docFrom(parseMarkdown(md));
  return fragmentToMarkdown(frag);
}

function countUpdates(doc: Y.Doc, fn: () => void): number {
  let n = 0;
  const h = () => n++;
  doc.on("update", h);
  try {
    fn();
  } finally {
    doc.off("update", h);
  }
  return n;
}

const t = (text: string, marks?: Array<string | [string, any]>): PMNode => {
  const n: PMNode = { type: "text", text };
  if (marks) n.marks = marks.map((m) => (typeof m === "string" ? { type: m } : { type: m[0], attrs: m[1] }));
  return n;
};
const p = (...content: PMNode[]): PMNode => ({ type: "paragraph", attrs: { id: "p" + Math.random().toString(36).slice(2, 8) }, content });

// A document shaped exactly like what Docmost's editor stores (taken from a
// live dump: ids on paragraphs/headings, full link attrs, highlight colour...).
function docmostDoc(): PMNode[] {
  return [
    { type: "heading", attrs: { id: "h1", level: 2 }, content: [t("Head")] },
    p(
      t("plain "),
      t("bold", ["bold"]),
      t(" "),
      t("it", ["italic"]),
      t(" "),
      t("st", ["strike"]),
      t(" "),
      t("cd", ["code"]),
      t(" "),
      t("lnk", [["link", { href: "https://x.com", target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, internal: false }]]),
      t(" "),
      t("un", ["underline"]),
      t(" "),
      t("hl", [["highlight", { color: "", colorName: null }]]),
      t(" "),
      t("sb", ["subscript"]),
      t("sp", ["superscript"]),
      { type: "hardBreak" },
      t("after break"),
    ),
    { type: "paragraph" },
    {
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [p(t("one")), { type: "bulletList", content: [{ type: "listItem", content: [p(t("nested"))] }] }],
        },
        { type: "listItem", content: [p(t("two"))] },
      ],
    },
    { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem", content: [p(t("three"))] }] },
    {
      type: "taskList",
      content: [
        { type: "taskItem", attrs: { checked: true }, content: [p(t("done"))] },
        { type: "taskItem", attrs: { checked: false }, content: [p(t("todo"))] },
      ],
    },
    {
      type: "table",
      content: [
        {
          type: "tableRow",
          content: [
            { type: "tableHeader", attrs: { colspan: 1, rowspan: 1 }, content: [p(t("A"))] },
            { type: "tableHeader", attrs: { colspan: 1, rowspan: 1, colwidth: [120] }, content: [p(t("B"))] },
          ],
        },
        {
          type: "tableRow",
          content: [
            { type: "tableCell", attrs: { colspan: 1, rowspan: 1 }, content: [p(t("1 | pipe"))] },
            { type: "tableCell", attrs: { colspan: 1, rowspan: 1 }, content: [p(t("2", ["bold"]))] },
          ],
        },
      ],
    },
    { type: "callout", attrs: { type: "warning" }, content: [p(t("careful"))] },
    { type: "mathBlock", attrs: { text: "E=mc^2" } },
    p(t("inline "), { type: "mathInline", attrs: { text: "x^2" } }, t(" math")),
    { type: "image", attrs: { src: "/api/files/abc/pic.png", align: "center", alt: "pic", attachmentId: "abc", width: 300 } },
    { type: "codeBlock", attrs: { language: "js" }, content: [t("let a = 1;\n\nlet b = 2;")] },
    { type: "blockquote", content: [p(t("quote"))] },
    { type: "horizontalRule" },
    {
      type: "details",
      attrs: { open: false },
      content: [
        { type: "detailsSummary", content: [t("Sum")] },
        { type: "detailsContent", content: [p(t("hidden body"))] },
      ],
    },
    { type: "drawio", attrs: { src: "/api/files/d/diagram.drawio.svg", title: "Diagram", attachmentId: "d" } },
    p(
      t("hi "),
      { type: "mention", attrs: { id: "m1", label: "Alice", entityType: "user", entityId: "u-1" } },
      t(" see "),
      {
        type: "mention",
        attrs: { id: "m2", label: "Other page", entityType: "page", entityId: "0195f3a2-1111-7222-8333-444455556666", slugId: "abc" },
      },
    ),
    { type: "attachment", attrs: { url: "/api/files/f1/report.zip", name: "report.zip", attachmentId: "f1" } },
    { type: "paragraph" },
  ];
}

export async function run(): Promise<void> {
  suite("markdown: md -> nodes -> md");

  const cases: Array<[string, string]> = [
    ["paragraph", "hello world"],
    ["hard break", "line one\nline two"],
    ["headings", "# H1\n\n## H2 **b**\n\n###### H6"],
    ["bold/italic/strike/code", "a **b** *i* ~~s~~ `c` d"],
    ["nested marks", "***bi*** and **b *bi* b**"],
    ["link", "see [the site](https://example.com/a?b=c) now"],
    ["link with spaces", "see [x](<my file.md>)"],
    ["bold link", "[**x**](https://e.com)"],
    ["highlight/underline/sub/sup", "==hl== <u>un</u> H<sub>2</sub>O x<sup>2</sup>"],
    ["inline math", "area $\\pi r^2$ here"],
    ["dollar amounts stay text", "costs $5 or $6"],
    ["escapes", "\\*not italic\\* and \\[x](y)"],
    ["plain stars and underscores", "5 * 3 and snake_case_name"],
    ["bullet list", "- a\n- b\n- c"],
    ["nested list", "- a\n  - a1\n    - a11\n  - a2\n- b"],
    ["ordered list", "1. one\n2. two\n3. three"],
    ["ordered start", "5. five\n6. six"],
    ["ordered with nested bullets", "1. one\n   - x\n2. two"],
    ["task list", "- [ ] todo\n- [x] done"],
    ["nested task", "- [ ] parent\n  - [x] child"],
    ["list item with two paragraphs", "- first\n\n  second\n- next"],
    ["table", "| A | B |\n| --- | --- |\n| 1 | **2** |\n| x \\| y | `c` |"],
    ["headerless table", "|  |  |\n| --- | --- |\n| 1 | 2 |"],
    ["callout", "> [!warning]\n> careful **now**"],
    ["callout multi", "> [!info]\n> one\n>\n> - two"],
    ["details", "> [!details]- Summary\n> body"],
    ["details open", "> [!details]+ Summary\n> body"],
    ["blockquote", "> quote\n>\n> second"],
    ["nested quote list", "> - a\n> - b"],
    ["code fence", "```ts\nconst a = 1;\n\nconst b = 2;\n```"],
    ["code fence with backticks", "````\n```\ninner\n```\n````"],
    ["math block", "$$\n\\int_0^1 x\\,dx\n$$"],
    ["hr", "a\n\n---\n\nb"],
    ["image", "![alt text](/api/files/1/a.png)"],
    ["image width", "![alt|240](/api/files/1/a.png)"],
    ["video", "![clip](/api/files/2/v.mp4)"],
    ["attachment", "![report.zip](/api/files/3/report.zip)"],
    ["pdf", "![doc.pdf](/api/files/4/doc.pdf)"],
    ["page mention", "see [[0195f3a2-1111-7222-8333-444455556666|Other page]]"],
    ["unresolvable wikilink stays text", "see [[Some Note]] here"],
    ["line-start escapes", "\\# not heading\n\\- not list\n1\\. not ordered"],
    ["code in list", "- item\n\n  ```\n  code\n  ```"],
  ];
  for (const [name, md] of cases) {
    await test(name, () => assertEq(mdRoundTrip(md), md, "round trip"));
  }

  await test("Obsidian-isms normalize once, then stay stable", () => {
    const inputs = ["* a\n* b", "+ a", "__b__ _i_", "> [!note]\n> x", "> [!tip]\n> x", "1) one", "![[pic.png]]", "\t- tabbed"];
    for (const md of inputs) {
      const once = mdRoundTrip(md);
      assertEq(mdRoundTrip(once), once, `stable after normalizing ${JSON.stringify(md)} → ${JSON.stringify(once)}`);
    }
  });

  await test("node types are native Docmost nodes", () => {
    const nodes = parseMarkdown("# T\n\n- [ ] x\n\n| a |\n| --- |\n| b |\n\n> [!danger]\n> y\n\n$$\nm\n$$\n\n![i](a.png)");
    assertEq(
      nodes.map((n) => n.type),
      ["heading", "taskList", "table", "callout", "mathBlock", "image"],
      "types",
    );
    assertEq(nodes[3].attrs?.type, "danger", "callout type");
    assertEq(nodes[2].content![0].content![0].type, "tableHeader", "header cells");
  });

  await test("callout aliases map to Docmost types", () => {
    for (const [o, d] of [["note", "note"], ["tip", "success"], ["caution", "warning"], ["bug", "danger"], ["whatever", "info"]]) {
      assertEq(parseMarkdown(`> [!${o}]\n> x`)[0].attrs?.type, d, o);
    }
  });

  await test("code mark excludes other marks (TipTap rule)", () => {
    const n = parseMarkdown("**`x`**")[0].content![0];
    assertEq(n.marks!.map((m) => m.type), ["code"], "only code");
  });

  suite("markdown: Docmost doc -> md -> Docmost doc");

  await test("Docmost-shaped doc serializes to the expected markdown", () => {
    const { frag } = docFrom(docmostDoc());
    const md = fragmentToMarkdown(frag);
    const expect = [
      "## Head",
      "plain **bold** *it* ~~st~~ `cd` [lnk](https://x.com) <u>un</u> ==hl== <sub>sb</sub><sup>sp</sup>\nafter break",
      "- one\n  - nested\n- two",
      "3. three",
      "- [x] done\n- [ ] todo",
      "| A | B |\n| --- | --- |\n| 1 \\| pipe | **2** |",
      "> [!warning]\n> careful",
      "$$\nE=mc^2\n$$",
      "inline $x^2$ math",
      "![pic|300](/api/files/abc/pic.png)",
      "```js\nlet a = 1;\n\nlet b = 2;\n```",
      "> quote",
      "---",
      "> [!details]- Sum\n> hidden body",
    ];
    for (const e of expect) assert(md.includes(e), `md contains ${JSON.stringify(e)}\n--- got:\n${md}`);
    assert(/<div data-docmost="[^"]+">Diagram<\/div>/.test(md) || /<div data-docmost="[^"]+">/.test(md), "drawio placeholder");
    assert(/<span data-docmost="[^"]+">Alice<\/span>/.test(md), "user mention placeholder");
    assert(md.includes("[[0195f3a2-1111-7222-8333-444455556666|Other page]]"), "page mention as wikilink");
    assert(md.includes("![report.zip](/api/files/f1/report.zip)"), "attachment");
  });

  await test("applying a doc's own markdown changes nothing (no churn)", () => {
    const { doc, frag } = docFrom(docmostDoc());
    const md = fragmentToMarkdown(frag);
    const n = countUpdates(doc, () => applyMarkdown(frag, md));
    assertEq(n, 0, "no Yjs updates");
  });

  await test("unsupported nodes round-trip losslessly through markdown", () => {
    const { frag } = docFrom(docmostDoc());
    const md = fragmentToMarkdown(frag);
    const { frag: f2 } = docFrom(parseMarkdown(md));
    const pm = fragmentToPm(f2).content!;
    const drawio = pm.find((n) => n.type === "drawio");
    assert(drawio, "drawio recreated");
    assertEq(drawio!.attrs, { src: "/api/files/d/diagram.drawio.svg", title: "Diagram", attachmentId: "d" }, "drawio attrs");
    const user = pm.flatMap((n) => n.content ?? []).find((n) => n.type === "mention" && n.attrs?.entityType === "user");
    assertEq(user?.attrs?.entityId, "u-1", "user mention kept");
  });

  await test("md -> nodes -> md is a fixed point for the Docmost doc", () => {
    const { frag } = docFrom(docmostDoc());
    const md = fragmentToMarkdown(frag);
    assertEq(mdRoundTrip(md), md, "fixed point");
  });

  suite("markdown: minimal patching");

  await test("editing one word keeps ids, attrs and hidden marks", () => {
    const { doc, frag } = docFrom([
      { type: "heading", attrs: { id: "keep-h", level: 1, textAlign: "center" }, content: [t("Title")] },
      {
        type: "paragraph",
        attrs: { id: "keep-p" },
        content: [t("hello "), t("commented", [["comment", { commentId: "c1", resolved: false }]]), t(" world")],
      },
    ]);
    const md = fragmentToMarkdown(frag);
    assertEq(md, "# Title\n\nhello commented world", "comment mark is invisible");
    applyMarkdown(frag, md.replace("world", "there"));
    const pm = fragmentToPm(frag).content!;
    assertEq(pm[0].attrs, { id: "keep-h", level: 1, textAlign: "center" }, "heading attrs kept");
    assertEq(pm[1].attrs?.id, "keep-p", "paragraph id kept");
    const c = pm[1].content!.find((n) => n.text === "commented");
    assert(c && c.marks?.[0]?.type === "comment", "comment mark kept on untouched text");
    assertEq(fragmentToMarkdown(frag), "# Title\n\nhello commented there", "content updated");
  });

  await test("typing inside bold text keeps it bold", () => {
    const { frag } = docFrom([p(t("a "), t("bold", ["bold"]), t(" b"))]);
    applyMarkdown(frag, "a **boldest** b");
    assertEq(fragmentToMarkdown(frag), "a **boldest** b", "md");
  });

  await test("adding a block in the middle leaves neighbours' identity intact", () => {
    const { frag } = docFrom([p(t("one")), p(t("three"))]);
    const first = frag.get(0);
    const last = frag.get(1);
    applyMarkdown(frag, "one\n\ntwo\n\nthree");
    assertEq(fragmentToMarkdown(frag), "one\n\ntwo\n\nthree", "md");
    assert(frag.get(0) === first && frag.get(2) === last, "same Y elements reused");
  });

  await test("empty Docmost paragraphs are blank lines in Obsidian, and survive edits", () => {
    const { frag } = docFrom([p(t("a")), { type: "paragraph" }, p(t("b")), { type: "paragraph" }]);
    // (between blocks one extra blank line each; at the end one newline each,
    // as Obsidian's editor shows `b\n` as "b" and an empty line)
    assertEq(fragmentToMarkdown(frag), "a\n\n\nb\n", "one extra blank line per empty paragraph");
    applyMarkdown(frag, "a\n\n\nb!\n");
    assertEq(fragmentToPm(frag).content!.map((n) => n.type), ["paragraph", "paragraph", "paragraph", "paragraph"], "types");
    assertEq(fragmentToMarkdown(frag), "a\n\n\nb!\n", "md");
  });

  await test("blank lines: Obsidian <-> Docmost empty paragraphs, exact both ways", () => {
    const shape = (md: string) => parseMarkdown(md).map((n) => (n.type === "paragraph" && !n.content?.length ? "E" : n.type[0]));
    // what a Docmost user sees (E = empty paragraph) for what Obsidian shows
    const cases: Array<[string, string[]]> = [
      ["a\n\nb", ["p", "p"]],
      ["a\n\n\nb", ["p", "E", "p"]],
      ["a\n\n\n\n\nasd", ["p", "E", "E", "E", "p"]],
      ["\n# Intro\n\nx", ["E", "h", "p"]],
      ["a\n", ["p", "E"]], // Obsidian shows "a" and an empty line
      ["a\n\n", ["p", "E", "E"]],
      ["- a\n\n\n- b", ["b", "E", "b"]],
      ["```\nx\n\n\ny\n```\n\n\nz", ["c", "E", "p"]],
    ];
    for (const [md, want] of cases) {
      assertEq(shape(md), want, `shape of ${JSON.stringify(md)}`);
      assertEq(mdRoundTrip(md), md, `round trip ${JSON.stringify(md)}`);
    }
    // a Docmost-made page: [E, a, E, E, E, asd] -> exact blank lines, no churn
    const { doc, frag } = docFrom([{ type: "paragraph" }, p(t("a")), { type: "paragraph" }, { type: "paragraph" }, { type: "paragraph" }, p(t("asd"))]);
    const md = fragmentToMarkdown(frag);
    assertEq(md, "\na\n\n\n\n\nasd", "docmost spacing visible in obsidian");
    assertEq(countUpdates(doc, () => applyMarkdown(frag, md)), 0, "no churn");
    // Obsidian user deletes one blank line -> exactly one empty paragraph goes
    applyMarkdown(frag, "\na\n\n\n\nasd");
    assertEq(fragmentToPm(frag).content!.length, 5, "one empty paragraph removed");
  });

  await test("editing a list item patches only that item", () => {
    const { frag } = docFrom([
      { type: "bulletList", content: [{ type: "listItem", content: [p(t("x"))] }, { type: "listItem", content: [p(t("y"))] }] },
    ]);
    const list = frag.get(0) as Y.XmlElement;
    const item0 = list.get(0);
    applyMarkdown(frag, "- x\n- y2\n- z");
    assertEq(fragmentToMarkdown(frag), "- x\n- y2\n- z", "md");
    assert(frag.get(0) === list && list.get(0) === item0, "list and first item reused");
  });

  await test("toggling a task checkbox only flips the attribute", () => {
    const { frag } = docFrom([{ type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [p(t("a"))] }] }]);
    const item = (frag.get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    applyMarkdown(frag, "- [x] a");
    assertEq(item.getAttribute("checked") as any, true, "checked");
    assert((frag.get(0) as Y.XmlElement).get(0) === item, "same item");
  });

  await test("editing an image's alt keeps attachmentId/width", () => {
    const { frag } = docFrom([{ type: "image", attrs: { src: "/api/files/a/p.png", alt: "x", attachmentId: "a", width: "100%" } }]);
    applyMarkdown(frag, "![new alt](/api/files/a/p.png)");
    const a = (frag.get(0) as Y.XmlElement).getAttributes() as any;
    assertEq(a.alt, "new alt", "alt");
    assertEq(a.attachmentId, "a", "attachmentId");
    assertEq(a.width, "100%", "unrepresentable width kept");
  });

  await test("editing a table cell keeps column widths", () => {
    const { frag } = docFrom(docmostDoc());
    const md = fragmentToMarkdown(frag);
    applyMarkdown(frag, md.replace("| 1 \\| pipe |", "| 1 \\| pipe! |"));
    const table = fragmentToPm(frag).content!.find((n) => n.type === "table")!;
    assertEq(table.content![0].content![1].attrs?.colwidth, [120], "colwidth kept");
    assertEq(table.content![1].content![0].content![0].content![0].text, "1 | pipe!", "cell edited");
  });

  await test("empty markdown leaves one paragraph", () => {
    const { frag } = docFrom([p(t("x"))]);
    applyMarkdown(frag, "");
    assert(frag.length >= 1, "non-empty fragment");
    assertEq(fragmentToMarkdown(frag), "", "empty md");
  });

  suite("markdown: cursor mapping");

  await test("every text position maps md -> y -> md exactly", () => {
    const { frag } = docFrom(docmostDoc());
    const r = serializeFragment(frag, true);
    let checked = 0;
    for (const [tx, arr] of r.textMap) {
      for (let i = 0; i < arr.length; i++) {
        const off = yPositionToMdOffset(frag, tx, i);
        assertEq(off, arr[i], "y -> md");
        const back = mdOffsetToYPosition(frag, off!);
        assert(back, `resolved ${off}`);
        assertEq(yPositionToMdOffset(frag, back!.type, back!.index), off, `md ${off} round trip`);
        checked++;
      }
    }
    assert(checked > 100, `checked ${checked} positions`);
  });

  await test("offsets account for markup: caret after 'bo' in **bold**", () => {
    const { frag } = docFrom([p(t("x "), t("bold", ["bold"]))]);
    const md = fragmentToMarkdown(frag);
    assertEq(md, "x **bold**", "md");
    const pos = mdOffsetToYPosition(frag, md.indexOf("bold") + 2)!;
    assertEq(pos.index, 4, "y index inside 'bold'");
  });

  await test("list items map exactly, not to the block start", () => {
    const { frag } = docFrom(parseMarkdown("- one\n  - two"));
    const md = fragmentToMarkdown(frag);
    const off = md.indexOf("two") + 1;
    const pos = mdOffsetToYPosition(frag, off)!;
    assertEq(yPositionToMdOffset(frag, pos.type, pos.index), off, "nested item");
  });

  await test("empty paragraph positions resolve", () => {
    const { frag } = docFrom([p(t("a")), { type: "paragraph" }, p(t("b"))]);
    const off = yPositionToMdOffset(frag, frag.get(1), 0);
    assert(off !== null, "has an offset");
  });

  suite("markdown: REST json <-> markdown");

  await test("PM JSON doc -> markdown matches live serialization", () => {
    const { frag } = docFrom(docmostDoc());
    assertEq(pmDocToMarkdown({ type: "doc", content: docmostDoc() }), fragmentToMarkdown(frag), "same md");
  });

  await test("markdown -> PM JSON doc is a valid doc", () => {
    const d = markdownToPmDoc("");
    assertEq(d, { type: "doc", content: [{ type: "paragraph" }] }, "empty doc");
    const d2 = markdownToPmDoc("# x\n\ny");
    assertEq(d2.content!.map((n) => n.type), ["heading", "paragraph"], "types");
  });

  suite("markdown: link resolver");

  await test("resolver maps embed sources both ways", () => {
    setLinkResolver({
      toLocal: (src) => src.replace("/api/files/1/", "attachments/"),
      toRemote: (target, kind) => ({ src: target.replace("attachments/", "/api/files/1/"), attrs: { attachmentId: "1", kindSeen: kind } }),
    });
    try {
      const nodes = parseMarkdown("![a](attachments/x.png)");
      assertEq(nodes[0].attrs?.src, "/api/files/1/x.png", "toRemote src");
      assertEq(nodes[0].attrs?.attachmentId, "1", "extra attrs");
      assertEq(nodes[0].attrs?.kindSeen, "image", "kind passed");
      const { frag } = docFrom(nodes);
      assertEq(fragmentToMarkdown(frag), "![a](attachments/x.png)", "toLocal");
    } finally {
      setLinkResolver(null);
    }
  });

  await test("resolver maps wikilinks to page mentions", () => {
    setLinkResolver({
      toLocal: (s) => s,
      toRemote: (s) => s,
      pageToLink: (id) => (id === "pg1" ? "Notes/My Page" : id),
      linkToPage: (target) => (target === "Notes/My Page" ? { pageId: "pg1", slugId: "s1" } : null),
    });
    try {
      const nodes = parseMarkdown("go [[Notes/My Page|My Page]]");
      const m = nodes[0].content!.find((n) => n.type === "mention")!;
      assertEq([m.attrs?.entityId, m.attrs?.slugId, m.attrs?.label], ["pg1", "s1", "My Page"], "mention attrs");
      const { frag } = docFrom(nodes);
      assertEq(fragmentToMarkdown(frag), "go [[Notes/My Page|My Page]]", "back to wikilink");
    } finally {
      setLinkResolver(null);
    }
  });

  await test("page mention serializes by title (bare [[Title]])", () => {
    const UUID = "019e1e42-c0a3-7179-a62b-66bde3daa005";
    setLinkResolver({
      toLocal: (s) => s,
      toRemote: (s) => s,
      // engine-like: this page owns the clean title "My Page"
      pageToLink: (id, label) => (id === UUID ? "My Page" : id),
      linkToPage: (target) =>
        target === "My Page"
          ? { pageId: UUID, label: "My Page", slugId: "sg1" }
          : /^[0-9a-f-]{36}$/.test(target.replace(/\.md$/, ""))
            ? { pageId: target.replace(/\.md$/, "") }
            : null,
    });
    try {
      // Docmost mention -> markdown uses the title, not the uuid
      const nodes = parseMarkdown(`see [[${UUID}|My Page]]`);
      const men = nodes[0].content!.find((n) => n.type === "mention")!;
      assertEq(men.attrs?.entityId, UUID, "entityId resolved");
      const { frag } = docFrom([
        {
          type: "paragraph",
          content: [
            { type: "text", text: "see " },
            { type: "mention", attrs: { id: "x", entityType: "page", entityId: UUID, label: "My Page" } },
          ],
        },
      ]);
      assertEq(fragmentToMarkdown(frag), "see [[My Page]]", "serializes as [[Title]]");
    } finally {
      setLinkResolver(null);
    }
  });

  await test("[[Title]] typed in Obsidian round-trips to a page mention", () => {
    const UUID = "019e8968-a6cd-7d0e-97a0-49684e19eded";
    setLinkResolver({
      toLocal: (s) => s,
      toRemote: (s) => s,
      pageToLink: (id) => (id === UUID ? "Other" : id),
      linkToPage: (target) => (target === "Other" ? { pageId: UUID, label: "Other", slugId: "zz" } : null),
    });
    try {
      const nodes = parseMarkdown("link [[Other]] here");
      const men = nodes[0].content!.find((n) => n.type === "mention")!;
      assertEq([men.attrs?.entityType, men.attrs?.entityId, men.attrs?.slugId], ["page", UUID, "zz"], "mention attrs");
    } finally {
      setLinkResolver(null);
    }
  });

  await test("unknown [[Title]] stays plain wikilink text", () => {
    setLinkResolver({ toLocal: (s) => s, toRemote: (s) => s, pageToLink: (id) => id, linkToPage: () => null });
    try {
      assertEq(mdRoundTrip("see [[Nonexistent Page]]"), "see [[Nonexistent Page]]", "left as text");
    } finally {
      setLinkResolver(null);
    }
  });

  await test("title collision falls back to [[uuid|Title]]", () => {
    const OWNER = "019e1111-1111-7111-a111-111111111111";
    const OTHER = "019e2222-2222-7222-a222-222222222222";
    setLinkResolver({
      toLocal: (s) => s,
      toRemote: (s) => s,
      // OWNER owns "Dup"; OTHER also titled "Dup" but does not own it
      pageToLink: (id) => (id === OWNER ? "Dup" : id),
      linkToPage: (target) => (target === "Dup" ? { pageId: OWNER, label: "Dup" } : null),
    });
    try {
      const mk = (id: string) =>
        docFrom([
          {
            type: "paragraph",
            content: [{ type: "mention", attrs: { id: "x", entityType: "page", entityId: id, label: "Dup" } }],
          },
        ]).frag;
      assertEq(fragmentToMarkdown(mk(OWNER)), "[[Dup]]", "owner uses bare title");
      assertEq(fragmentToMarkdown(mk(OTHER)), `[[${OTHER}|Dup]]`, "non-owner uses uuid|label");
    } finally {
      setLinkResolver(null);
    }
  });

  suite("frontmatter: alias handling");

  await test("splitFrontmatter separates fm and body", () => {
    const raw = `---\naliases:\n  - "My Page"\n---\nhello\nworld`;
    const s = splitFrontmatter(raw);
    assertEq(s.body, "hello\nworld", "body");
    assertEq(s.fmLen, raw.length - "hello\nworld".length, "fmLen");
    assertEq(bodyOf("no frontmatter here"), "no frontmatter here", "no fm → whole string");
  });

  await test("a leading horizontal rule is not frontmatter", () => {
    // "---" with no closing fence is an HR, must stay in the body
    assertEq(bodyOf("---\njust text"), "---\njust text", "lone --- kept");
  });

  await test("withAlias refreshes title and preserves the body + other keys", () => {
    const raw = `---\ncssclass: wide\naliases:\n  - "Old"\n---\nbody text`;
    const out = withAlias(raw, "New Title");
    assertEq(bodyOf(out), "body text", "body unchanged");
    assert(out.includes('- "New Title"'), "new alias");
    assert(!out.includes('"Old"'), "old alias removed");
    assert(out.includes("cssclass: wide"), "other keys kept");
  });

  await test("adding an alias never changes the body hash", () => {
    const body = "# Heading\n\nsome **text** and a [[Link]]";
    const withFm = withAlias(body, "Some Title");
    assertEq(bodyOf(withFm), body, "body identical after aliasing");
    // round-trip: stripping then re-adding is idempotent
    assertEq(bodyOf(withAlias(withFm, "Some Title")), body, "idempotent");
  });

  await test("empty/Untitled produces no alias block", () => {
    assertEq(withAlias("plain body", ""), "plain body", "no title → no fm");
    assertEq(withAlias("plain body", "   "), "plain body", "blank title → no fm");
  });

  suite("regressions: lossless round trip");

  await test("tabs inside code fences and $$ math survive a push", () => {
    const code = "all:\n\tgcc -o x x.c\n\tstrip x";
    const { frag } = docFrom([
      { type: "codeBlock", attrs: { language: "make" }, content: [{ type: "text", text: code }] },
      { type: "mathBlock", attrs: { text: "a\n\tb" } },
      { type: "bulletList", content: [{ type: "listItem", content: [p(t("i")), { type: "codeBlock", content: [{ type: "text", text: "func f() {\n\treturn\n}" }] }] }] },
    ]);
    const md = fragmentToMarkdown(frag);
    const nodes = parseMarkdown(md);
    assertEq(nodes[0].content![0].text, code, "fence body keeps tabs");
    assertEq(nodes[1].attrs?.text, "a\n\tb", "math body keeps tabs");
    assertEq(nodes[2].content![0].content![1].content![0].text, "func f() {\n\treturn\n}", "code in list keeps tabs");
    assertEq(countUpdates(frag.doc!, () => applyMarkdown(frag, md)), 0, "no churn");
    // tab-indented Obsidian lists still nest
    const nested = parseMarkdown("- a\n\t- b\n\t\t- c");
    assertEq(nested[0].content![0].content![1].content![0].content![1].type, "bulletList", "tab nesting");
  });

  await test("file URLs with parentheses in the name are recognized", () => {
    assertEq(
      parseFileUrl("/api/files/0195f3a2-1111-7222-8333-444455556666/Screenshot_(2).png"),
      { id: "0195f3a2-1111-7222-8333-444455556666", fileName: "Screenshot_(2).png" },
      "raw parens",
    );
    assertEq(
      parseFileUrl("https://h.example/api/files/0195F3A2-1111-7222-8333-444455556666/Screenshot_%282%29.png?jwt=x")?.fileName,
      "Screenshot_(2).png",
      "encoded parens + query",
    );
    const mgr: any = new AttachmentManager({ app: {} as any, settings: {} as any, api: () => ({}) as any, suppress: () => {} });
    assertEq(
      mgr.srcOf({ attachmentId: "0195f3a2-1111-7222-8333-444455556666", fileName: "a (2).png" }),
      "/api/files/0195f3a2-1111-7222-8333-444455556666/a%20%282%29.png",
      "srcOf encodes parens",
    );
  });

  await test("swapping an embed's file replaces the node (new attachmentId)", () => {
    const A = "0195f3a2-1111-7222-8333-44445555aaaa";
    const B = "0195f3a2-1111-7222-8333-44445555bbbb";
    setLinkResolver({
      toLocal: (src) => src.replace(/^\/api\/files\/[^/]+\//, ""),
      toRemote: (target) => {
        const id = target === "a.png" ? A : B;
        return { src: `/api/files/${id}/${target}`, attrs: { attachmentId: id, size: 7 } };
      },
    });
    try {
      const { frag } = docFrom([{ type: "image", attrs: { src: `/api/files/${A}/a.png`, alt: "x", attachmentId: A, size: 1 } }]);
      applyMarkdown(frag, "![x](b.png)");
      const a = (frag.get(0) as Y.XmlElement).getAttributes() as any;
      assertEq([a.src, a.attachmentId, a.size], [`/api/files/${B}/b.png`, B, 7], "new file's attrs");
      assertEq(fragmentToMarkdown(frag), "![x](b.png)", "serializes to the new file");
      // same file, new alt: still patched in place
      const { frag: f2 } = docFrom([{ type: "image", attrs: { src: `/api/files/${A}/a.png`, alt: "x", attachmentId: A, width: "100%" } }]);
      applyMarkdown(f2, "![y](a.png)");
      const a2 = (f2.get(0) as Y.XmlElement).getAttributes() as any;
      assertEq([a2.alt, a2.width], ["y", "100%"], "same file patched");
    } finally {
      setLinkResolver(null);
    }
  });

  await test("Docmost callout types default/note/info round-trip as themselves", () => {
    for (const type of ["default", "info", "note", "success", "warning", "danger"]) {
      const { frag } = docFrom([{ type: "callout", attrs: { type }, content: [p(t("x"))] }]);
      const md = fragmentToMarkdown(frag);
      assertEq(parseMarkdown(md)[0].attrs?.type, type, type);
    }
  });

  await test("a body starting with a horizontal rule is not frontmatter", () => {
    const body = "---\n\nIntro\n\n---\n\nRest";
    assertEq(bodyOf(body), body, "HR ... HR kept in the body");
    assertEq(bodyOf("---\n\n---\n\nRest"), "---\n\n---\n\nRest", "two rules kept");
    assertEq(bodyOf("---\ntags: [a]\nlist:\n  - x\n- y\n---\nbody"), "body", "real YAML still split");
    assertEq(bodyOf(withAlias(body, "Title")), body, "aliasing an HR-led body keeps it");
  });

  await test("two same-kind lists split by an empty paragraph stay separate", () => {
    const li = (s: string): PMNode => ({ type: "listItem", content: [p(t(s))] });
    for (const type of ["orderedList", "bulletList"]) {
      const attrs = type === "orderedList" ? { start: 1 } : undefined;
      const { doc, frag } = docFrom([
        { type, attrs, content: [li("a")] },
        { type: "paragraph" },
        { type, attrs, content: [li("b")] },
      ]);
      const md = fragmentToMarkdown(frag);
      assertEq(parseMarkdown(md).map((n) => n.type), [type, "paragraph", type], `${type} parses as two lists + the empty paragraph`);
      assertEq(countUpdates(doc, () => applyMarkdown(frag, md)), 0, `${type} no churn`);
      applyMarkdown(frag, md.replace("b", "bee"));
      assertEq(fragmentToPm(frag).content!.map((n) => n.type), [type, "paragraph", type], `${type} structure kept after edit`);
      assertEq(mdRoundTrip(md), md, `${type} md fixed point`);
    }
    // adjacent (no spacer) lists, and inside a blockquote
    const { frag } = docFrom([
      { type: "blockquote", content: [{ type: "bulletList", content: [li("a")] }, { type: "bulletList", content: [li("b")] }] },
    ]);
    const md = fragmentToMarkdown(frag);
    assertEq(parseMarkdown(md)[0].content!.map((n) => n.type), ["bulletList", "bulletList"], "nested split");
  });

  await test("![[Note]] transclusions are not attachment cards and round-trip exactly", () => {
    const UUID = "0195f3a2-1111-7222-8333-444455556666";
    setLinkResolver({
      toLocal: (s) => s,
      toRemote: (s) => s,
      pageToLink: (id) => (id === UUID ? "Other Note" : id),
      linkToPage: (target) => (target === "Other Note" ? { pageId: UUID, label: "Other Note" } : null),
    });
    try {
      for (const md of ["![[Other Note]]", "![[Other Note#Section]]", "![[file.md]]", "![[Unknown Page]]", "a\n\n![[Other Note|alias]]\n\nb"]) {
        const nodes = parseMarkdown(md);
        assert(!nodes.some((n) => ["attachment", "image", "pdf", "video", "audio"].includes(n.type)), `no embed for ${md}`);
        assertEq(mdRoundTrip(md), md, `round trip ${md}`);
      }
      assertEq(parseMarkdown("![[pic.png]]")[0].type, "image", "file embeds still embed");
    } finally {
      setLinkResolver(null);
    }
  });

  await test("ensureFilesPage: transient errors rethrow, existing page reused", async () => {
    const calls: string[] = [];
    let infoErr: Error | null = new Error("Docmost POST /pages/info -> 500: boom");
    const api = {
      getPageMarkdown: async (id: string) => {
        calls.push("info " + id);
        if (infoErr) throw infoErr;
        return { id };
      },
      sidebarPages: async () => [
        { id: "child", title: "Files", parentPageId: "x", spaceId: "s" },
        { id: "existing", title: "Files", parentPageId: null, spaceId: "s" },
      ],
      createPage: async () => {
        calls.push("create");
        return { id: "new" };
      },
    };
    const app = { vault: { adapter: { exists: async () => true, mkdir: async () => {}, write: async () => {} } } };
    const mgr: any = new AttachmentManager({
      app: app as any,
      settings: { unreferencedPageTitle: "Files" } as any,
      api: () => api as any,
      suppress: () => {},
    });
    const space = { spaceId: "s", folder: "S", enabled: true };
    mgr.state.filesPages.s = "old";
    let threw = false;
    try {
      await mgr.ensureFilesPage(space);
    } catch {
      threw = true;
    }
    assert(threw, "transient error rethrown");
    assertEq(mgr.state.filesPages.s, "old", "record kept on transient error");
    infoErr = new Error("Docmost POST /pages/info -> 404: not found");
    assertEq(await mgr.ensureFilesPage(space), "existing", "404 → reuse existing root page");
    assertEq(mgr.state.filesPages.s, "existing", "record updated");
    // second device: no record at all
    delete mgr.state.filesPages.s;
    assertEq(await mgr.ensureFilesPage(space), "existing", "no record → reuse");
    assert(!calls.includes("create"), "never created a duplicate");
  });

  suite("markdown: randomized documents");

  await test("random prose-like Docmost docs: lossless, fixed point, no churn", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)];
    const CH = "abc de f.,!?()-:;'\"/ 12 #*_$".split("");
    const MARKS = ["bold", "italic", "strike", "code", "underline", "highlight", "link", "subscript"];
    const word = () => Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => pick(CH)).join("");
    const inline = (): PMNode[] =>
      Array.from({ length: 1 + Math.floor(rnd() * 5) }, (_, i): PMNode => {
        const r = rnd();
        if (r < 0.1) return { type: "hardBreak" };
        if (r < 0.15) return { type: "mathInline", attrs: { text: "x^" + i } };
        let marks = MARKS.filter(() => rnd() < 0.25).map((m) => (m === "link" ? { type: m, attrs: { href: "https://e.com/" + i } } : { type: m }));
        if (marks.some((m) => m.type === "code")) marks = marks.filter((m) => m.type === "code" || m.type === "link");
        const text = marks.length ? word().trim() || "x" : word();
        return { type: "text", text, ...(marks.length ? { marks } : {}) };
      });
    const block = (d = 0): PMNode => {
      const r = rnd();
      if (r < 0.45 || d > 2) return { type: "paragraph", content: inline() };
      if (r < 0.55) return { type: "heading", attrs: { level: 1 + Math.floor(rnd() * 6) }, content: inline().filter((n) => n.type !== "hardBreak") };
      if (r < 0.7) {
        const lt = pick(["bulletList", "orderedList", "taskList"]);
        const it = lt === "taskList" ? "taskItem" : "listItem";
        return {
          type: lt,
          ...(lt === "orderedList" ? { attrs: { start: 1 } } : {}),
          content: Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => ({
            type: it,
            ...(it === "taskItem" ? { attrs: { checked: rnd() < 0.5 } } : {}),
            content: [{ type: "paragraph", content: inline() }, ...(rnd() < 0.3 ? [block(d + 1)] : [])],
          })),
        };
      }
      if (r < 0.8) return { type: "blockquote", content: [block(d + 1)] };
      if (r < 0.85) return { type: "callout", attrs: { type: "info" }, content: [block(d + 1)] };
      return { type: "codeBlock", content: [{ type: "text", text: word() + "\n" + word() }] };
    };
    const canon = (nodes: PMNode[]) =>
      JSON.stringify(nodes, (k, v) => (k === "marks" ? [...v].sort((a: any, b: any) => a.type.localeCompare(b.type)) : v));
    let bad = 0;
    for (let iter = 0; iter < 400; iter++) {
      const nodes = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => block());
      const { doc, frag } = docFrom(nodes);
      const md = fragmentToMarkdown(frag);
      const { frag: f2 } = docFrom(parseMarkdown(md));
      const same = canon(fragmentToPm(frag).content!) === canon(fragmentToPm(f2).content!);
      const fixed = fragmentToMarkdown(f2) === md;
      const churn = countUpdates(doc, () => applyMarkdown(frag, md));
      if (!same || !fixed || churn) {
        bad++;
        if (bad === 1) console.log("      first failure:\n" + md);
      }
    }
    assertEq(bad, 0, "failing documents");
  });

  await test("performance: 300-block doc applies in reasonable time", () => {
    const parts: string[] = [];
    for (let i = 0; i < 100; i++) parts.push(`## Section ${i}`, `Some **text** number ${i} with a [link](https://e.com/${i}).`, `- a${i}\n- b${i}`);
    const md = parts.join("\n\n");
    const { frag } = docFrom(parseMarkdown(md));
    const t0 = Date.now();
    applyMarkdown(frag, md.replace("number 50", "number fifty"));
    const dt = Date.now() - t0;
    assert(fragmentToMarkdown(frag).includes("number fifty"), "applied");
    assert(dt < 1500, `took ${dt}ms`);
    console.log(`      (300 blocks: ${dt}ms)`);
  });
}

if (process.argv[1] && /unit-markdown/.test(process.argv[1])) {
  run().then(() => {
    const code = summary();
    setTimeout(() => process.exit(code), 100);
  });
}
