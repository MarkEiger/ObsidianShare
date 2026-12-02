// End-to-end test of src/collab.ts (Hocuspocus/Yjs live editing) against
// the live server, plus unit round-trips for the markdown<->node mapping.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/e2e-collab.ts

import WebSocket from "ws";
(globalThis as any).WebSocket = WebSocket; // Node 20 has no global WebSocket

import * as Y from "yjs";
import { DocmostApi } from "../src/api";
import {
  CollabClient,
  CollabSession,
  RemotePeer,
  deriveCollabUrl,
  fragmentToMarkdown,
  markdownToNodes,
  mdOffsetToYPosition,
  splitBlocks,
  yPositionToMdOffset,
} from "../src/collab";
import { loadCfg, suite, test, assert, assertEq, createTestSpace, deleteTestSpace, eventually, sleep, summary } from "./harness";

const SAMPLE = `# Title

intro paragraph

- item one
- item two

\`\`\`js
const x = 1;

const y = 2;
\`\`\`

> quoted line

---

closing paragraph`;

function roundTrip(md: string): string {
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment("default");
  doc.transact(() => frag.insert(0, markdownToNodes(md)));
  return fragmentToMarkdown(frag);
}

async function waitSynced(s: CollabSession, ms = 10000): Promise<void> {
  await eventually(() => assert(s.isSynced(), "session synced"), ms, 100);
}

