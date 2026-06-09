// End-to-end test of src/socket.ts (hand-rolled socket.io client) against
// the live server: connect, keepalive, emit→receive fan-out between two
// clients, queueing before namespace ack, and Unauthorized handling.
//
// Run: npx tsx --tsconfig tests/tsconfig.json tests/e2e-socket.ts

import { DocmostApi } from "../src/api";
import { DocmostSocket, IncomingWsEvent } from "../src/socket";
import { loadCfg, suite, test, assert, eventually, sleep, summary } from "./harness";

function collect(sock: DocmostSocket): IncomingWsEvent[] {
  const events: IncomingWsEvent[] = [];
  sock.setOnIncoming((ev) => events.push(ev));
  return events;
}

async function waitConnected(sock: DocmostSocket, ms = 5000): Promise<void> {
  await eventually(() => {
    assert(sock.isConnected(), "socket connected");
  }, ms, 50);
}

export async function run(): Promise<void> {
  const cfg = loadCfg();
  const api = new DocmostApi(cfg.serverUrl);
  await api.login(cfg.email, cfg.password);
  const token = api.token;

  const spaces = await api.listSpaces();
  assert(spaces.length > 0, "need at least one space");
  const spaceId = spaces[0].id;

  suite("socket: connect");

  await test("connects and acks namespace", async () => {
    const s = new DocmostSocket(cfg.serverUrl, token);
    s.connect();
    await waitConnected(s);
    s.disconnect();
  });

  await test("bad token triggers onUnauthorized", async () => {
    const s = new DocmostSocket(cfg.serverUrl, "bogus.token.value");
    let unauthorized = false;
    s.setOnUnauthorized(() => (unauthorized = true));
    s.connect();
    await eventually(() => assert(unauthorized, "Unauthorized fired"), 5000, 50);
    s.disconnect();
  });

  suite("socket: fan-out between two clients");

  const a = new DocmostSocket(cfg.serverUrl, token);
  const b = new DocmostSocket(cfg.serverUrl, token);
  const recvB = collect(b);
  a.connect();
  b.connect();
  await waitConnected(a);
  await waitConnected(b);

  await test("updateOne reaches the other client (not echoed to sender)", async () => {
    const recvA = collect(a);
    const sent = a.emitUpdateOne(spaceId, "11111111-1111-7111-8111-111111111111", {
      title: "fanout-test",
    });
    assert(sent, "emit went on the wire");
    await eventually(() => {
      assert(
        recvB.some((e) => e.operation === "updateOne" && (e as any).payload?.title === "fanout-test"),
        `B received updateOne (got ${JSON.stringify(recvB.map((e) => e.operation))})`,
      );
    });
    await sleep(300);
    assert(!recvA.some((e) => e.operation === "updateOne"), "sender did not get an echo");
  });

  await test("addTreeNode fan-out", async () => {
    a.emitAddTreeNode(spaceId, null, {
      id: "22222222-2222-7222-8222-222222222222",
      spaceId,
      name: "added-node",
      title: "added-node",
      children: [],
      hasChildren: false,
    });
    await eventually(() => {
      assert(
        recvB.some((e) => e.operation === "addTreeNode" && e.payload?.data?.id === "22222222-2222-7222-8222-222222222222"),
        "B received addTreeNode",
      );
    });
  });

  await test("moveTreeNode fan-out", async () => {
    a.emitMoveTreeNode(spaceId, "33333333-3333-7333-8333-333333333333", "", null, 0, "a0000", {
      title: "moved",
    });
    await eventually(() => {
      assert(
        recvB.some((e) => e.operation === "moveTreeNode" && e.payload?.id === "33333333-3333-7333-8333-333333333333"),
        "B received moveTreeNode",
      );
    });
  });

  await test("deleteTreeNode fan-out", async () => {
    a.emitDeleteTreeNode(spaceId, {
      id: "44444444-4444-7444-8444-444444444444",
      spaceId,
      name: "deleted-node",
    });
    await eventually(() => {
      assert(
        recvB.some((e) => e.operation === "deleteTreeNode" && e.payload?.node?.id === "44444444-4444-7444-8444-444444444444"),
        "B received deleteTreeNode",
      );
    });
  });

  suite("socket: queueing + lifecycle");

  await test("emit before connect is queued, then flushed", async () => {
    const c = new DocmostSocket(cfg.serverUrl, token);
    const sent = c.emitUpdateOne(spaceId, "55555555-5555-7555-8555-555555555555", { title: "queued-test" });
    assert(!sent, "reported as queued (false)");
    await eventually(() => {
      assert(
        recvB.some((e) => e.operation === "updateOne" && (e as any).payload?.title === "queued-test"),
        "queued frame flushed after connect",
      );
    });
    c.disconnect();
  });

  await test("survives server ping/pong for 30s (no spurious close)", async () => {
    // engine.io pingInterval defaults to 25s — outlive one full cycle.
    await sleep(30_000);
    assert(a.isConnected() && b.isConnected(), "both clients still connected after 30s");
    const recvA2 = collect(a);
    b.emitUpdateOne(spaceId, "66666666-6666-7666-8666-666666666666", { title: "post-ping" });
    await eventually(() => {
      assert(recvA2.some((e) => (e as any).payload?.title === "post-ping"), "still delivering after ping cycle");
    });
  });

  a.disconnect();
  b.disconnect();
}

if (process.argv[1] && /e2e-socket/.test(process.argv[1])) {
  run().then(() => process.exit(summary())).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
