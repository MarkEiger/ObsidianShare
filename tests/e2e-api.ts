// End-to-end test of src/api.ts against the live Docmost server.
// Creates a throwaway space, exercises every endpoint the plugin uses,
// then deletes the space.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/e2e-api.ts

import { DocmostApi } from "../src/api";
import { loadCfg, suite, test, assert, assertEq, summary } from "./harness";

async function createTestSpace(api: DocmostApi, label: string): Promise<{ id: string; name: string }> {
  const slug = `plg${Math.random().toString(36).slice(2, 10)}`;
  const r = await (api as any).request("/spaces/create", {
    name: `PluginTest ${label}`,
    slug,
  });
  const space = r?.data ?? r;
  assert(space?.id, "space create returned an id");
  return space;
}

async function deleteTestSpace(api: DocmostApi, spaceId: string): Promise<void> {
  await (api as any).request("/spaces/delete", { spaceId });
}

export async function run(): Promise<void> {
  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);

  suite("api: auth");

  await test("login captures authToken cookie", async () => {
    await api.login(cfg.email, cfg.password);
    assert(api.token.length > 20, "token present");
  });

  await test("collab-token endpoint returns a JWT", async () => {
    const t = await api.collabToken();
    assert(t.split(".").length === 3, "JWT shape");
  });

  await test("listSpaces returns at least one space", async () => {
    const spaces = await api.listSpaces();
    assert(spaces.length >= 1, "spaces visible");
    assert(spaces[0].id && spaces[0].name, "space objects have id+name");
  });

  const spaceA = await createTestSpace(api, "A");
  const spaceB = await createTestSpace(api, "B");

  try {
    suite("api: page CRUD");

    let rootId = "";
    let childId = "";

    await test("createPage (root, markdown content)", async () => {
      const p = await api.createPage({
        spaceId: spaceA.id,
        title: "Root Page",
        content: "# Hello\n\nworld",
      });
      assert(p.id, "page id");
      assertEq(p.title, "Root Page", "title");
      rootId = p.id;
    });

    await test("getPageMarkdown round-trips content", async () => {
      const p = await api.getPageMarkdown(rootId);
      assertEq(p.title, "Root Page", "title");
      assert(p.content.includes("# Hello"), `content has heading: ${JSON.stringify(p.content)}`);
      assert(p.content.includes("world"), "content has body");
    });

    await test("createPage (child of root)", async () => {
      const p = await api.createPage({
        spaceId: spaceA.id,
        title: "Child Page",
        parentPageId: rootId,
        content: "- a\n- b",
      });
      childId = p.id;
      assertEq(p.parentPageId ?? null, rootId, "parentPageId set");
    });

    await test("updatePageMarkdown replaces content", async () => {
      await api.updatePageMarkdown(rootId, "replaced body");
      const p = await api.getPageMarkdown(rootId);
      assert(p.content.includes("replaced body"), `content replaced: ${JSON.stringify(p.content)}`);
      assert(!p.content.includes("# Hello"), "old content gone");
    });

    await test("updatePageMarkdown with title also renames", async () => {
      await api.updatePageMarkdown(rootId, "body2", "Root Renamed");
      const p = await api.getPageMarkdown(rootId);
      assertEq(p.title, "Root Renamed", "title updated");
    });

    await test("updatePageTitle only touches title", async () => {
      await api.updatePageTitle(childId, "Child Renamed");
      const p = await api.getPageMarkdown(childId);
      assertEq(p.title, "Child Renamed", "title");
      assert(p.content.includes("- a"), "content untouched");
    });

    suite("api: sidebar + move");

    await test("sidebarPages lists root pages", async () => {
      const root = await api.sidebarPages(spaceA.id);
      assert(root.some((p) => p.id === rootId), "root page in sidebar");
      assert(!root.some((p) => p.id === childId), "child not at root");
    });

    await test("sidebarPages lists children of a page", async () => {
      const kids = await api.sidebarPages(spaceA.id, rootId);
      assert(kids.some((p) => p.id === childId), "child listed under root");
    });

    await test("movePage to root", async () => {
      await api.movePage(childId, "a0000", null);
      const root = await api.sidebarPages(spaceA.id);
      assert(root.some((p) => p.id === childId), "child now at root");
    });

    await test("movePage back under root page", async () => {
      await api.movePage(childId, "a0000", rootId);
      const kids = await api.sidebarPages(spaceA.id, rootId);
      assert(kids.some((p) => p.id === childId), "child back under root");
    });

    await test("movePageToSpace", async () => {
      const p = await api.createPage({ spaceId: spaceA.id, title: "Mover", content: "x" });
      await api.movePageToSpace(p.id, spaceB.id);
      const inB = await api.sidebarPages(spaceB.id);
      assert(inB.some((q) => q.id === p.id), "page now in space B");
      await api.deletePage(p.id);
    });

    suite("api: delete");

    await test("deletePage trashes the page", async () => {
      await api.deletePage(childId);
      const kids = await api.sidebarPages(spaceA.id, rootId);
      assert(!kids.some((p) => p.id === childId), "child gone from sidebar");
    });

    await test("deletePage on already-deleted page is tolerated", async () => {
      // Server is idempotent here (200). If it ever 404s, the plugin's
      // error message must keep the "-> 404" shape main.ts matches on.
      try {
        await api.deletePage(childId);
      } catch (e: any) {
        const msg = String(e.message);
        assert(/-> 404\b/.test(msg), `404 surfaced in error: ${msg}`);
      }
    });

    await test("getPageMarkdown on missing page throws with status", async () => {
      let msg = "";
      try {
        await api.getPageMarkdown("00000000-0000-7000-8000-000000000000");
      } catch (e: any) {
        msg = String(e.message);
      }
      assert(/-> 4\d\d\b/.test(msg), `4xx surfaced: ${msg}`);
    });

    suite("api: pagination");

    await test("sidebarPages paginates past 100 items", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 105; i++) {
        const p = await api.createPage({ spaceId: spaceB.id, title: `bulk ${i}`, content: "" });
        ids.push(p.id);
      }
      const listed = await api.sidebarPages(spaceB.id);
      const got = new Set(listed.map((p) => p.id));
      const missing = ids.filter((id) => !got.has(id));
      assert(missing.length === 0, `all 105 pages listed (missing ${missing.length})`);
    });
  } finally {
    await deleteTestSpace(api, spaceA.id);
    await deleteTestSpace(api, spaceB.id);
  }
}

if (process.argv[1] && /e2e-api/.test(process.argv[1])) {
  run().then(() => process.exit(summary())).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
