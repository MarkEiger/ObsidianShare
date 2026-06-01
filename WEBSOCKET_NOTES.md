# Docmost WebSocket (socket.io) — How tree mutations flow

This is a short tour of how Docmost wires socket.io for page tree events
(create / rename / move / delete), and **how the connection is authenticated**.
The goal is to give you enough to replicate the pattern.

---

## 1. Auth model in one paragraph

Docmost uses a **JWT stored in an HTTP-only cookie named `authToken`**. The
client opens a socket.io connection with `withCredentials: true`, which
causes the browser to send all cookies on the WebSocket handshake. The
server (NestJS gateway) reads `client.handshake.headers.cookie`, parses out
`authToken`, verifies it as a JWT of type `ACCESS`, and on success stores
`userId` on `client.data` and joins the socket to a set of rooms. **There is
no separate auth message** — auth happens once at connect time.

There is a second, separate token (`JwtType.COLLAB`) used by the Yjs /
Hocuspocus document-collab server. That one is fetched via REST
(`/auth/collab-token`) and passed via the Hocuspocus auth handshake. It is
*not* used by the socket.io gateway covered here.

---

## 2. Client setup

### 2a. Open the socket once, store it in a Jotai atom

`apps/client/src/features/user/user-provider.tsx`

```ts
import { io } from "socket.io-client";
import { SOCKET_URL } from "@/features/websocket/types";
import { socketAtom } from "@/features/websocket/atoms/socket-atom.ts";

const [, setSocket] = useAtom(socketAtom);

useEffect(() => {
  if (isLoading || isError) return;

  const newSocket = io(SOCKET_URL, {
    transports: ["websocket"],
    withCredentials: true,   // <-- sends the authToken cookie
  });

  setSocket(newSocket);
  newSocket.on("connect", () => console.log("ws connected"));

  return () => newSocket.disconnect();
}, [isError, isLoading]);
```

Notes:
- `SOCKET_URL` is literally `undefined` (`apps/client/src/features/websocket/types/constants.ts`),
  which makes socket.io default to the current page origin. Same host as
  the REST API → same cookies → no CORS/auth wiring needed on the client.
- The socket is *one global instance* held in a Jotai atom
  (`apps/client/src/features/websocket/atoms/socket-atom.ts`) so any hook
  can grab it.

### 2b. Emit events with a thin helper

`apps/client/src/features/websocket/use-query-emit.ts`

```ts
export const useQueryEmit = () => {
  const [socket] = useAtom(socketAtom);
  return (input: WebSocketEvent) => {
    socket?.emit("message", input);   // ALL events use the channel "message"
  };
};
```

Every client→server message goes on the single `"message"` event. The
`operation` field inside the payload tells the server what kind it is.

### 2c. Where tree events are emitted

`apps/client/src/features/page/tree/hooks/use-tree-mutation.ts`
(this is the file you highlighted at line 198)

```ts
const emit = useQueryEmit();

// after creating a page (REST), tell other clients:
emit({
  operation: "addTreeNode",
  spaceId,
  payload: { parentId, index, data },
});

// after moving:
emit({
  operation: "moveTreeNode",
  spaceId,
  payload: { id: draggedNodeId, parentId, oldParentId, index, position, pageData },
});

// after deleting:
emit({
  operation: "deleteTreeNode",
  spaceId,
  payload: { node: node.data },
});
```

Pattern: the REST mutation is the source of truth (`mutateAsync` first).
The websocket emit is purely a notification so other connected clients can
patch their local tree state without refetching. The `setTimeout(..., 50)`
just defers the emit a tick to let React state settle.

Renames are interesting — `onRename` only calls the REST update; the
broadcast happens server-side from the page-update flow as an `updateOne`
event (see `use-tree-socket.ts` case `"updateOne"`).

### 2d. Receiving events

`apps/client/src/features/websocket/use-tree-socket.ts`

```ts
socket?.on("message", (event: WebSocketEvent) => {
  const treeApi = new SimpleTree<SpaceTreeNode>(initialTreeData.current);

  switch (event.operation) {
    case "addTreeNode":    treeApi.create({ ... }); break;
    case "moveTreeNode":   treeApi.move({ ... }); treeApi.update({ ... }); break;
    case "deleteTreeNode": treeApi.drop({ id: event.payload.node.id }); break;
    case "updateOne":      /* rename / icon change */ break;
  }
  setTreeData(treeApi.data);
});
```

Same `"message"` channel both ways — server fan-out reuses the event shape
the client sent.

---

## 3. Server setup (NestJS gateway)

### 3a. Connection + auth + room join

`apps/server/src/ws/ws.gateway.ts`

