// Run: npx tsx tests/socket-check.ts

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { ProxyAgent, setGlobalDispatcher } from "undici";
import { TestApi } from "./api-node";

function connect_socket_io(url: string, authToken: string): WebSocket {
  const wsUrl = url.replace(/^http/, "ws") + "/socket.io/?EIO=4&transport=websocket";
  const ws = new WebSocket(wsUrl, [], {
    headers: {
      Cookie: `authToken=${authToken}`,
      Origin: url,
      "Accept-Language": "en-US,en;q=0.9",
      "Accept-Encoding": "gzip, deflate, br",
    },
  });
  return ws;
}

class Api {

}

class CollabClient {

}

class Connection {
  url: string;
  authToken: string;
  ws: WebSocket;
  api: Api;
  collab: CollabClient;

  constructor(url: string, authToken: string) {
    this.url = url;
    this.authToken = authToken;
    this.ws = connect_socket_io(url, authToken);
    this.api = new Api();
    this.collab = new CollabClient();
  }
}





const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_FILE = path.join(__dirname, "..", "data.json");

interface Cfg {
  serverUrl: string;
  authToken: string;
}

function loadCfg(): Cfg {
  const j = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
  if (!j.serverUrl || !j.authToken) throw new Error("data.json missing serverUrl/authToken");
  return j;
}

async function main(): Promise<number> {
  const cfg = loadCfg();

  // Optional HTTP proxy for debugging. Routes both the REST (fetch via
  // undici) and the socket.io WebSocket through the same upstream proxy.
  // const proxyUrl = "http://127.0.0.1:8080";
  const proxyUrl = undefined;
  if (proxyUrl) {
    setGlobalDispatcher(new ProxyAgent(proxyUrl));
    console.log(`Proxy: ${proxyUrl} (REST + WS)`);
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
      console.log(`       TLS verification disabled (NODE_TLS_REJECT_UNAUTHORIZED=0)`);
    }
  }

  const api = new TestApi(cfg.serverUrl, cfg.authToken);

  console.log(`Server: ${cfg.serverUrl}`);

  const spaces = await api.listSpaces();
  if (spaces.length === 0) {
    console.log("No spaces visible to this token.");
    return 1;
  }
  const space = spaces[0];
  console.log(`First space: ${space.name} (${space.id})`);

  const pages = await api.sidebarPages(space.id);
  if (pages.length === 0) {
    console.log("First space has no pages.");
    return 1;
  }
  const page = pages[0];
  console.log(`First page:  ${JSON.stringify(page.title)} (${page.id})`);

  const url = cfg.serverUrl.replace(/\/+$/, "");

  // Talk to engine.io v4 over raw ws so we control the upgrade headers
  // byte-for-byte. socket.io-client's option forwarding was burying the
  // Cookie somewhere in its option-merging — going direct removes any
  // doubt about what hits the wire.
  const ws = connect_socket_io(url, cfg.authToken);

  // Engine.io v4 framing — see https://github.com/socketio/engine.io-protocol
  //   "0{...}"   server  open packet (sid, pingInterval, pingTimeout, ...)
  //   "40"       client  connect to default namespace
  //   "40{...}"  server  namespace ack
  //   "42[...]"  either  event (we send "message" events with our payload)
  //   "2"        server  ping  -> client "3" pong
  //   "1"        either  close
  let sid: string | null = null;
  let nsReady = false;
  const onReady: { resolve: () => void; reject: (e: Error) => void }[] = [];

  ws.on("open", () => {
    console.log(`[ws] upgrade ok`);
  });
  ws.on("unexpected-response", (_req, res) => {
    console.log(`[ws] unexpected-response status=${res.statusCode}`);
    onReady.forEach((p) => p.reject(new Error(`HTTP ${res.statusCode} on upgrade`)));
  });
  ws.on("error", (e) => {
    console.log(`[ws] error: ${e.message}`);
    onReady.forEach((p) => p.reject(e));
  });
  ws.on("close", (code, reason) => {
    console.log(`[ws] closed code=${code} reason=${reason.toString() || "(none)"}`);
    onReady.forEach((p) => p.reject(new Error(`closed before ns ready (code=${code})`)));
  });
  ws.on("message", (data) => {
    const msg = data.toString();
    console.log(`[ws<-] ${msg.slice(0, 200)}${msg.length > 200 ? "…" : ""}`);
    if (msg.startsWith("0{")) {
      try { sid = JSON.parse(msg.slice(1)).sid ?? null; } catch {}
      ws.send("40"); // connect default namespace
    } else if (msg.startsWith("40")) {
      nsReady = true;
      onReady.forEach((p) => p.resolve());
    } else if (msg === "2") {
      ws.send("3"); // pong
    } else if (msg.startsWith("42")) {
      try {
        const [event, payload] = JSON.parse(msg.slice(2)) as [string, any];
        if (event === "Unauthorized") {
          onReady.forEach((p) => p.reject(new Error("server emitted Unauthorized")));
        }
      } catch {}
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      onReady.push({ resolve, reject });
      setTimeout(() => reject(new Error("TIMEOUT (no namespace ack within 5s)")), 5000);
    });
  } catch (e) {
    console.log(`Socket result: FAILED — ${(e as Error).message}`);
    try { ws.close(); } catch {}
    return 1;
  }
  console.log(`Socket result: CONNECTED (sid=${sid})`);
  if (!nsReady) return 1;

  // /pages/info returns the full page record; api-node.ts spreads it but
  // only types {id,title,content}. The extra fields the server expects in
  // the updateOne payload (slugId, parentPageId, icon) live on that same
  // object, so one cast is enough.
  const initial = (await api.getPageMarkdown(page.id)) as any;
  const slugId = initial.slugId ?? null;
  const parentPageId = initial.parentPageId ?? null;
  const icon = initial.icon ?? null;

  console.log(`\nPress Enter to append "a" to the page title. q + Enter (or Ctrl-D) to quit.`);
  const rl = readline.createInterface({ input, output });
  let currentTitle = page.title;
  try {
    for (;;) {
      const ans = (await rl.question("> ")).trim().toLowerCase();
      if (ans === "q") break;
      const nextTitle = currentTitle + "a";
      const frame = `42${JSON.stringify([
        "message",
        {
          operation: "updateOne",
          spaceId: space.id,
          entity: ["pages"],
          id: page.id,
          payload: { title: nextTitle, slugId, parentPageId, icon },
        },
      ])}`;
      console.log(`[ws->] ${frame.slice(0, 200)}${frame.length > 200 ? "…" : ""}`);
      ws.send(frame);
      // Give the server a tick to persist before we re-read.
      await new Promise((r) => setTimeout(r, 400));
      const fresh = await api.getPageMarkdown(page.id);
      const changed = fresh.title !== currentTitle;
      console.log(
        `  emit updateOne title -> ${JSON.stringify(nextTitle)} | server now: ${JSON.stringify(fresh.title)} ${changed ? "CHANGED" : "(unchanged)"}`,
      );
      currentTitle = fresh.title;
    }
  } finally {
    rl.close();
    try { ws.close(); } catch {}
  }
  return 0;
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error(e);
  process.exit(1);
});
