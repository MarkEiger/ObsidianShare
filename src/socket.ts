const LOG = "[docmost-socket]";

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

function requireNode<T = unknown>(mod: string): T {
  const r =
    (typeof window !== "undefined" && (window as any).require) ||
    (typeof (globalThis as any).require !== "undefined" && (globalThis as any).require) ||
    null;
  if (!r) throw new Error("Node 'require' not available in this environment");
  return r(mod) as T;
}

export class DocmostSocket {
  private ws: any = null;
  private opened = false;
  private connected = false;
  private url: string;
  private cookie: string;
  private queue: string[] = [];
  private reconnectTimer: number | null = null;
  private closed = false;

  constructor(serverUrl: string, token: string) {
    const base = serverUrl.replace(/^http/i, "ws").replace(/\/+$/, "");
    this.url = `${base}/socket.io/?EIO=4&transport=websocket`;
    this.cookie = `authToken=${token}`;
  }

  isConnected(): boolean {
    return this.connected;
  }

  connect(): void {
    if (this.ws || this.closed) return;
    let WSCtor: any;
    try {
      WSCtor = requireNode<any>("ws");
    } catch (e) {
      console.error(LOG, "cannot load 'ws' module:", e);
      return;
    }
    console.log(LOG, "connecting to", this.url);
    let ws: any;
    try {
      ws = new WSCtor(this.url, { headers: { Cookie: this.cookie } });
    } catch (e) {
      console.error(LOG, "ws constructor failed", e);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.on("open", () => console.log(LOG, "transport open"));
    ws.on("message", (data: any) =>
      this.onMessage(typeof data === "string" ? data : data.toString()),
    );
    ws.on("close", (code: number, reason: any) => {
      console.log(LOG, "ws close", code, reason?.toString?.());
      this.opened = false;
      this.connected = false;
      this.ws = null;
      this.scheduleReconnect();
    });
    ws.on("error", (err: any) => console.error(LOG, "ws error", err?.message ?? err));
  }

  disconnect(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try {
      this.ws?.close();
    } catch (e) {
      console.warn(LOG, "close failed", e);
    }
    this.ws = null;
    this.opened = false;
    this.connected = false;
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      console.log(LOG, "reconnecting…");
      this.connect();
    }, 3000);
  }

  private onMessage(data: string): void {
    if (!data) return;
    const type = data[0];
    const rest = data.substring(1);
    if (type === "0") {
      try {
        const info = JSON.parse(rest);
        this.opened = true;
        console.log(LOG, "engine.io OPEN sid=", info.sid, "pingInterval=", info.pingInterval);
        this.rawSend("40");
      } catch (e) {
        console.error(LOG, "OPEN parse failed", e);
      }
    } else if (type === "2") {
      this.rawSend("3");
    } else if (type === "4") {
      const sub = rest[0];
      if (sub === "0") {
        this.connected = true;
        console.log(LOG, "socket.io CONNECT ack; flushing queue size=", this.queue.length);
        while (this.queue.length) this.rawSend(this.queue.shift()!);
      } else if (sub === "4") {
        console.error(LOG, "socket.io CONNECT_ERROR", rest.substring(1));
      } else if (sub === "1") {
        console.warn(LOG, "socket.io DISCONNECT", rest.substring(1));
        this.connected = false;
      }
    }
  }

  private rawSend(frame: string): void {
    if (!this.ws || this.ws.readyState !== 1) {
      console.warn(LOG, "rawSend while not open; dropping", frame.substring(0, 40));
      return;
    }
    try {
      this.ws.send(frame);
    } catch (e) {
      console.error(LOG, "ws.send failed", e);
    }
  }

  private emitFrame(event: string, payload: unknown): void {
    const frame = `42${JSON.stringify([event, payload])}`;
    if (!this.connected) {
      console.log(LOG, "queue (not connected yet):", event);
      this.queue.push(frame);
      if (!this.ws) this.connect();
      return;
    }
    console.log(LOG, "emit", event, JSON.stringify(payload).slice(0, 200));
    this.rawSend(frame);
  }

  emitAddTreeNode(
    spaceId: string,
    parentId: string | null,
    data: TreeNodeData,
    index = 0,
  ): void {
    this.emitFrame("message", {
      operation: "addTreeNode",
      spaceId,
      payload: { parentId, index, data },
    });
  }

  emitUpdateOne(
    spaceId: string,
    pageId: string,
    payload: Record<string, unknown>,
  ): void {
    this.emitFrame("message", {
      operation: "updateOne",
      spaceId,
      entity: ["pages"],
      id: pageId,
      payload,
    });
  }

  emitDeleteTreeNode(spaceId: string, node: TreeNodeData): void {
    this.emitFrame("message", {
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
  ): void {
    this.emitFrame("message", {
      operation: "moveTreeNode",
      spaceId,
      payload: { id: pageId, parentId, oldParentId, index, position, pageData },
    });
  }
}