export async function run(): Promise<void> {
  suite("collab: markdown<->nodes unit round-trips");

  await test("splitBlocks keeps blank lines inside fences", () => {
    const blocks = splitBlocks(SAMPLE);
    assertEq(blocks.length, 7, `blocks: ${JSON.stringify(blocks)}`);
    assert(blocks[3].startsWith("```js") && blocks[3].endsWith("```"), "fence is one block");
    assert(blocks[3].includes("\n\n"), "blank line preserved inside fence");
  });

  await test("full sample round-trips through nodes", () => {
    assertEq(roundTrip(SAMPLE), SAMPLE, "round trip");
  });

  await test("structured nodes are real node types, not flat paragraphs", () => {
    const nodes = markdownToNodes(SAMPLE);
    assertEq(
      nodes.map((n) => n.nodeName),
      ["heading", "paragraph", "bulletList", "codeBlock", "blockquote", "horizontalRule", "paragraph"],
      "node types",
    );
  });

  suite("collab: cursor position mapping");

  await test("md offset ↔ y position round-trips in paragraphs and headings", () => {
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment("default");
    doc.transact(() => frag.insert(0, markdownToNodes(SAMPLE)));
    const md = fragmentToMarkdown(frag);
    // a few interesting offsets: inside the heading text, inside "intro
    // paragraph", inside the closing paragraph
    for (const probe of [
      md.indexOf("Title") + 2,
      md.indexOf("intro paragraph") + 5,
      md.indexOf("closing paragraph") + 8,
      md.indexOf("const x") + 3,
    ]) {
      const pos = mdOffsetToYPosition(frag, probe);
      assert(pos, `position resolved for offset ${probe}`);
      const back = yPositionToMdOffset(frag, pos!.type, pos!.index);
      assertEq(back, probe, `round trip at ${probe} (${JSON.stringify(md.slice(probe, probe + 8))})`);
    }
  });

  await test("list positions map exactly (not to the block start)", () => {
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment("default");
    doc.transact(() => frag.insert(0, markdownToNodes(SAMPLE)));
    const md = fragmentToMarkdown(frag);
    const probe = md.indexOf("item two") + 3;
    const pos = mdOffsetToYPosition(frag, probe);
    assert(pos, "list position resolved");
    const back = yPositionToMdOffset(frag, pos!.type, pos!.index);
    assertEq(back, probe, "exact offset inside list item");
  });

  suite("collab: live sessions");

  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);
  const space = await createTestSpace(api as any, "Collab");

  const collabUrl = deriveCollabUrl(cfg.serverUrl);
  const clientA = new CollabClient(collabUrl, () => api.collabToken());
  const clientB = new CollabClient(collabUrl, () => api.collabToken());

  try {
    const page = await api.createPage({ spaceId: space.id, title: "Collab Page", content: "" });

    let bSawMd = "";
    const sessionA = await clientA.open(page.id, {
      onRemoteMarkdown: () => {},
      onStatus: () => {},
    });
    await waitSynced(sessionA);

    await test("seedIfEmpty fills an empty doc with structured nodes", async () => {
      sessionA.seedIfEmpty(SAMPLE);
      await sleep(300);
      assertEq(sessionA.getMarkdown(), SAMPLE, "A sees the seed");
      const names: string[] = [];
      for (let i = 0; i < sessionA.fragment.length; i++) {
        names.push((sessionA.fragment.get(i) as Y.XmlElement).nodeName);
      }
      assertEq(
        names,
        ["heading", "paragraph", "bulletList", "codeBlock", "blockquote", "horizontalRule", "paragraph"],
        "doc has real structure",
      );
    });

    const sessionB = await clientB.open(page.id, {
      onRemoteMarkdown: (md) => (bSawMd = md),
      onStatus: () => {},
    });

    await test("second session receives the full document", async () => {
      await waitSynced(sessionB);
      await eventually(() => assertEq(sessionB.getMarkdown(), SAMPLE, "B sees A's content"));
    });

    await test("editing one paragraph propagates and keeps structure", async () => {
      const edited = SAMPLE.replace("intro paragraph", "intro paragraph EDITED");
      sessionA.setMarkdown(edited);
      await eventually(() => {
        assert(bSawMd.includes("intro paragraph EDITED"), `B got the edit (last: ${JSON.stringify(bSawMd.slice(0, 60))})`);
      });
      assertEq(sessionB.getMarkdown(), edited, "B's doc matches");
      const first = sessionB.fragment.get(0) as Y.XmlElement;
      assertEq(first.nodeName, "heading", "heading still a heading");
    });

    await test("edit from B flows back to A", async () => {
      let aSaw = "";
      // re-open A's handler by listening on the fragment via a fresh session-side observer:
      const before = sessionA.getMarkdown();
      const edited = sessionB.getMarkdown().replace("closing paragraph", "closing paragraph FROM-B");
      sessionB.setMarkdown(edited);
      await eventually(() => {
        assert(sessionA.getMarkdown().includes("closing paragraph FROM-B"), "A sees B's edit");
      });
      assert(before !== sessionA.getMarkdown(), "A's doc changed");
      void aSaw;
    });

    await test("server persists collab edits to the page (REST visible)", async () => {
      // persistence.extension debounces 10s
      const want = "closing paragraph FROM-B";
      await eventually(async () => {
        const p = await api.getPageMarkdown(page.id);
        assert(p.content.includes(want), `REST content caught up (have: ${JSON.stringify(p.content.slice(-60))})`);
      }, 20000, 1000);
      const p = await api.getPageMarkdown(page.id);
      assert(p.content.includes("# Title"), "heading survived server serialization");
      assert(p.content.includes("- item one"), "list survived");
      assert(p.content.includes("const x = 1;"), "code survived");
    });

    // ---- formatting: a page authored natively in Docmost (HTML import is
    // exactly what the web editor would store), one Obsidian session (C) and
    // one session standing in for a Docmost web user (D, raw Yjs edits).
    const FORMATTED_HTML =
      `<h2>Head</h2><p>plain <strong>bold</strong> <em>it</em> and <a href="https://x.com">lnk</a> <mark>hl</mark></p>` +
      `<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked></label><div><p>done</p></div></li></ul>` +
      `<table><tbody><tr><th><p>A</p></th><th><p>B</p></th></tr><tr><td><p>1</p></td><td><p>2</p></td></tr></tbody></table>` +
      `<div data-type="callout" data-callout-type="warning"><p>careful</p></div>` +
      `<p>inline <span data-type="mathInline" data-katex="true">x^2</span> math</p>`;
    const fmtRes = await (api as any).request("/pages/create", {
      spaceId: space.id,
      title: "Formatted",
      content: FORMATTED_HTML,
      format: "html",
    });
    const fmtPage = fmtRes?.data ?? fmtRes;
    const sessionC = await clientA.open(fmtPage.id, { onRemoteMarkdown: () => {}, onStatus: () => {} });
    const sessionD = await clientB.open(fmtPage.id, { onRemoteMarkdown: () => {}, onStatus: () => {} });
    await waitSynced(sessionC);
    await waitSynced(sessionD);

    const findText = (s: CollabSession, needle: string): { t: Y.XmlText; idx: number; para: Y.XmlElement } => {
      let hit: any = null;
      const walk = (n: any) => {
        if (hit) return;
        if (n instanceof Y.XmlText) {
          // toString() would include <bold>…</bold> tags; use the plain text
          const plain = (n.toDelta() as any[]).map((op) => (typeof op.insert === "string" ? op.insert : "")).join("");
          const i = plain.indexOf(needle);
          if (i >= 0) hit = { t: n, idx: i, para: n.parent };
          return;
        }
        for (let k = 0; k < n.length; k++) walk(n.get(k));
      };
      walk(s.fragment);
      assert(hit, `found ${JSON.stringify(needle)}`);
      return hit;
    };

    await test("formatting: Docmost page renders as Obsidian markdown", async () => {
      await eventually(() => assert(sessionC.getMarkdown().includes("## Head"), "synced"));
      const md = sessionC.getMarkdown();
      for (const want of [
        "## Head",
        "plain **bold** *it* and [lnk](https://x.com) ==hl==",
        "- [x] done",
        "| A | B |\n| --- | --- |\n| 1 | 2 |",
        "> [!warning]\n> careful",
        "inline $x^2$ math",
      ])
        assert(md.includes(want), `md has ${JSON.stringify(want)}\n${md}`);
    });

    await test("formatting: Obsidian word edit keeps Docmost marks and node ids", async () => {
      const before = findText(sessionD, "plain");
      const paraId = before.para.getAttribute("id");
      const md = sessionC.getMarkdown().replace("plain **bold**", "plainly **bold**");
      sessionC.setMarkdown(md);
      await eventually(() => assert(sessionD.getMarkdown().includes("plainly **bold**"), "D got the edit"));
      const after = findText(sessionD, "plainly");
      assertEq(after.para.getAttribute("id"), paraId, "paragraph id unchanged (patched in place)");
      const delta = after.t.toDelta() as any[];
      assert(delta.some((op) => op.insert === "bold" && op.attributes?.bold), "bold mark intact");
      assert(
        delta.some((op) => op.insert === "lnk" && op.attributes?.link?.target === "_blank"),
        "link keeps Docmost's extra attrs",
      );
    });

    await test("formatting: Docmost-side bold shows up as ** in Obsidian", async () => {
      const { t, idx } = findText(sessionD, "math");
      sessionD.doc.transact(() => t.format(idx, 4, { bold: {} }));
      await eventually(() => assert(sessionC.getMarkdown().includes("inline $x^2$ **math**"), "C sees **math**"));
    });

    await test("formatting: Docmost caret inside formatted text maps to the right md offset", async () => {
      let peers: RemotePeer[] = [];
      const unsub = sessionC.onPeers((p) => (peers = p));
      const { t, idx } = findText(sessionD, "bold");
      const rel = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, idx + 2));
      sessionD.awareness.setLocalStateField("user", { name: "Web", color: "#123456" });
      sessionD.awareness.setLocalStateField("cursor", { anchor: rel, head: rel });
      const md = sessionC.getMarkdown();
      const want = md.indexOf("**bold**") + 2 + 2;
      await eventually(() => {
        const w = peers.find((p) => p.name === "Web");
        assert(w, "peer visible");
        assertEq(w!.head, want, "offset accounts for the ** markup");
      });
      sessionD.awareness.setLocalStateField("cursor", null);
      unsub();
    });

    await test("formatting: REST pull equals the live markdown", async () => {
      await eventually(
        async () => {
          const p = await api.getPageMarkdown(fmtPage.id);
          assertEq(p.content, sessionC.getMarkdown(), "REST == live");
        },
        25000,
        1000,
      );
    });

    await test("formatting: REST push of markdown stores native nodes", async () => {
      const page2 = await api.createPage({
        spaceId: space.id,
        title: "Pushed",
        content: "# T\n\n- [ ] task\n\n> [!danger]\n> boom\n\n**b** ==h==",
      });
      const info = await (api as any).request("/pages/info", { pageId: page2.id, format: "json" });
      const doc = (info?.data ?? info).content;
      assertEq(
        doc.content.map((n: any) => n.type).filter((t: string) => t !== "paragraph" || true).slice(0, 4),
        ["heading", "taskList", "callout", "paragraph"],
        "native node types",
      );
      const md = (await api.getPageMarkdown(page2.id)).content;
      assertEq(md, "# T\n\n- [ ] task\n\n> [!danger]\n> boom\n\n**b** ==h==", "round trip via REST");
    });

    await test("awareness: peer cursor is visible with name, color and md offset", async () => {
      // give the doc fresh known content
      const base = "first paragraph\n\nsecond paragraph here";
      sessionA.setMarkdown(base);
      await eventually(() => assertEq(sessionB.getMarkdown(), base, "B synced"));

      let aSawPeers: RemotePeer[] = [];
      const unsub = sessionA.onPeers((peers) => (aSawPeers = peers));
      const want = base.indexOf("second paragraph") + 7;
      sessionB.setLocalUser("Bob", "#1098ad");
      sessionB.setLocalCursorAtMdOffset(want);
      await eventually(() => {
        const bob = aSawPeers.find((p) => p.name === "Bob");
        assert(bob, `A sees Bob (peers: ${JSON.stringify(aSawPeers.map((p) => p.name))})`);
        assertEq(bob!.color, "#1098ad", "color carried");
        assertEq(bob!.head, want, "cursor offset matches");
        assertEq(bob!.anchor, want, "caret = collapsed selection");
      });

      // a highlighted range arrives with distinct anchor/head
      const selFrom = base.indexOf("first paragraph");
      const selTo = selFrom + "first paragraph".length;
      sessionB.setLocalSelection(selFrom, selTo);
      await eventually(() => {
        const bob = aSawPeers.find((p) => p.name === "Bob");
        assert(bob, "Bob still present");
        assertEq(bob!.anchor, selFrom, "selection anchor");
        assertEq(bob!.head, selTo, "selection head");
      });

      // backward selection (head before anchor) keeps direction
      sessionB.setLocalSelection(selTo, selFrom);
      await eventually(() => {
        const bob = aSawPeers.find((p) => p.name === "Bob");
        assertEq(bob!.anchor, selTo, "backward anchor");
        assertEq(bob!.head, selFrom, "backward head");
      });

      // clearing the cursor clears positions but keeps presence
      sessionB.setLocalCursorAtMdOffset(null);
      await eventually(() => {
        const bob = aSawPeers.find((p) => p.name === "Bob");
        assert(bob, "Bob still present");
        assertEq(bob!.head, null, "head cleared");
        assertEq(bob!.anchor, null, "anchor cleared");
      });
      unsub();
    });

    await test("setMarkdown to empty leaves a single empty paragraph", async () => {
      sessionA.setMarkdown("");
      await sleep(300);
      assertEq(sessionA.getMarkdown(), "", "empty markdown");
      assert(sessionA.fragment.length >= 1, "doc not left with zero block nodes");
    });
  } finally {
    await clientA.closeAll();
    await clientB.closeAll();
    await deleteTestSpace(api as any, space.id);
  }
}

if (process.argv[1] && /e2e-collab/.test(process.argv[1])) {
  run().then(() => {
    const code = summary();
    setTimeout(() => process.exit(code), 500);
  }).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
