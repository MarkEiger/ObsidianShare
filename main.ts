import { MarkdownView, Notice, Plugin, TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import { io, Socket } from "socket.io-client";
import { DocmostApi } from "./src/api";
import { CollabClient, CollabSession, deriveCollabUrl } from "./src/collab";
import { DocmostSocket } from "./src/socket";
import { SyncEngine, hash } from "./src/sync";
import { DocmostSettingsTab } from "./src/settings";
import { DEFAULT_SETTINGS, DocmostSettings } from "./src/types";
export default class DocmostPlugin extends Plugin {
  settings!: DocmostSettings;
  private _api: DocmostApi | null = null;
  private _sync: SyncEngine | null = null;
  private _collab: CollabClient | null = null;
  private _socket: DocmostSocket | null = null;
  private _activeSession: CollabSession | null = null;
  private _activeFile: TFile | null = null;
  private _suppressEditorSync = false;
  private _seenPaths = new Set<string>();
  private _opChain: Promise<void> = Promise.resolve();
  private _ready = false;
  private _autoPushTimers = new Map<string, number>();
  private _suppressRemoteEcho = new Set<string>();

  // Remote-applied folder operations ripple events to descendants whose
  // paths were never individually suppressed — match by prefix.
  private isSuppressed(path: string): boolean {
    if (this._suppressRemoteEcho.has(path)) return true;
    for (const p of this._suppressRemoteEcho) {
      if (path.startsWith(p + "/")) return true;
    }
    return false;
  }

  private scheduleAutoPush(file: TFile, delay = 600): void {
    const path = file.path;
    const prev = this._autoPushTimers.get(path);
    if (prev) window.clearTimeout(prev);
    const id = window.setTimeout(() => {
      this._autoPushTimers.delete(path);
      this.enqueue(`auto-push ${path}`, () => this.autoPushFile(path));
    }, delay);
    this._autoPushTimers.set(path, id);
  }

  private async autoPushFile(path: string): Promise<void> {
    if (!this.settings.authToken) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension !== "md") return;
    await this.ensureSync();
    const m = this._sync!.getMapping(file.path);
    const s = this._sync!.spaceForFile(file.path, this.settings.spaces);
    if (!s) return;
    if (this._activeSession && this._activeFile?.path === file.path) return;
    if (!m) {
      await this._sync!.pushFile(file, s.spaceId, s.folder);
      return;
    }
    const content = await this.app.vault.cachedRead(file);
    if (m.lastSyncedHash === hash(content)) return;
    // pushTitleFor: never send the basename as title in idAsFilename mode —
    // the basename is the page UUID and would rename the page for everyone.
    const title = this._sync!.pushTitleFor(file);
    const updated = await this.api().updatePageMarkdown(m.pageId, content, title);
    m.lastSyncedHash = hash(content);
    m.remoteUpdatedAt = updated?.updatedAt ?? m.remoteUpdatedAt;
    if (title !== undefined) m.title = title;
    await this._sync!.save();
    this.ensureSocket()?.emitUpdateOne(m.spaceId, m.pageId, {
      title: title ?? m.title,
      slugId: (updated as any)?.slugId,
      parentPageId: updated?.parentPageId ?? null,
      icon: updated?.icon ?? null,
    });
  }

  async testSocketEmit(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") {
      new Notice("Open a markdown file first");
      return;
    }
    if (!this.settings.authToken) {
      new Notice("Not logged in to Docmost");
      return;
    }
    await this.ensureSync();
    const m = this._sync!.getMapping(file.path);
    if (!m) {
      new Notice("This file isn't mapped to a Docmost page; push it first");
      return;
    }
    const before = await this.app.vault.read(file);
    const after = before + "a";
    this._suppressRemoteEcho.add(file.path);
    await this.app.vault.modify(file, after);
    setTimeout(() => this._suppressRemoteEcho.delete(file.path), 1500);
    const updated = await this.api().updatePageMarkdown(m.pageId, after, this._sync!.pushTitleFor(file));
    m.lastSyncedHash = hash(after);
    await this._sync!.save();

    const url = this.settings.serverUrl.replace(/\/+$/, "");
    const token = this.settings.authToken;
    console.log("[test] preparing io() to", url, "tokenTail=…" + token.slice(-8));

    // Inject the authToken cookie into Electron's session jar so the browser
    // WebSocket upgrade carries it automatically (same as a logged-in browser tab).
    try {
      const electronMod: any = (window as any).require?.("electron");
      let remoteSession: any = electronMod?.remote?.session?.defaultSession;
      if (!remoteSession) {
        try {
          const remote = (window as any).require?.("@electron/remote");
          remoteSession = remote?.session?.defaultSession ?? remote?.getCurrentWindow?.().webContents?.session;
        } catch (e) {
          console.warn("[test] @electron/remote unavailable:", e);
        }
      }
      if (!remoteSession) {
        try {
          remoteSession = electronMod?.webFrame?.session ?? null;
        } catch {}
      }
      if (remoteSession?.cookies?.set) {
        const parsed = new URL(url);
        await remoteSession.cookies.set({
          url,
          name: "authToken",
          value: token,
          domain: parsed.hostname,
          path: "/",
          sameSite: "no_restriction",
        });
        const got = await remoteSession.cookies.get({ name: "authToken", url });
        console.log("[test] cookie set via Electron session; cookies returned:", got?.length ?? 0);
      } else {
        console.warn(
          "[test] could not access Electron session API in renderer. ",
          "If the browser WS upgrade doesn't include Cookie, server will reject with Unauthorized.",
        );
      }
    } catch (e) {
      console.error("[test] cookie injection threw:", e);
    }

    const socket: Socket = io(url, {
      transports: ["websocket"],
      withCredentials: true,
      extraHeaders: { Cookie: `authToken=${token}` },
    });

    socket.on("connect", () => {
      console.log("[test] connect; sid=", socket.id);
      new Notice("Test: connected to /socket.io");
      const msg = {
        operation: "updateOne",
        spaceId: m.spaceId,
        entity: ["pages"],
        id: m.pageId,
        payload: {
          title: file.basename,
          slugId: (updated as any)?.slugId,
          parentPageId: updated?.parentPageId ?? null,
          icon: updated?.icon ?? null,
        },
      };
      console.log("[test] emit message:", msg);
      socket.emit("message", msg);
      console.log("[test] emit done");
    });

    socket.on("disconnect", (reason) => {
      console.log("[test] disconnect:", reason);
    });

    socket.on("connect_error", (error: any) => {
      console.error("[test] connect_error:", error?.message ?? error, error);
      new Notice(`Test: connect_error ${error?.message ?? error}`);
    });

    socket.on("Unauthorized", () => {
      console.error("[test] server emitted Unauthorized");
      new Notice("Test: Unauthorized from gateway");
    });

    socket.on("message", (data: any) => {
      console.log("[test] incoming message:", data);
    });

    socket.onAny((event, ...args) => {
      console.log("[test] onAny event=", event, "args=", args);
    });

    setTimeout(() => {
      console.log("[test] auto-disconnect after 30s; final connected=", socket.connected);
      socket.disconnect();
    }, 30_000);
  }

  private enqueue(label: string, fn: () => Promise<void>): Promise<void> {
    const next = this._opChain.catch(() => {}).then(async () => {
      try {
        await fn();
      } catch (e) {
      }
    });
    this._opChain = next;
    return next;
  }

  async onload(): Promise<void> {
    await this.loadSettings();
    this.applyDisplayAsA();
    this.applyTitleOverlay();
    this.addSettingTab(new DocmostSettingsTab(this.app, this));

    this.addCommand({
      id: "docmost-login",
      name: "Docmost: Login",
      callback: () =>
        this.guard(async () => {
          await this.login();
          new Notice("Docmost: logged in");
        }),
    });

    this.addCommand({
      id: "docmost-reconnect-socket",
      name: "Docmost: Reconnect socket.io",
      callback: () =>
        this.guard(async () => {
          this.teardownSocket();
          this.ensureSocket();
          new Notice("Docmost: reconnecting socket.io…");
        }),
    });

    this.addCommand({
      id: "docmost-diag-auth",
      name: "Docmost: Diagnose auth (cookie-only test)",
      callback: () =>
        this.guard(async () => {
          if (!this.settings.authToken) throw new Error("Not logged in");
          const r = await this.api().testCookieOnly();
          new Notice(
            r.ok
              ? `Docmost: cookie accepted (status ${r.status}). Socket.io 'Unauthorized' must mean Cookie header is being stripped on WS upgrade (reverse proxy).`
              : `Docmost: cookie REJECTED by /users/me (status ${r.status}). Re-login to refresh the token.`,
            12_000,
          );
        }),
    });

    this.addCommand({
      id: "docmost-sync-all",
      name: "Docmost: Sync all",
      callback: () =>
        this.guard(async () => {
          await this.ensureSync();
          const { pushed, pulled } = await this._sync!.syncAll(this.settings.spaces);
          new Notice(`Docmost: pushed ${pushed}, pulled ${pulled}`);
        }),
    });

    this.addCommand({
      id: "docmost-pull-all-spaces",
      name: "Docmost: Pull all enabled spaces",
      callback: () =>
        this.guard(async () => {
          await this.ensureSync();
          const enabled = this.settings.spaces.filter((s) => s.enabled);
          if (!enabled.length) throw new Error("No enabled spaces configured");
          let total = 0;
          for (const s of enabled) {
            total += await this._sync!.pullSpace(s.spaceId, s.folder);
          }
          new Notice(`Docmost: pulled ${total} pages from ${enabled.length} space(s)`);
        }),
    });

    this.addCommand({
      id: "docmost-push-current",
      name: "Docmost: Push current note",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (checking) return true;
        this.guard(async () => {
          await this.ensureSync();
          const s = this._sync!.spaceForFile(file.path, this.settings.spaces);
          if (!s)
            throw new Error(
              "This note is not inside any configured Docmost space folder.",
            );
          await this._sync!.pushFile(file, s.spaceId, s.folder);
          new Notice(`Docmost: pushed ${file.basename} → "${s.spaceName}"`);
        });
        return true;
      },
    });

    this.addCommand({
      id: "docmost-pull-current",
      name: "Docmost: Pull current note",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (checking) return true;
        this.guard(async () => {
          await this.ensureSync();
          const ok = await this._sync!.pullFile(file);
          if (!ok) new Notice("This note is not mapped to a Docmost page");
          else new Notice(`Docmost: pulled ${file.basename}`);
        });
        return true;
      },
    });

    this.addCommand({
      id: "docmost-toggle-realtime",
      name: "Docmost: Toggle realtime sync",
      callback: () =>
        this.guard(async () => {
          this.settings.realtime = !this.settings.realtime;
          await this.saveSettings();
          if (this.settings.realtime) await this.startRealtime();
          else await this.stopRealtime();
          new Notice(`Docmost realtime: ${this.settings.realtime ? "on" : "off"}`);
        }),
    });

    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (this.settings.realtime) this.attachActive(file);
      }),
    );

    this.registerEvent(
      this.app.workspace.on("editor-change", (editor, info) => {
        if (!this._activeSession || !this._activeFile) return;
        if (this._suppressEditorSync) return;
        const file = (info as any)?.file as TFile | undefined;
        if (!file || file.path !== this._activeFile.path) return;
        const content = editor.getValue();
        this._activeSession.setMarkdown(content);
      }),
    );

    this.registerEvent(
      this.app.vault.on("modify", (f) => {
        if (!(f instanceof TFile) || f.extension !== "md") return;
        if (this._suppressEditorSync) return;
        if (this.isSuppressed(f.path)) return;
        if (f === this._activeFile && this._activeSession) {
          const view = this.app.workspace.getActiveViewOfType(MarkdownView);
          if (!(view && view.file && view.file.path === f.path)) {
            this.pushLocalToCollab(f);
          }
          return;
        }
        this.scheduleAutoPush(f);
      }),
    );

    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        if (!this._ready) return;
        const t = this._autoPushTimers.get(oldPath);
        if (t) {
          window.clearTimeout(t);
          this._autoPushTimers.delete(oldPath);
        }
        if (this._seenPaths.has(oldPath)) {
          this._seenPaths.delete(oldPath);
          this._seenPaths.add(f.path);
        }
        if (this.isSuppressed(f.path) || this.isSuppressed(oldPath)) {
          return;
        }
        if (f instanceof TFile && f.extension === "md") {
          this.enqueue(`rename-file ${oldPath} → ${f.path}`, () => this.onVaultRename(f, oldPath));
        } else if (f instanceof TFolder) {
          this.enqueue(`rename-folder ${oldPath} → ${f.path}`, () => this.onVaultRenameFolder(f, oldPath));
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on("create", (f) => {
        if (!this._ready) return;
        if (this.isSuppressed(f.path)) {
          this._seenPaths.add(f.path);
          return;
        }
        if (this._seenPaths.has(f.path)) return;
        this._seenPaths.add(f.path);
        if (f instanceof TFolder) {
          this.enqueue(`create-folder ${f.path}`, () => this.onVaultCreateFolder(f));
        } else if (f instanceof TFile && f.extension === "md") {
          this.enqueue(`create-file ${f.path}`, () => this.onVaultCreateFile(f));
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on("delete", (f) => {
        if (!this._ready) return;
        this._seenPaths.delete(f.path);
        const t = this._autoPushTimers.get(f.path);
        if (t) {
          window.clearTimeout(t);
          this._autoPushTimers.delete(f.path);
        }
        if (this.isSuppressed(f.path)) {
          return;
        }
        if (f instanceof TFile && f.extension === "md") {
          this.enqueue(`delete-file ${f.path}`, () => this.onVaultDeleteFile(f.path));
        } else if (f instanceof TFolder) {
          this.enqueue(`delete-folder ${f.path}`, () => this.onVaultDeleteFolder(f.path));
        }
      }),
    );

    this.app.workspace.onLayoutReady(async () => {
      this.primeSeenPaths();
      this._ready = true;
      if (this.settings.authToken) {
        this.ensureSocket();
        // Load the mapping so the title overlay has data to work with —
        // ensureSync is otherwise lazy and the overlay would render blank
        // until the user happened to run a docmost command.
        try { await this.ensureSync(); } catch {}
        // Catch up on whatever changed remotely while Obsidian was closed.
        this.enqueue("startup poll", () => this.pollRemote());
      }
      if (this.settings.realtime) this.startRealtime();
      this.refreshTitleOverlays();
      this.startPolling();
    });
  }

  // ------- remote-change polling -------------------------------------
  //
  // Socket.io covers tree events and REST edits, but content typed into the
  // Docmost editor flows over the Yjs channel and produces no socket event
  // for non-open documents. Polling /pages/recent per enabled space is the
  // safety net that makes "every remote change shows up" true.

  private _pollTimer: number | null = null;

  startPolling(): void {
    if (this._pollTimer) {
      window.clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    const seconds = this.settings.pollSeconds;
    if (!seconds || seconds <= 0) return;
    this._pollTimer = window.setInterval(() => {
      if (!this.settings.authToken) return;
      this.enqueue("poll remote", () => this.pollRemote());
    }, Math.max(5, seconds) * 1000);
    this.registerInterval(this._pollTimer);
  }

  private async pollRemote(): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    const { updated, created } = await this._sync!.pollSpaces(this.settings.spaces);
    if (updated || created) this.refreshTitleOverlays();
  }

  private primeSeenPaths(): void {
    this._seenPaths.clear();
    const walk = (af: TAbstractFile) => {
      this._seenPaths.add(af.path);
      if (af instanceof TFolder) for (const c of af.children) walk(c);
    };
    walk(this.app.vault.getRoot());
  }

  private static dirOf(p: string): string {
    const i = p.lastIndexOf("/");
    return i < 0 ? "" : p.slice(0, i);
  }

  private async onVaultRename(file: TFile, oldPath: string): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();

    this._sync!.renameMapping(oldPath, file.path);
    if (this._activeFile && this._activeFile.path === oldPath) this._activeFile = file;

    const m = this._sync!.getMapping(file.path);
    const newSpace = this._sync!.spaceForFile(file.path, this.settings.spaces);
    const oldDir = DocmostPlugin.dirOf(oldPath);
    const oldParentStillExists =
      oldDir === "" || this.app.vault.getAbstractFileByPath(oldDir) instanceof TFolder;
    const isRipple = !!oldDir && !oldParentStillExists;
    const oldBase = oldPath.split("/").pop() ?? oldPath;
    const newBase = file.path.split("/").pop() ?? file.path;

    if (isRipple) {
      if (m && newSpace && oldBase !== newBase && !this.settings.idAsFilename) {
        try {
          const updated = await this.api().updatePageTitle(m.pageId, file.basename);
          this.ensureSocket()?.emitUpdateOne(m.spaceId, m.pageId, {
            title: file.basename,
            slugId: (updated as any)?.slugId,
            parentPageId: updated?.parentPageId ?? null,
            icon: updated?.icon ?? null,
          });
        } catch (e: any) {
        }
      }
      await this._sync!.save();
      return;
    }

    if (!m) {
      if (newSpace) {
        try {
          await this._sync!.pushFile(file, newSpace.spaceId, newSpace.folder);
          new Notice(`Docmost: created remote page for "${file.basename}"`);
        } catch (e: any) {
          new Notice(`Docmost: push failed — ${e.message ?? e}`);
        }
      } else {
      }
      await this._sync!.save();
      return;
    }

    if (!newSpace) {
      this._sync!.removeMapping(file.path);
      await this._sync!.save();
      try {
        await this.api().deletePage(m.pageId);
        this.ensureSocket()?.emitDeleteTreeNode(m.spaceId, {
          id: m.pageId,
          spaceId: m.spaceId,
          name: file.basename,
        });
        new Notice(`Docmost: trashed remote page "${file.basename}" (moved out of sync)`);
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        if (!/-> 404\b/.test(msg)) {
        }
      }
      return;
    }

    const newDir = DocmostPlugin.dirOf(file.path);
    // In idAsFilename mode the basename is the page UUID — a disk rename
    // must never be pushed as a title change.
    const renamed = oldBase !== newBase && !this.settings.idAsFilename;
    const moved = oldDir !== newDir;

    try {
      if (moved) {
        const newParentId = await this._sync!.ensureAncestorPages(
          file.path,
          newSpace.folder,
          newSpace.spaceId,
        );
        if (newSpace.spaceId !== m.spaceId) {
          await this.api().movePageToSpace(m.pageId, newSpace.spaceId);
          m.spaceId = newSpace.spaceId;
        }
        const position = await this._sync!.computeEndPosition(newSpace.spaceId, newParentId);
        await this.api().movePage(m.pageId, position, newParentId);
        this.ensureSocket()?.emitMoveTreeNode(
          newSpace.spaceId,
          m.pageId,
          newParentId ?? "",
          null,
          0,
          position,
          { title: file.basename, parentPageId: newParentId },
        );
      }
      if (renamed) {
        const updated = await this.api().updatePageTitle(m.pageId, file.basename);
        const sock = this.ensureSocket();
        const sent = sock?.emitUpdateOne(m.spaceId, m.pageId, {
          title: file.basename,
          slugId: (updated as any)?.slugId,
          parentPageId: updated?.parentPageId ?? null,
          icon: updated?.icon ?? null,
        }) ?? false;
        if (sent) {
          new Notice(`Docmost: renamed → "${file.basename}" (live over /socket.io)`);
        } else if (sock) {
          new Notice(`Docmost: renamed → "${file.basename}" (queued — /socket.io not connected yet)`);
        } else {
          new Notice(`Docmost: renamed → "${file.basename}" (no /socket.io connection)`);
        }
      }
      await this._sync!.save();
      if (moved || renamed) {
        new Notice(`Docmost: ${moved && renamed ? "moved & renamed" : moved ? "moved" : "renamed"} → "${file.basename}"`);
      }
    } catch (e: any) {
      new Notice(`Docmost: rename/move failed — ${e.message ?? e}`);
    }
  }

  private async onVaultCreateFile(file: TFile): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    if (this._sync!.getMapping(file.path)) {
      return;
    }
    const s = this._sync!.spaceForFile(file.path, this.settings.spaces);
    if (!s) {
      return;
    }
    try {
      await this._sync!.pushFile(file, s.spaceId, s.folder);
      new Notice(`Docmost: created remote page for "${file.basename}"`);
    } catch (e: any) {
      new Notice(`Docmost: create failed — ${e.message ?? e}`);
    }
  }

  private async onVaultDeleteFile(path: string): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    const m = this._sync!.getMapping(path);
    if (!m) {
      return;
    }
    this._sync!.removeMapping(path);
    await this._sync!.save();
    const name = path.split("/").pop()?.replace(/\.md$/, "") ?? "";
    try {
      await this.api().deletePage(m.pageId);
      this.ensureSocket()?.emitDeleteTreeNode(m.spaceId, {
        id: m.pageId,
        spaceId: m.spaceId,
        name,
      });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/-> 404\b/.test(msg) || /not found/i.test(msg)) {
      } else {
        new Notice(`Docmost: delete failed — ${msg}`);
      }
    }
  }

  private async onVaultDeleteFolder(path: string): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    const top = this._sync!.getMapping(path);
    const removed = this._sync!.removeSubtreeMappings(path);
    if (removed.length === 0) {
      return;
    }
    await this._sync!.save();
    if (!top) {
      return;
    }
    try {
      await this.api().deletePage(top.pageId);
      this.ensureSocket()?.emitDeleteTreeNode(top.spaceId, {
        id: top.pageId,
        spaceId: top.spaceId,
        name: path.split("/").pop() ?? "",
      });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/-> 404\b/.test(msg) || /not found/i.test(msg)) {
      } else {
        new Notice(`Docmost: folder delete failed — ${msg}`);
      }
    }
  }

  private async onVaultCreateFolder(folder: TFolder): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    if (this._sync!.getMapping(folder.path)) {
      return;
    }
    const s = this._sync!.spaceForFile(folder.path, this.settings.spaces);
    if (!s) {
      return;
    }
    try {
      const parentPageId = await this._sync!.ensureAncestorPages(folder.path, s.folder, s.spaceId);
      const id = await this._sync!.ensureFolderPage(folder.path, folder.name, s.spaceId, parentPageId);
      await this._sync!.save();
    } catch (e: any) {
      new Notice(`Docmost: folder create failed — ${e.message ?? e}`);
    }
  }

  private async onVaultRenameFolder(folder: TFolder, oldPath: string): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();

    const result = this._sync!.renameFolder(oldPath, folder.path);
    await this._sync!.save();

    const m = this._sync!.getMapping(folder.path);
    const newSpace = this._sync!.spaceForFile(folder.path, this.settings.spaces);

    if (!m) {
      if (newSpace) {
        try {
          const parentPageId = await this._sync!.ensureAncestorPages(folder.path, newSpace.folder, newSpace.spaceId);
          await this._sync!.ensureFolderPage(folder.path, folder.name, newSpace.spaceId, parentPageId);
          await this._sync!.save();
        } catch (e: any) {
        }
      } else {
      }
      return;
    }

    if (!newSpace) {
      const removed = this._sync!.removeSubtreeMappings(folder.path);
      await this._sync!.save();
      try {
        await this.api().deletePage(m.pageId);
        this.ensureSocket()?.emitDeleteTreeNode(m.spaceId, {
          id: m.pageId,
          spaceId: m.spaceId,
          name: folder.name,
        });
        new Notice(`Docmost: trashed folder "${folder.name}" (moved out; ${removed.length - 1} descendant mapping(s) cleared)`);
      } catch {}
      return;
    }

    const oldDir = DocmostPlugin.dirOf(oldPath);
    const newDir = DocmostPlugin.dirOf(folder.path);
    const renamed =
      oldPath.split("/").pop() !== folder.path.split("/").pop() && !this.settings.idAsFilename;
    const moved = oldDir !== newDir;
    const oldParentStillExists =
      oldDir === "" || this.app.vault.getAbstractFileByPath(oldDir) instanceof TFolder;
    const isRipple = !!oldDir && !oldParentStillExists;

    if (isRipple) {
      try {
        if (renamed) {
          const updated = await this.api().updatePageTitle(m.pageId, folder.name);
          this.ensureSocket()?.emitUpdateOne(m.spaceId, m.pageId, {
            title: folder.name,
            slugId: (updated as any)?.slugId,
            parentPageId: updated?.parentPageId ?? null,
            icon: updated?.icon ?? null,
          });
        }
      } catch (e: any) {
      }
      return;
    }

    try {
      if (moved && newSpace) {
        const newParentId = await this._sync!.ensureAncestorPages(folder.path, newSpace.folder, newSpace.spaceId);
        if (newSpace.spaceId !== m.spaceId) {
          await this.api().movePageToSpace(m.pageId, newSpace.spaceId);
          m.spaceId = newSpace.spaceId;
        }
        const position = await this._sync!.computeEndPosition(newSpace.spaceId, newParentId);
        await this.api().movePage(m.pageId, position, newParentId);
        this.ensureSocket()?.emitMoveTreeNode(
          newSpace.spaceId,
          m.pageId,
          newParentId ?? "",
          null,
          0,
          position,
          { title: folder.name, parentPageId: newParentId },
        );
      }
      if (renamed) {
        const updated = await this.api().updatePageTitle(m.pageId, folder.name);
        this.ensureSocket()?.emitUpdateOne(m.spaceId, m.pageId, {
          title: folder.name,
          slugId: (updated as any)?.slugId,
          parentPageId: updated?.parentPageId ?? null,
          icon: updated?.icon ?? null,
        });
      }
      await this._sync!.save();
      new Notice(`Docmost: folder ${moved && renamed ? "moved & renamed" : moved ? "moved" : "renamed"} → "${folder.name}"`);
    } catch (e: any) {
      new Notice(`Docmost: folder rename/move failed — ${e.message ?? e}`);
    }
  }

  async onunload(): Promise<void> {
    await this.stopRealtime();
    this.teardownSocket();
    this._displayAsAStyle?.remove();
    this._displayAsAStyle = null;
    this.teardownTitleOverlay();
  }

  // ------- Title overlay (idAsFilename) -----------------------------
  //
  // When idAsFilename is on, the on-disk file is named {pageId}.md and we
  // overlay the server-side title everywhere the user sees a name. The
  // inline-title contenteditable is the only surface that's user-editable;
  // we capture-phase blur it so Obsidian never sees a textContent change
  // and never triggers a disk rename. The new title is sent to the server,
  // and our refresh() updates the overlay text.

  private _titleStyle: HTMLStyleElement | null = null;
  private _titleObserver: MutationObserver | null = null;
  private _titleWiredElements = new WeakSet<HTMLElement>();

  applyTitleOverlay(): void {
    this.teardownTitleOverlay();
    if (!this.settings.idAsFilename) return;

    const style = document.createElement("style");
    style.textContent = `
      .nav-file-title-content[data-docmost-title],
      .workspace-tab-header-inner-title[data-docmost-title],
      .inline-title[data-docmost-title]:not(.docmost-editing),
      .view-header-title[data-docmost-title] {
        color: transparent !important;
        position: relative;
      }
      .nav-file-title-content[data-docmost-title]::before,
      .workspace-tab-header-inner-title[data-docmost-title]::before,
      .inline-title[data-docmost-title]:not(.docmost-editing)::before,
      .view-header-title[data-docmost-title]::before {
        content: attr(data-docmost-title);
        position: absolute;
        left: 0;
        top: 0;
        color: var(--text-normal);
        white-space: pre;
      }
      /* Empty title → "Untitled" placeholder, half-transparent. */
      .nav-file-title-content[data-docmost-empty]::before,
      .workspace-tab-header-inner-title[data-docmost-empty]::before,
      .inline-title[data-docmost-empty]:not(.docmost-editing)::before,
      .view-header-title[data-docmost-empty]::before {
        content: "Untitled";
        opacity: 0.5;
      }
      /* While editing the inline title, the user types straight into an
         empty contenteditable. Show "Untitled" as a CSS placeholder until
         they type anything. */
      .inline-title.docmost-editing:empty::before {
        content: "Untitled";
        opacity: 0.5;
        color: var(--text-normal);
        pointer-events: none;
      }
    `;
    document.head.appendChild(style);
    this._titleStyle = style;

    const refresh = () => this.refreshTitleOverlays();

    // React to anything that changes which file an element represents.
    this.registerEvent(this.app.workspace.on("file-open", refresh));
    this.registerEvent(this.app.workspace.on("active-leaf-change", refresh));
    this.registerEvent(this.app.workspace.on("layout-change", refresh));
    this.registerEvent(this.app.vault.on("rename", refresh));
    this.registerEvent(this.app.vault.on("create", refresh));

    // The file explorer creates new .nav-file-title rows as the user
    // scrolls or expands folders — a MutationObserver catches those.
    const obs = new MutationObserver(refresh);
    obs.observe(document.body, { childList: true, subtree: true });
    this._titleObserver = obs;

    refresh();
  }

  teardownTitleOverlay(): void {
    this._titleStyle?.remove();
    this._titleStyle = null;
    this._titleObserver?.disconnect();
    this._titleObserver = null;
    document.querySelectorAll("[data-docmost-title], [data-docmost-empty]").forEach((el) => {
      el.removeAttribute("data-docmost-title");
      el.removeAttribute("data-docmost-empty");
      (el as HTMLElement).classList.remove("docmost-editing");
    });
  }

  // Stamp data-docmost-title / data-docmost-empty on every title surface.
  // We only overlay files whose on-disk basename is literally the pageId —
  // anything else (unmapped files, legacy title-named files that haven't
  // been re-pulled yet) renders normally. Existing stamps are cleared in
  // both fail-paths so toggling state mid-session doesn't leave ghosts.
  private refreshTitleOverlays(): void {
    if (!this._sync) return;
    const stamp = (el: HTMLElement, filePath: string | undefined) => {
      const clear = () => {
        if (el.hasAttribute("data-docmost-title")) el.removeAttribute("data-docmost-title");
        if (el.hasAttribute("data-docmost-empty")) el.removeAttribute("data-docmost-empty");
      };
      if (!filePath) return clear();
      const m = this._sync!.getMapping(filePath);
      if (!m) return clear();
      const basename = filePath.split("/").pop()?.replace(/\.md$/, "") ?? "";
      if (basename !== m.pageId) return clear();
      const title = (m.title ?? "").trim();
      const cur = el.getAttribute("data-docmost-title");
      if (cur !== title) el.setAttribute("data-docmost-title", title);
      if (title) el.removeAttribute("data-docmost-empty");
      else el.setAttribute("data-docmost-empty", "1");
      this.wireInlineTitleEdit(el);
    };

    document.querySelectorAll<HTMLElement>(".nav-file-title").forEach((nav) => {
      const path = nav.getAttribute("data-path") ?? undefined;
      const inner = nav.querySelector<HTMLElement>(".nav-file-title-content");
      if (inner) stamp(inner, path);
    });

    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view as any;
      const file = view?.file as TFile | undefined;
      if (!file) return;
      const tab = (leaf as any).tabHeaderEl?.querySelector(
        ".workspace-tab-header-inner-title",
      ) as HTMLElement | null;
      if (tab) stamp(tab, file.path);
      // .inline-title lives in view.containerEl in current Obsidian, but
      // older builds had it under view.contentEl. Try both.
      const root = (view?.containerEl ?? view?.contentEl) as HTMLElement | undefined;
      const inline = root?.querySelector(".inline-title") as HTMLElement | null;
      if (inline) stamp(inline, file.path);
      const header = root?.querySelector(".view-header-title") as HTMLElement | null;
      if (header) stamp(header, file.path);
    });
  }

  // Capture blur/Enter on the inline title BEFORE Obsidian's own listener
  // reads textContent. We restore the original basename so Obsidian sees
  // no change (= no disk rename), then push the new title to the server.
  private wireInlineTitleEdit(el: HTMLElement): void {
    if (!el.classList.contains("inline-title")) return;
    if (this._titleWiredElements.has(el)) return;
    this._titleWiredElements.add(el);

    // Walk all leaves and pick the one whose container actually owns this
    // element. Don't use a fake property like `__obsidian_view`.
    const findFile = (): TFile | null => {
      let found: TFile | null = null;
      this.app.workspace.iterateAllLeaves((leaf) => {
        if (found) return;
        const view = leaf.view as any;
        const file = view?.file as TFile | undefined;
        const root = (view?.containerEl ?? view?.contentEl ?? (leaf as any).containerEl) as HTMLElement | undefined;
        if (file instanceof TFile && root && root.contains(el)) found = file;
      });
      return found;
    };

    // Capture the editing context at focus time and reuse it on blur —
    // re-finding the file on blur is fragile (view may have shifted).
    let editFile: TFile | null = null;
    let originalText = "";

    el.addEventListener("focus", () => {
      const file = findFile();
      if (!file) return;
      const m = this._sync?.getMapping(file.path);
      if (!m) return;
      if (file.basename !== m.pageId) return;
      editFile = file;
      originalText = file.basename;
      el.classList.add("docmost-editing");
      el.textContent = m.title ?? "";
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel?.removeAllRanges();
      sel?.addRange(range);
    }, true);

    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        el.blur();
      }
    }, true);

    el.addEventListener("blur", async () => {
      if (!el.classList.contains("docmost-editing")) return;
      const newTitle = (el.textContent ?? "").trim();
      const file = editFile;
      editFile = null;
      // Restore the underlying text so Obsidian's blur handler sees no
      // change vs. the file's basename → no rename, no disk flicker.
      el.textContent = originalText;
      el.classList.remove("docmost-editing");
      if (!file) return;
      const m = this._sync?.getMapping(file.path);
      if (!m) return;
      if ((m.title ?? "") === newTitle) {
        this.refreshTitleOverlays();
        return;
      }
      m.title = newTitle;
      await this._sync!.save();
      this.refreshTitleOverlays();
      try {
        const updated = await this.api().updatePageTitle(m.pageId, newTitle);
        this.ensureSocket()?.emitUpdateOne(m.spaceId, m.pageId, {
          title: newTitle,
          slugId: (updated as any)?.slugId,
          parentPageId: updated?.parentPageId ?? null,
          icon: updated?.icon ?? null,
        });
      } catch (err: any) {
        new Notice(`Docmost: title update failed — ${err?.message ?? err}`);
      }
    }, true);
  }

  // Overlay "A" on every surface Obsidian shows a name on, without
  // touching the on-disk filename. Pseudo-content layered over the
  // (transparent) original keeps element width / click targets intact.
  private _displayAsAStyle: HTMLStyleElement | null = null;
  applyDisplayAsA(): void {
    this._displayAsAStyle?.remove();
    this._displayAsAStyle = null;
    if (!this.settings.displayAsA) return;
    const style = document.createElement("style");
    style.textContent = `
      .nav-file-title-content,
      .nav-folder-title-content,
      .workspace-tab-header-inner-title,
      .inline-title,
      .view-header-title {
        position: relative;
        color: transparent !important;
      }
      .nav-file-title-content::before,
      .nav-folder-title-content::before,
      .workspace-tab-header-inner-title::before,
      .inline-title::before,
      .view-header-title::before {
        content: "A";
        position: absolute;
        left: 0;
        top: 0;
        color: var(--text-normal);
        opacity: 0.5;
      }
    `;
    document.head.appendChild(style);
    this._displayAsAStyle = style;
  }

  api(): DocmostApi {
    if (!this._api) {
      if (!this.settings.serverUrl) throw new Error("Set the server URL in settings");
      this._api = new DocmostApi(this.settings.serverUrl, this.settings.authToken);
    }
    this._api.serverUrl = this.settings.serverUrl.replace(/\/+$/, "");
    this._api.token = this.settings.authToken;
    return this._api;
  }

  async login(): Promise<void> {
    const api = new DocmostApi(this.settings.serverUrl);
    if (!this.settings.email || !this.settings.password)
      throw new Error("Set email and password in settings");
    await api.login(this.settings.email, this.settings.password);
    this.settings.authToken = api.token;
    this._api = api;
    await this.saveSettings();
    this.teardownSocket();
    this.ensureSocket();
  }

  private ensureSocket(): DocmostSocket | null {
    if (!this.settings.authToken || !this.settings.serverUrl) return null;
    if (!this._socket) {
      this._socket = new DocmostSocket(this.settings.serverUrl, this.settings.authToken);
      this._socket.setOnIncoming((ev) => {
        this.enqueue(`socket-incoming ${ev.operation}`, () => this.onRemoteSocketEvent(ev));
      });
      this._socket.setOnUnauthorized(() => {
        this._socket = null;
        this._sync?.setSocket(null);
        new Notice(
          "Docmost: socket.io auth rejected. Run 'Docmost: Login' to refresh the token, then 'Docmost: Reconnect socket.io'.",
          10_000,
        );
      });
      this._socket.connect();
      if (this._sync) this._sync.setSocket(this._socket);
    }
    return this._socket;
  }

  // Thin dispatcher — all remote→local application lives in SyncEngine so
  // it can be exercised by the node test harness. Content is re-fetched on
  // updateOne/invalidate because the server emits those for REST edits.
  private async onRemoteSocketEvent(ev: import("./src/socket").IncomingWsEvent): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    try {
      if (ev.operation === "updateOne" && Array.isArray(ev.entity) && ev.entity.includes("pages") && ev.id) {
        if (typeof ev.payload?.title === "string") {
          await this._sync!.applyRemoteRename(ev.id, ev.payload.title);
        }
        if (!this.isActiveCollabPage(ev.id)) {
          try { await this._sync!.applyRemoteContent(ev.id); } catch {}
        }
      } else if (ev.operation === "addTreeNode" && ev.payload?.data?.id && ev.spaceId) {
        const created = await this._sync!.applyRemoteAdd(ev.spaceId, ev.payload);
        if (created) {
          const name = String(ev.payload.data.title ?? ev.payload.data.name ?? "Untitled");
          new Notice(`Docmost: created local "${name}"`);
        }
      } else if (ev.operation === "deleteTreeNode" && ev.payload?.node?.id) {
        await this._sync!.applyRemoteDelete(ev.payload.node.id);
      } else if (ev.operation === "deleteOne" && Array.isArray(ev.entity) && ev.entity.includes("pages") && ev.id) {
        await this._sync!.applyRemoteDelete(ev.id);
      } else if (ev.operation === "moveTreeNode" && ev.payload?.id) {
        await this._sync!.applyRemoteMove(ev.payload.id, ev.payload.parentId || null);
      } else if (ev.operation === "invalidate" && Array.isArray(ev.entity) && ev.entity.includes("pages") && ev.id) {
        if (!this.isActiveCollabPage(ev.id)) {
          try { await this._sync!.applyRemoteContent(ev.id); } catch {}
        }
      }
    } finally {
      this.refreshTitleOverlays();
    }
  }

  // The active file's content is owned by the live Yjs session while one is
  // open — REST-pulled content would fight the CRDT stream.
  private isActiveCollabPage(pageId: string): boolean {
    if (!this._activeSession || !this._activeFile) return false;
    return this._sync?.getMapping(this._activeFile.path)?.pageId === pageId;
  }

  private teardownSocket(): void {
    this._socket?.disconnect();
    this._socket = null;
    this._sync?.setSocket(null);
  }

  async pullSpace(spaceId: string, folder: string): Promise<number> {
    await this.ensureSync();
    return this._sync!.pullSpace(spaceId, folder);
  }

  private async ensureSync(): Promise<void> {
    if (!this.settings.authToken) throw new Error("Sign in to Docmost first");
    if (!this._sync) {
      this._sync = new SyncEngine(this.app, this.api(), this.settings, this.ensureSocket());
      this._sync.setSuppressEcho((path) => {
        this._suppressRemoteEcho.add(path);
        this._seenPaths.add(path);
        setTimeout(() => this._suppressRemoteEcho.delete(path), 1500);
      });
      this._sync.setContentGuard((pageId) => this.isActiveCollabPage(pageId));
      await this._sync.load();
      this.refreshTitleOverlays();
    } else {
      this._sync.setSocket(this.ensureSocket());
    }
  }

  async startRealtime(): Promise<void> {
    if (!this.settings.authToken) {
      new Notice("Docmost: sign in before enabling realtime");
      this.settings.realtime = false;
      await this.saveSettings();
      return;
    }
    if (this._collab) return;
    const collabUrl = deriveCollabUrl(this.settings.serverUrl);
    this._collab = new CollabClient(collabUrl, async () => {
      return this.api().collabToken();
    });
    const file = this.app.workspace.getActiveFile();
    if (file) await this.attachActive(file);
  }

  async stopRealtime(): Promise<void> {
    this._activeSession = null;
    this._activeFile = null;
    if (this._collab) {
      await this._collab.closeAll();
      this._collab = null;
    }
  }

  private async attachActive(file: TFile | null): Promise<void> {
    if (!file || file.extension !== "md" || !this._collab) {
      this._activeSession = null;
      this._activeFile = null;
      return;
    }
    await this._opChain.catch(() => {});
    try {
      await this.ensureSync();
    } catch (e: any) {
      this._activeSession = null;
      this._activeFile = null;
      return;
    }
    let m = this._sync!.getMapping(file.path);
    if (!m) {
      const s = this._sync!.spaceForFile(file.path, this.settings.spaces);
      if (!s) {
        new Notice("Docmost: this note is not inside any synced space folder.");
        this._activeSession = null;
        this._activeFile = null;
        return;
      }
      new Notice(`Docmost: creating remote page for "${file.basename}" in "${s.spaceName}"…`);
      try {
        await this._sync!.pushFile(file, s.spaceId, s.folder);
        m = this._sync!.getMapping(file.path);
      } catch (e: any) {
        new Notice(`Docmost: failed to create remote page — ${e.message ?? e}`);
        this._activeSession = null;
        this._activeFile = null;
        return;
      }
      if (!m) {
        this._activeSession = null;
        this._activeFile = null;
        return;
      }
      new Notice(`Docmost: created remote page for "${file.basename}"`);
    }
    const initialLocal = await this.app.vault.read(file);
    const filePath = file.path;
    const session = await this._collab.open(m.pageId, {
      onStatus: (s) => {
      },
      onRemoteMarkdown: (md) => {
        this.applyRemoteToFile(filePath, md);
      },
    });
    this._activeSession = session;
    this._activeFile = file;
    session.seedIfEmpty(initialLocal);
  }

  private async pushLocalToCollab(file: TFile): Promise<void> {
    if (!this._activeSession) return;
    let content: string;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view && view.file && view.file.path === file.path) {
      content = view.editor.getValue();
    } else {
      content = await this.app.vault.cachedRead(file);
    }
    this._activeSession.setMarkdown(content);
  }

  private applyRemoteToFile(filePath: string, md: string): void {
    const target = this.app.vault.getAbstractFileByPath(filePath);
    if (!(target instanceof TFile)) return;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view && view.file && view.file.path === filePath) {
      const editor = view.editor;
      const current = editor.getValue();
      if (current === md) return;
      let i = 0;
      const min = Math.min(current.length, md.length);
      while (i < min && current.charCodeAt(i) === md.charCodeAt(i)) i++;
      let j = 0;
      while (
        j < current.length - i &&
        j < md.length - i &&
        current.charCodeAt(current.length - 1 - j) ===
          md.charCodeAt(md.length - 1 - j)
      )
        j++;
      const from = editor.offsetToPos(i);
      const to = editor.offsetToPos(current.length - j);
      this._suppressEditorSync = true;
      try {
        editor.replaceRange(md.substring(i, md.length - j), from, to);
      } finally {
        this._suppressEditorSync = false;
      }
      return;
    }

    this._suppressEditorSync = true;
    this.app.vault.modify(target, md).finally(() => {
      this._suppressEditorSync = false;
    });
  }

  private async guard(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e: any) {
      new Notice(`Docmost: ${e.message ?? e}`);
    }
  }

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) ?? {};
    const merged = Object.assign({}, DEFAULT_SETTINGS, raw);
    if (!Array.isArray(merged.spaces)) merged.spaces = [];
    if (raw.defaultSpaceId && !merged.spaces.find((s: any) => s.spaceId === raw.defaultSpaceId)) {
      merged.spaces.push({
        spaceId: raw.defaultSpaceId,
        spaceName: raw.defaultSpaceName || raw.defaultSpaceId,
        folder: raw.syncFolder || "Docmost",
        enabled: true,
      });
    }
    this.settings = merged;
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    if (this._api) {
      this._api.token = this.settings.authToken;
      this._api.serverUrl = this.settings.serverUrl.replace(/\/+$/, "");
    }
  }
}

// re-export for type checking
export { hash };
