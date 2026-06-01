import { io, Socket } from "socket.io-client";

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

export class DocmostSocket {
  private socket: Socket | null = null;
  private serverUrl: string;
  private token: string;
  private onIncoming: ((event: IncomingWsEvent) => void) | null = null;
  private onUnauthorized: (() => void) | null = null;
  private closed = false;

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
    return !!this.socket && this.socket.connected;
  }

  connect(): void {
    if (this.socket || this.closed) return;
    this.socket = io(this.serverUrl, {
      transports: ["websocket"],
      withCredentials: true,
      extraHeaders: { Cookie: `authToken=${this.token}` },
      auth: { token: this.token },
      reconnection: true,
      reconnectionDelay: 1500,
      reconnectionDelayMax: 10_000,
    });
    this.socket.on("message", (data: IncomingWsEvent) => {
      try {
        this.onIncoming?.(data);
      } catch {}
    });
    this.socket.on("Unauthorized", () => {
      this.closed = true;
      try { this.socket?.disconnect(); } catch {}
      this.socket = null;
      try { this.onUnauthorized?.(); } catch {}
    });
  }

  disconnect(): void {
    this.closed = true;
    try { this.socket?.disconnect(); } catch {}
    this.socket = null;
  }

  private emit(message: Record<string, unknown>): boolean {
    if (!this.socket && !this.closed) this.connect();
    const s = this.socket;
    if (!s) return false;
    s.emit("message", message);
    return s.connected;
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
