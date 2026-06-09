import * as http from "node:http";
import * as https from "node:https";
import * as crypto from "node:crypto";
import type { Socket as NetSocket } from "node:net";

export interface TreeNodeData {
  id: string;
  slugId?: string;
  name?: string;
  title?: string;
  icon?: string | null;
  position?: string;
  spaceId: string;
  parentPageId?: string | null;
  hasChildren?: boolean;
  children?: TreeNodeData[];
  creatorId?: string;
}

export interface IncomingWsEvent {
  operation: string;
  spaceId?: string;
  entity?: string[];
  id?: string;
  pageId?: string;
  payload?: any;
}

// ---- minimal raw WebSocket -----------------------------------------------
//
// We can't use the `ws` package: Electron's renderer doesn't have the
// plugin's node_modules on its require path. We also can't use the browser
// WebSocket API: it forbids setting a Cookie on the upgrade. So we drive
// the upgrade ourselves through node:http (a Node builtin baked into
// Electron) and frame text packets by hand. socket.io only sends text +
// ping/pong, so a few opcodes are all we need.

type RawHandlers = {
  onMessage: (msg: string) => void;
  onClose: () => void;
};

interface RawWs {
  send(msg: string): void;
  close(): void;
  isOpen(): boolean;
}

function openSocketIo(serverUrl: string, authToken: string, handlers: RawHandlers): RawWs {
  const base = serverUrl.replace(/\/+$/, "");
  const u = new URL(base + "/socket.io/?EIO=4&transport=websocket");
  const isSecure = u.protocol === "https:" || u.protocol === "wss:";
  const mod = isSecure ? https : http;
  const key = crypto.randomBytes(16).toString("base64");

  let sock: NetSocket | null = null;
  let open = false;
  let closed = false;
  let buf = Buffer.alloc(0);

  const fireClose = () => {
    if (closed) return;
    closed = true;
    open = false;
    try { sock?.end(); } catch {}
    handlers.onClose();
  };

  const req = mod.request({
    host: u.hostname,
    port: parseInt(u.port || (isSecure ? "443" : "80"), 10),
    path: u.pathname + u.search,
    method: "GET",
    // Never pool upgrade requests: the shared agent can queue a second
    // concurrent upgrade behind an already-hijacked socket, and that
    // request then never receives a response.
    agent: false,
    headers: {
      Host: u.host,
      Cookie: `authToken=${authToken}`,
      Origin: base,
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": key,
      "Sec-WebSocket-Version": "13",
    },
  });

  req.on("upgrade", (_res, s, head) => {
    sock = s as NetSocket;
    open = true;
    // Reassemble fragmented messages: a non-FIN data frame starts an
    // assembly, subsequent continuation frames (opcode 0x0) append to it,
    // and the FIN bit terminates it. Control frames (close/ping/pong) are
    // never fragmented per RFC 6455.
    let asm: { opcode: number; chunks: Buffer[] } | null = null;
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const f = readFrame(buf);
        if (!f) break;
        buf = buf.subarray(f.consumed);

        let opcode = f.opcode;
        let payload = f.payload;

        if (opcode === 0x0) {
          if (!asm) continue;             // stray continuation; drop
          asm.chunks.push(payload);
          if (!f.fin) continue;
          opcode = asm.opcode;
          payload = Buffer.concat(asm.chunks);
          asm = null;
        } else if (opcode === 0x1 || opcode === 0x2) {
          if (!f.fin) { asm = { opcode, chunks: [payload] }; continue; }
        }

        if (opcode === 0x1) {              // text
          handlers.onMessage(payload.toString("utf8"));
        } else if (opcode === 0x8) {       // close
          fireClose();
          return;
        } else if (opcode === 0x9) {       // ping → pong
          writeFrame(sock!, 0xa, payload);
        }
        // 0x2 (binary) and 0xa (pong) ignored — socket.io never sends them here.
      }
    };
    sock.on("data", onData);
    sock.on("close", fireClose);
    sock.on("error", fireClose);
    // Bytes that arrived in the same TCP segment as the 101 response land
    // in `head`, NOT in a later 'data' event. The engine.io open packet
    // often piggybacks there — dropping it deadlocks the handshake.
    if (head && head.length) onData(head);
  });
  // A plain HTTP response means the server refused the upgrade (error page,
  // rate limit, proxy hiccup). Without this handler the request would hang
  // forever — no 'upgrade', no 'error', no reconnect.
  req.on("response", (res) => {
    res.resume();
    fireClose();
  });
  req.on("error", fireClose);
  // Same for a TCP connect that goes nowhere.
  req.setTimeout(10_000, () => {
    if (!open) {
      try { req.destroy(); } catch {}
      fireClose();
    }
  });
  req.end();

  return {
    send: (msg) => { if (open && sock) writeFrame(sock, 0x1, Buffer.from(msg, "utf8")); },
    close: () => {
      if (!sock || closed) return;
      try { writeFrame(sock, 0x8, Buffer.alloc(0)); } catch {}
      fireClose();
    },
    isOpen: () => open && !closed,
  };
}

