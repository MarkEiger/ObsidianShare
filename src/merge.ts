// Conflict resolution that mirrors Docmost.
//
// Docmost never picks a side for page CONTENT: every editor is a Yjs client
// of the page's Hocuspocus document, and edits made while offline are kept
// as unacknowledged Yjs updates (apps/client/src/features/editor/hooks/
// page-draft-cache.ts) and replayed on reconnect, where the CRDT merges
// them with whatever happened on the server meanwhile.
//
// Obsidian edits a markdown FILE, not a Yjs doc, so between live sessions
// we only have three texts: the last-synced common ancestor (`base`), the
// file (`local`) and the server's current document (`remote`). merge3
// turns base→local and base→remote into two concurrent Yjs edit streams
// over a shared ancestor and lets Yjs merge them — so the outcome is the
// same one Docmost would produce had both edits been made live:
//   - edits to different places all survive;
//   - concurrent inserts at the same spot are both kept (deterministic order);
//   - text deleted on either side is deleted; inserts inside it survive.
// The merged markdown is then written into the live document as a block /
// character diff (CollabSession.setMarkdown), never as a REST "replace" —
// /pages/update with content deletes and rebuilds the whole Yjs fragment
// server-side (collaboration.handler.ts updatePageContent), which would
// wipe concurrent edits.
//
// Titles, moves and deletes are plain REST row updates in Docmost: last
// write wins on the server. The one thing Docmost refuses to lose is a
// writer's unsynced work when the page becomes read-only (e.g. trashed):
// it keeps a recovery copy outside the synced state (page-draft-cache.ts
// `discard` → "refused-copy"). We do the same with a recovery file.

import * as Y from "yjs";
import type { CollabClient, CollabSession } from "./collab";

// ---- tokenised Myers diff ------------------------------------------------

// Words, runs of whitespace, single other chars. Word granularity keeps
// merged results readable (no interleaved half-words).
function tokenize(s: string): string[] {
  return s.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
}

interface Hunk {
  // character range [from, to) in the OLD text, replaced by `text`
  from: number;
  to: number;
  text: string;
}

function diffTokens(a: string[], b: string[]): Array<[number, number, number, number]> {
  // Returns edit regions as [aStart, aEnd, bStart, bEnd] in token indices.
  // Common prefix/suffix trimmed first; Myers O(ND) on the middle.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const n = A.length;
  const m = B.length;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0) return [[pre, pre + n, pre, pre + m]];

  const max = n + m;
  const off = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  // backtrack into a list of (x,y) moves → edit regions
  const regions: Array<[number, number, number, number]> = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const vv = trace[d];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1])) prevK = k + 1;
    else prevK = k - 1;
    const prevX = vv[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
    }
    // one edit step: (prevX,prevY) → (x,y)
    regions.push([prevX, x, prevY, y]);
    x = prevX;
    y = prevY;
  }
  // whatever is left down to (0,0) is a common run, not an edit
  regions.reverse();
  // coalesce adjacent single-step edits into regions
  const merged: Array<[number, number, number, number]> = [];
  for (const r of regions) {
    if (r[0] === r[1] && r[2] === r[3]) continue;
    const last = merged[merged.length - 1];
    if (last && last[1] === r[0] && last[3] === r[2]) {
      last[1] = r[1];
      last[3] = r[3];
    } else merged.push([...r] as [number, number, number, number]);
  }
  return merged.map(([a0, a1, b0, b1]) => [a0 + pre, a1 + pre, b0 + pre, b1 + pre]);
}

export function diffHunks(oldText: string, newText: string): Hunk[] {
  if (oldText === newText) return [];
  const a = tokenize(oldText);
  const b = tokenize(newText);
  const aOff = [0];
  for (const t of a) aOff.push(aOff[aOff.length - 1] + t.length);
  const bOff = [0];
  for (const t of b) bOff.push(bOff[bOff.length - 1] + t.length);
  return diffTokens(a, b).map(([a0, a1, b0, b1]) => ({
    from: aOff[a0],
    to: aOff[a1],
    text: newText.slice(bOff[b0], bOff[b1]),
  }));
}

// ---- 3-way merge through Yjs ---------------------------------------------

const BASE_CLIENT = 1;
// Concurrent inserts at the same position are ordered by Yjs client id;
// the lower id lands first, so remote text precedes local text.
const REMOTE_CLIENT = 2;
const LOCAL_CLIENT = 3;