```ts
import * as cookie from 'cookie';

@WebSocketGateway({ cors: { origin: '*' }, transports: ['websocket'] })
export class WsGateway implements OnGatewayConnection, OnGatewayInit {
  constructor(
    private tokenService: TokenService,
    private spaceMemberRepo: SpaceMemberRepo,
    private wsService: WsService,
  ) {}

  async handleConnection(client: Socket): Promise<void> {
    try {
      const cookies = cookie.parse(client.handshake.headers.cookie);
      const token: JwtPayload = await this.tokenService.verifyJwt(
        cookies['authToken'],
        JwtType.ACCESS,
      );

      const userId = token.sub;
      const workspaceId = token.workspaceId;
      client.data.userId = userId;          // stash for later authz checks

      // Join every room this user is allowed to receive events in
      const userSpaceIds = await this.spaceMemberRepo.getUserSpaceIds(userId);
      const userRoom      = `user-${userId}`;
      const workspaceRoom = `workspace-${workspaceId}`;
      const spaceRooms    = userSpaceIds.map((id) => `space-${id}`);

      client.join([userRoom, workspaceRoom, ...spaceRooms]);
    } catch {
      client.emit('Unauthorized');
      client.disconnect();                  // hard-close unauth sockets
    }
  }

  @SubscribeMessage('message')
  async handleMessage(client: Socket, data: any): Promise<void> {
    if (this.wsService.isTreeEvent(data)) {
      await this.wsService.handleTreeEvent(client, data);
    }
  }
}
```

Key ideas:
- **No NestJS `@UseGuards` on the gateway.** Auth is handled imperatively
  in `handleConnection` because guards run per-message, but the cookie is
  only available at handshake. Doing it once at connect and storing
  `userId` on `client.data` is the standard socket.io pattern.
- **Rooms are populated up front** based on space membership. That makes
  authorization on broadcast as cheap as a room check.

### 3b. Broadcast with permission checks

`apps/server/src/ws/ws.service.ts`

```ts
async handleTreeEvent(client: Socket, data: any): Promise<void> {
  const room = `space-${data.spaceId}`;

  // 1. Sender must actually be a member of that space room
  if (!client.rooms.has(room)) return;

  // 2. Fast path: no per-page restrictions in this space -> fan out
  const hasRestrictions = await this.spaceHasRestrictions(data.spaceId);
  if (!hasRestrictions) {
    client.broadcast.to(room).emit('message', data);
    return;
  }

  // 3. Restricted path: only deliver to users with access to that page
  const pageId = this.extractPageId(data);
  await this.broadcastToAuthorizedUsers(room, client.data.userId, pageId, data);
}
```

Allow-listed operations:

```ts
// apps/server/src/ws/ws.utils.ts
export const TREE_EVENTS = new Set([
  'updateOne', 'addTreeNode', 'moveTreeNode', 'deleteTreeNode',
  'refetchRootTreeNodeEvent',
]);
```

Anything not in this set is ignored — clients can't invent ops.

---

## 4. Minimal recipe to replicate

If you want to copy this pattern into another app:

**Server (NestJS + socket.io):**
1. Create a `@WebSocketGateway({ transports: ['websocket'] })`.
2. In `handleConnection`, parse the `cookie` header off
   `client.handshake.headers.cookie`, verify your JWT, store identity on
   `client.data`, call `client.disconnect()` on failure.
3. `client.join(...)` the user into the rooms they should receive events
   for (per-user room + per-resource rooms).
4. Use a single `@SubscribeMessage('message')` and dispatch by a
   whitelisted `operation` field.
5. Broadcast with `client.broadcast.to(room).emit('message', data)` so
   the sender doesn't echo to itself.

**Client (socket.io-client):**
1. `io(undefined, { transports: ['websocket'], withCredentials: true })`
   so the browser ships your auth cookie on the handshake. Make sure the
   socket origin matches the cookie's domain or this won't work.
2. Hold the socket in a single global store (atom / context / zustand).
3. Wrap `socket.emit('message', { operation, ...payload })` in a tiny
   hook so callers don't touch the raw socket.
4. Apply REST first, emit second — treat the websocket as a notification
   channel, not the system of record.

---

## 5. Gotchas worth knowing

- **`withCredentials` requires the right CORS config on the server.**
  Docmost gets away with `cors: { origin: '*' }` only because in practice
  the client lives on the same origin (so the cookie is first-party). If
  you serve client and ws on different origins you need an explicit
  origin and `credentials: true`.
- **The cookie must not be SameSite=Strict cross-site**, or the handshake
  won't carry it. Lax/None as appropriate.
- **No reconnection auth refresh.** If the token expires while the socket
  is open the connection stays open until disconnect. On reconnect the
  fresh cookie is read again. If you need mid-session re-auth, add a
  `setInterval` on the server side or rotate via a custom event.
- **Rooms are joined at connect time only.** If a user is added to a new
  space while connected, they won't receive its events until they
  reconnect. Docmost lives with this; if you don't want to, add a
  server-emitted "join-room" hook tied to membership changes.