function readFrame(buf: Buffer): { opcode: number; fin: boolean; payload: Buffer; consumed: number } | null {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    // top 32 bits ignored — single-frame payloads from socket.io stay well under 4 GB
    len = buf.readUInt32BE(6);
    off = 10;
  }
  let key: Buffer | null = null;
  if (masked) {
    if (buf.length < off + 4) return null;
    key = buf.subarray(off, off + 4);
    off += 4;
  }
  if (buf.length < off + len) return null;
  let payload = buf.subarray(off, off + len);
  if (key) {
    const unmasked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ key[i % 4];
    payload = unmasked;
  }
  return { opcode, fin, payload: Buffer.from(payload), consumed: off + len };
}

function writeFrame(sock: NetSocket, opcode: number, payload: Buffer): void {
  const len = payload.length;
  const mask = crypto.randomBytes(4);
  let head: Buffer;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 0x80 | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
  sock.write(Buffer.concat([head, mask, masked]));
}

// ---- engine.io v4 over the raw socket ------------------------------------
//
// Framing handled inline; see tests/socket-check.ts for the same logic.
//   "0{...}"  server  open packet
//   "40"      client  connect to default namespace
//   "40{...}" server  namespace ack — only now can we emit
//   "42[...]" either  event ("message" + payload)
//   "2"/"3"   server ping → client pong

export class DocmostSocket {
  private ws: RawWs | null = null;
  private serverUrl: string;
  private token: string;
  private onIncoming: ((event: IncomingWsEvent) => void) | null = null;
  private onUnauthorized: (() => void) | null = null;
  private closed = false;
  private nsReady = false;
  private nsReadyTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // Frames emitted before the namespace ack arrives queue here and get
  // flushed once `40{...}` lands. The plugin's UI already promises
  // "queued — not connected yet"; this is what makes that promise real.
  private pendingFrames: string[] = [];

  constructor(serverUrl: string, token: string) {
    this.serverUrl = serverUrl.replace(/\/+$/, "");
    this.token = token;
  }

  setOnIncoming(handler: (event: IncomingWsEvent) => void): void {
    this.onIncoming = handler;
  }
  setOnUnauthorized(handler: () => void): void {
    this.onUnauthorized = handler;
  }
  isConnected(): boolean {
    return !!this.ws && this.ws.isOpen() && this.nsReady;
  }

  connect(): void {
    if (this.ws || this.closed) return;
    this.openWs();
  }