function branch(baseUpdate: Uint8Array, baseSv: Uint8Array, client: number, hunks: Hunk[]): Uint8Array {
  const d = new Y.Doc();
  d.clientID = client;
  Y.applyUpdate(d, baseUpdate);
  const t = d.getText("t");
  d.transact(() => {
    // apply back-to-front so earlier offsets stay valid
    for (let i = hunks.length - 1; i >= 0; i--) {
      const h = hunks[i];
      if (h.to > h.from) t.delete(h.from, h.to - h.from);
      if (h.text) t.insert(h.from, h.text);
    }
  });
  const u = Y.encodeStateAsUpdate(d, baseSv);
  d.destroy();
  return u;
}

export function merge3(base: string, local: string, remote: string): string {
  if (local === remote) return local;
  if (local === base) return remote;
  if (remote === base) return local;

  const remoteHunks = diffHunks(base, remote);
  // The same edit made on both sides is applied once, not twice.
  const seen = new Set(remoteHunks.map((h) => `${h.from}:${h.to}:${h.text}`));
  const localHunks = diffHunks(base, local).filter((h) => !seen.has(`${h.from}:${h.to}:${h.text}`));

  const b = new Y.Doc();
  b.clientID = BASE_CLIENT;
  b.getText("t").insert(0, base);
  const bu = Y.encodeStateAsUpdate(b);
  const bsv = Y.encodeStateVector(b);
  b.destroy();

  const out = new Y.Doc();
  Y.applyUpdate(out, bu);
  Y.applyUpdate(out, branch(bu, bsv, REMOTE_CLIENT, remoteHunks));
  Y.applyUpdate(out, branch(bu, bsv, LOCAL_CLIENT, localHunks));
  const s = out.getText("t").toString();
  out.destroy();
  return s;
}

// ---- applying a merge to the live document -------------------------------

export type ReconcileOutcome =
  | { kind: "unchanged"; markdown: string } // nothing to do
  | { kind: "remote"; markdown: string } // file should take the server version
  | { kind: "pushed"; markdown: string } // local edits went into the doc (no remote edits)
  | { kind: "merged"; markdown: string } // both sides changed; merged
  | { kind: "no-base"; markdown: string }; // both changed, no ancestor: server kept, local saved aside

// Decide what the document and file should become, given the server's
// current markdown. `base` is the last text both sides agreed on (undefined
// for pages synced before bases were tracked). `localDirty` tells whether
// the file has edits since the last sync (from the stored hash) — used only
// when there is no base.
export function reconcile(
  base: string | undefined,
  local: string,
  remote: string,
  localDirty: boolean,
): ReconcileOutcome {
  if (local === remote) return { kind: "unchanged", markdown: remote };
  if (base === undefined) {
    if (!localDirty) return { kind: "remote", markdown: remote };
    if (remote.trim() === "") return { kind: "pushed", markdown: local };
    return { kind: "no-base", markdown: remote };
  }
  if (local === base) return { kind: "remote", markdown: remote };
  if (remote === base) return { kind: "pushed", markdown: local };
  return { kind: "merged", markdown: merge3(base, local, remote) };
}

export function waitFor(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 50);
    };
    tick();
  });
}

// Merge `local` into page `pageId`'s live document through Hocuspocus,
// exactly like a reconnecting Docmost client: open (or reuse) a session,
// wait for the server state, apply the merge as Yjs ops, wait until the
// server acknowledged them. Returns the outcome; `markdown` is what the
// local file should now contain (and the new base).
export async function mergeViaCollab(
  client: CollabClient,
  pageId: string,
  base: string | undefined,
  local: string,
  localDirty: boolean,
  timeoutMs = 15000,
): Promise<ReconcileOutcome> {
  // shared session: reuse the editor's if open, release our hold at the end
  const session: CollabSession = await client.open(pageId, { onRemoteMarkdown: () => {}, onStatus: () => {} });
  try {
    await waitFor(() => session.isSynced(), timeoutMs, "collab sync");
    if (session.isReadOnly()) throw new ReadOnlyPageError(pageId);
    const outcome = reconcile(base, local, session.getMarkdown(), localDirty);
    if (outcome.kind === "pushed" || outcome.kind === "merged") {
      session.setMarkdown(outcome.markdown);
      await waitFor(() => !session.hasUnsyncedChanges(), timeoutMs, "server ack");
      // normalise to the document's own rendering
      outcome.markdown = session.getMarkdown();
    }
    return outcome;
  } finally {
    session.close();
  }
}

export class ReadOnlyPageError extends Error {
  constructor(public pageId: string) {
    super(`page ${pageId} is read-only (trashed or no edit permission)`);
  }
}
