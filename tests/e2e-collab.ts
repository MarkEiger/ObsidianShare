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

  await test("block-level positions degrade to block start, not null", () => {
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment("default");
    doc.transact(() => frag.insert(0, markdownToNodes(SAMPLE)));
    const md = fragmentToMarkdown(frag);
    // a position inside the bullet list maps to the list block's start
    const pos = mdOffsetToYPosition(frag, md.indexOf("item two") + 3);
    assert(pos, "list position resolved");
    const back = yPositionToMdOffset(frag, pos!.type, pos!.index);
    assertEq(back, md.indexOf("- item one"), "degrades to list block start");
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
