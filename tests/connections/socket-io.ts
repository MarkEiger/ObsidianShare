import WebSocket from "ws";


const handlers = new Map<string, (...args: any[]) => void>([
    ["open", () => { console.log(`[ws] upgrade ok`); }],
    ["unexpected-response", (_req: any, res: any) =>
        console.log(`[ws] unexpected-response status=${res.statusCode}`)],
    ["error", (e: Error) => console.log(`[ws] error: ${e.message}`)],
    ["close", (code: number, reason: string) => console.log(`[ws] closed code=${code} reason=${reason.toString() || "(none)"}`)],
]);

export class SocketIOClient {
    ws: WebSocket;
    onReady: { resolve: () => void; reject: (e: Error) => void }[];

    
    constructor(url: string, authToken: string) {
        const wsUrl = url.replace(/^http/, "ws") + "/socket.io/?EIO=4&transport=websocket";
        this.onReady = [];
        this.ws = new WebSocket(wsUrl, [], {
            headers: {
                Cookie: `authToken=${authToken}`,
                Origin: url,
            },
        });
        handlers.forEach((handler, event) => {
            this.ws.on(event, handler);
        });
        this.ws.on("message", (data) => this.handle_message(data));
    }


    handle_message(data: WebSocket.Data) {
        // also pretify this function cause it looks like shit
        let sid: string | null = null;
        const msg = data.toString();
        console.log(`[ws<-] ${msg.slice(0, 200)}${msg.length > 200 ? "…" : ""}`);
        if (msg.startsWith("0{")) {
            try { 
                sid = JSON.parse(msg.slice(1)).sid ?? null; 
                console.log(`[ws] received sid=${sid}`);
            } catch {}
            this.ws.send("40"); // connect default namespace
        } else if (msg.startsWith("40")) {
            this.onReady.forEach((p) => p.resolve());
        } else if (msg === "2") {
            this.ws.send("3"); // pong
        } else if (msg.startsWith("42")) {
            try {
                const [event, payload] = JSON.parse(msg.slice(2)) as [string, any];
                if (event === "Unauthorized") {
                    this.onReady.forEach((p) => p.reject(new Error("server emitted Unauthorized")));
                } else {
                    // here i'll need a logic for proper parsing events
                    console.log(`[ws] received event=${event} payload=${JSON.stringify(payload).slice(0, 200)}${JSON.stringify(payload).length > 200 ? "…" : ""}`);
                }
            } catch {}
        } else {
            console.log(`[ws] received unrecognized message: ${msg.slice(0, 200)}${msg.length > 200 ? "…" : ""}`);
        }
    }

  async wait_for_connection(): Promise<boolean> {
    try {
      await new Promise<void>((resolve, reject) => {
        this.onReady.push({ resolve, reject });
        setTimeout(() => reject(new Error("TIMEOUT (no namespace ack within 5s)")), 5000);
      });
        return true;
    } catch (e) {
      console.log(`Socket result: FAILED — ${(e as Error).message}`);
      try { 
        this.ws.close(); 
      } catch {
      }
      return false;
    }
  }

    rename(space_id: string ,id: string, newTitle: string, slugId: string | null, parentPageId: string | null, icon: string | null) {
        const frame = `42${JSON.stringify([
        "message",
            {
                operation: "updateOne",
                spaceId: space_id,
                entity: ["pages"],
                id,
                payload: { title: newTitle, slugId, parentPageId, icon },
            },
        ])
        }`;
        console.log(`[ws->] ${frame.slice(0, 200)}${frame.length > 200 ? "…" : ""}`);
        this.ws.send(frame);
    }


    // todo: understand where the index comes from
    createPage(space_id: string, title: string, content: string, parentPageId: string | null, index: number | null) {
        const frame = `42${JSON.stringify([
        "message",
            {
                operation: "addTreeNode",
                spaceId: space_id,
                entity: ["pages"],
                payload: { parentPageId, index, data: content },
            },
        ])}`;
        console.log(`[ws->] ${frame.slice(0, 200)}${frame.length > 200 ? "…" : ""}`);
        this.ws.send(frame);
    }

    //todos:
    // - createPage   addTreeNode
    // - movePage     moveTreeNode
    // - deletePage   deleteTreeNode

    //other todos which are not direct api mappings but still important:
    // - handle incoming events (e.g. page updates from other clients)
    // display cursor
    // first order: prettify so that this code can be used


}