  disconnect(): void {
    this.closed = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.nsReadyTimer) { clearTimeout(this.nsReadyTimer); this.nsReadyTimer = null; }
    try { this.ws?.close(); } catch {}
    this.ws = null;
    this.nsReady = false;
    this.pendingFrames = [];
  }

  private openWs(): void {
    this.nsReady = false;
    if (this.nsReadyTimer) { clearTimeout(this.nsReadyTimer); this.nsReadyTimer = null; }
    this.ws = openSocketIo(this.serverUrl, this.token, {
      onMessage: (msg) => this.handleFrame(msg),
      onClose: () => {
        this.ws = null;
        this.nsReady = false;
        if (this.nsReadyTimer) { clearTimeout(this.nsReadyTimer); this.nsReadyTimer = null; }
        if (!this.closed) this.scheduleReconnect();
      },
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closed) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closed) this.openWs();
    }, 1500);
  }

  private handleFrame(msg: string): void {
    if (msg.startsWith("0{")) {
      this.ws?.send("40");
    } else if (msg.startsWith("40")) {
      // The gateway's handleConnection (JWT verify + space-room joins) runs
      // asynchronously AFTER socket.io sends this ack. A frame emitted
      // immediately would be dropped by the server's room-membership check,
      // so hold the "ready" flag for a beat before flushing the queue.
      if (this.nsReadyTimer) clearTimeout(this.nsReadyTimer);
      this.nsReadyTimer = setTimeout(() => {
        this.nsReadyTimer = null;
        this.nsReady = true;
        this.flushPending();
      }, 400);
    } else if (msg === "2") {
      this.ws?.send("3");
    } else if (msg.startsWith("42")) {
      // 42[/ns,][ackid]<json-array>  — strip optional namespace and ack id
      // before the JSON. docmost uses the default namespace and no acks,
      // but be defensive in case engine.io's framing changes underneath us.
      let i = 2;
      if (msg[i] === "/") {
        const comma = msg.indexOf(",", i);
        if (comma === -1) return;
        i = comma + 1;
      }
      while (i < msg.length && msg.charCodeAt(i) >= 48 && msg.charCodeAt(i) <= 57) i++;
      let event: string;
      let payload: any;
      try { [event, payload] = JSON.parse(msg.slice(i)); } catch { return; }
      if (event === "Unauthorized") {
        this.closed = true;
        try { this.ws?.close(); } catch {}
        this.ws = null;
        this.nsReady = false;
        this.pendingFrames = [];
        try { this.onUnauthorized?.(); } catch {}
        return;
      }
      if (event === "message") {
        try { this.onIncoming?.(payload as IncomingWsEvent); } catch {}
      }
    }
  }

  // Returns true if the frame went on the wire immediately, false if it
  // was queued for the namespace ack. main.ts uses this distinction to
  // pick between "live" and "queued" notices — see main.ts:530-536.
  private emit(message: Record<string, unknown>): boolean {
    const frame = `42${JSON.stringify(["message", message])}`;
    if (this.closed) return false;
    if (!this.ws) this.connect();
    if (!this.ws || !this.ws.isOpen() || !this.nsReady) {
      this.pendingFrames.push(frame);
      return false;
    }
    this.ws.send(frame);
    return true;
  }

  private flushPending(): void {
    if (!this.ws || !this.ws.isOpen() || !this.nsReady) return;
    const frames = this.pendingFrames;
    this.pendingFrames = [];
    for (const f of frames) this.ws.send(f);
  }

  emitAddTreeNode(
    spaceId: string,
    parentId: string | null,
    data: TreeNodeData,
    index = 0,
  ): boolean {
    return this.emit({
      operation: "addTreeNode",
      spaceId,
      payload: { parentId, index, data },
    });
  }

  emitUpdateOne(
    spaceId: string,
    pageId: string,
    payload: Record<string, unknown>,
  ): boolean {
    return this.emit({
      operation: "updateOne",
      spaceId,
      entity: ["pages"],
      id: pageId,
      payload,
    });
  }

  emitDeleteTreeNode(spaceId: string, node: TreeNodeData): boolean {
    return this.emit({
      operation: "deleteTreeNode",
      spaceId,
      payload: { node },
    });
  }

  emitMoveTreeNode(
    spaceId: string,
    pageId: string,
    parentId: string,
    oldParentId: string | null,
    index: number,
    position: string,
    pageData: Record<string, unknown>,
  ): boolean {
    return this.emit({
      operation: "moveTreeNode",
      spaceId,
      payload: { id: pageId, parentId, oldParentId, index, position, pageData },
    });
  }
}
