import { Editor, MarkdownView, Notice, Plugin, TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import { io, Socket } from "socket.io-client";
import { DocmostApi } from "./src/api";
import { CollabClient, CollabSession, RemotePeer, deriveCollabUrl } from "./src/collab";
import { AttachmentManager } from "./src/attachments";
import { markdownToPmDoc, offsetMapper, pmDocToMarkdown, rebaseEditorText } from "./src/markdown";
import { TitleLinkSuggest, LinkTarget } from "./src/link-suggest";
import { caretNotifier, remoteCursorField, setRemoteCursors } from "./src/cursors";
import { DocmostSocket } from "./src/socket";
import { SyncEngine, hash } from "./src/sync";
import { splitFrontmatter, withAlias } from "./src/frontmatter";
import { mergeViaCollab, reconcile } from "./src/merge";
import { VaultOps } from "./src/vault-ops";
import { DocmostSettingsTab } from "./src/settings";
import { DEFAULT_SETTINGS, DocmostSettings } from "./src/types";
import { dbg, dbgStack } from "./src/debug";
const PAGE_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export default class DocmostPlugin extends Plugin {
  settings!: DocmostSettings;
  private _api: DocmostApi | null = null;
  private _sync: SyncEngine | null = null;
  private _collab: CollabClient | null = null;
  // Hocuspocus client used only to merge offline edits when realtime is off.
  private _mergeCollab: CollabClient | null = null;
  private _baseSaveTimer: number | null = null;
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

  // Pending auto-pushes; `true` = mapped-only (an echo check, see modify).
  private _autoPushMappedOnly = new Map<string, boolean>();

  private scheduleAutoPush(file: TFile, delay = 600, mappedOnly = false): void {
    const path = file.path;
    const prev = this._autoPushTimers.get(path);
    if (prev) window.clearTimeout(prev);
    // a genuine edit already pending wins over an echo check
    const only = mappedOnly && (prev ? this._autoPushMappedOnly.get(path) !== false : true);
    this._autoPushMappedOnly.set(path, only);
    const id = window.setTimeout(() => {
      this._autoPushTimers.delete(path);
      this._autoPushMappedOnly.delete(path);
      this.enqueue(`auto-push ${path}`, () => this.autoPushFile(path, only));
    }, delay);
    this._autoPushTimers.set(path, id);
  }

  private async autoPushFile(path: string, mappedOnly = false): Promise<void> {
    if (!this.settings.authToken) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension !== "md") return;
    await this.ensureSync();
    const m = this._sync!.getMapping(file.path);
    if (!m && mappedOnly) return;
    const s = this._sync!.spaceForFile(file.path, this.settings.spaces);
    if (!s) return;
    if (this._activeSession && this._activeFile?.path === file.path) return;
    if (!m) {
      await this._sync!.pushFile(file, s.spaceId, s.folder);
      return;
    }
    const content = splitFrontmatter(await this.app.vault.cachedRead(file)).body;
    if (m.lastSyncedHash === hash(content)) {
      await this._sync!.pushTitleIfChanged(file, m);
      return;
    }
    // pushFile merges through the live document when a merger is set
    // (uploading referenced local files first) and pushes the title.
    await this._sync!.pushFile(file, s.spaceId, s.folder);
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
    const { fm, body } = splitFrontmatter(before);
    const afterBody = body + "a";
    this._suppressRemoteEcho.add(file.path);
    await this.app.vault.modify(file, fm + afterBody);
    setTimeout(() => this._suppressRemoteEcho.delete(file.path), 1500);
    const updated = await this.api().updatePageMarkdown(m.pageId, afterBody, this._sync!.pushTitleFor(file));
    m.lastSyncedHash = hash(afterBody);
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

  // for end-to-end tests: the converter the plugin itself uses
  readonly testApi = { pmDocToMarkdown, markdownToPmDoc };

  async onload(): Promise<void> {
    await this.loadSettings();
    this.applyDisplayAsA();
    this.applyTitleOverlay();
    // titles as early as possible: the explorer and tabs are drawn before
    // the layout is ready, and must never show the {pageId} file names
    if (this.settings.authToken && this.settings.idAsFilename) {
      this.ensureSync()
        .then(() => this.refreshTitleOverlays())
        .catch(() => {});
    }
    this.installTitleLinkResolver();
    this.installTitleLinkSuggest();
    this.addSettingTab(new DocmostSettingsTab(this.app, this));
    this.registerEditorExtension([
      remoteCursorField,
      caretNotifier((anchor, head) => this.onLocalCaret(anchor, head)),
    ]);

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
          this.onTitlesChanged();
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
        // Obsidian fires file-open BEFORE the editor gets the new note's
        // text: what it shows now is the previous note
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        this._staleEditorText = view ? view.editor.getValue() : null;
        if (this.settings.realtime) this.attachActive(file);
      }),
    );

    // an embed typed into (or removed from) the open note
    this.registerEvent(
      this.app.metadataCache.on("changed", (f) => {
        const active = this.app.workspace.getActiveFile();
        if (active && f.path === active.path && this.settings.realtime) this.refreshEmbeds(active);
      }),
    );

    this.registerEvent(
      this.app.workspace.on("editor-change", (editor, info) => {
        if (!this._activeSession || !this._activeFile) return;
        if (this._suppressEditorSync) return;
        const file = (info as any)?.file as TFile | undefined;
        if (!file || file.path !== this._activeFile.path) return;
        // a link still being typed (`[[Pla` + Obsidian's auto-closed `]]`)
        // waits here: the Docmost user sees the finished link, not brackets
        // (only that fragment waits: the rest of the note stays live)
        if (this.holdOpenLink(file.path, editor)) {
          this.sendLive(file.path, this.withoutOpenLink(editor));
          return;
        }
        this.sendLive(file.path, editor.getValue());
      }),
    );

    this.registerEvent(
      this.app.vault.on("modify", (f) => {
        if (f instanceof TFile && f.extension !== "md") {
          if (!this._ready || this.isSuppressed(f.path)) return;
          this.enqueue(`modify-attachment ${f.path}`, () => this.onVaultOther("modify", f));
          return;
        }
        if (!(f instanceof TFile) || f.extension !== "md") return;
        if (this._suppressEditorSync) return;
        if (this.isSuppressed(f.path)) {
          // Probably the echo of our own write — but the user may also have
          // typed within the suppression window. autoPushFile compares the
          // body with the last synced content, so an echo is a no-op and a
          // real edit is not lost. Never create pages from here.
          if (!(f === this._activeFile && this._activeSession)) this.scheduleAutoPush(f, 600, true);
          return;
        }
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
        } else if (f instanceof TFile) {
          this.enqueue(`rename-attachment ${oldPath} → ${f.path}`, () => this.onVaultOther("rename", f, oldPath));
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
          // "New note" opens the file with its inline title focused: wait
          // until the user has named it, or the page would be created as
          // "Untitled" and renamed to {pageId}.md under their cursor.
          void this.waitTitleSettled(f, 400).then(() => {
            if (this.app.vault.getAbstractFileByPath(f.path) !== f) return;
            this.enqueue(`create-file ${f.path}`, () => this.onVaultCreateFile(f));
          });
        } else if (f instanceof TFile) {
          this.enqueue(`create-attachment ${f.path}`, () => this.onVaultOther("create", f));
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
        } else if (f instanceof TFile) {
          this.enqueue(`delete-attachment ${f.path}`, () => this.onVaultOther("delete", f));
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
        // Full resync: re-pull every enabled space so the vault exactly
        // mirrors the server from the moment Obsidian opens (pullSpace
        // rewrites every page and sweeps anything the server no longer has).
        this.enqueue("startup resync", () => this.startupResync());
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
    if (updated || created) this.onTitlesChanged();
  }

  private async startupResync(): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    const enabled = this.settings.spaces.filter((s) => s.enabled);
    let total = 0;
    for (const s of enabled) {
      try {
        total += await this._sync!.pullSpace(s.spaceId, s.folder);
      } catch (e: any) {
        new Notice(`Docmost: startup sync of "${s.spaceName}" failed — ${e?.message ?? e}`);
      }
    }
    if (enabled.length) {
      new Notice(`Docmost: synced ${total} page(s) from ${enabled.length} space(s)`);
    }
    this.onTitlesChanged();
  }

  private primeSeenPaths(): void {
    this._seenPaths.clear();
    const walk = (af: TAbstractFile) => {
      this._seenPaths.add(af.path);
      if (af instanceof TFolder) for (const c of af.children) walk(c);
    };
    walk(this.app.vault.getRoot());
  }

  // Is the user typing this file's name right now (inline title of the
  // open note, or the explorer's rename field)?
  private isTitleEditing(file: TFile): boolean {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return false;
    if (el.classList.contains("inline-title")) {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      return !!view && view.file === file;
    }
    if (el.classList.contains("nav-file-title-content") && el.isContentEditable) {
      return el.closest(".nav-file-title")?.getAttribute("data-path") === file.path;
    }
    return false;
  }

  private async waitTitleSettled(file: TFile, firstDelayMs = 0): Promise<void> {
    if (firstDelayMs) await new Promise((r) => window.setTimeout(r, firstDelayMs));
    const t0 = Date.now();
    while (this.isTitleEditing(file) && Date.now() - t0 < 10 * 60_000) {
      await new Promise((r) => window.setTimeout(r, 250));
    }
  }

  private static dirOf(p: string): string {
    const i = p.lastIndexOf("/");
    return i < 0 ? "" : p.slice(0, i);
  }

  // ------- vault event handlers (delegated to src/vault-ops.ts) ------
  //
  // The real logic lives in VaultOps so the node test harness can drive it
  // against a mock vault. These wrappers only guarantee auth + a loaded
  // sync engine first.

  private _ops: VaultOps | null = null;

  private ops(): VaultOps {
    if (!this._ops) {
      this._ops = new VaultOps({
        app: this.app,
        settings: this.settings,
        engine: this._sync!,
        api: () => this.api(),
        socket: () => this.ensureSocket(),
        suppress: (path) => {
          this._suppressRemoteEcho.add(path);
          this._seenPaths.add(path);
          setTimeout(() => this._suppressRemoteEcho.delete(path), 1500);
        },
        noteFileRenamed: (file, oldPath) => {
          if (this._activeFile && this._activeFile.path === oldPath) this._activeFile = file as TFile;
        },
        refreshOverlays: () => this.onTitlesChanged(),
      });
    }
    return this._ops;
  }

  private async onVaultRename(file: TFile, oldPath: string): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    await this.ops().onRenameFile(file, oldPath);
  }

  private async onVaultRenameFolder(folder: TFolder, oldPath: string): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    await this.ops().onRenameFolder(folder, oldPath);
  }

  private async onVaultCreateFile(file: TFile): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    await this.ops().onCreateFile(file);
  }

  private async onVaultCreateFolder(folder: TFolder): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    await this.ops().onCreateFolder(folder);
  }

  private async onVaultDeleteFile(path: string): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    await this.ops().onDeleteFile(path);
  }

  private async onVaultOther(kind: "create" | "rename" | "delete" | "modify", f: TFile, oldPath?: string): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    const ops = this.ops();
    if (kind === "create") ops.onCreateOther(f);
    else if (kind === "rename") ops.onRenameOther(f, oldPath!);
    else if (kind === "delete") ops.onDeleteOther(f.path);
    else await ops.onModifyOther(f);
  }

  private async onVaultDeleteFolder(path: string): Promise<void> {
    if (!this.settings.authToken) return;
    await this.ensureSync();
    await this.ops().onDeleteFolder(path);
  }


  async onunload(): Promise<void> {
    await this.stopRealtime();
    await this._mergeCollab?.closeAll();
    this._mergeCollab = null;
    this.teardownSocket();
    this._displayAsAStyle?.remove();
    this._displayAsAStyle = null;
    this.teardownTitleOverlay();
    this.uninstallTitleLinkResolver();
  }

  // ------- [[Title]] links ---------------------------------------------
  //
  // Page mentions are written as [[Title]] (aliases in the frontmatter), but
  // Obsidian resolves links by FILE name only — with {pageId}.md files a
  // bare [[Title]] would be "unresolved" and clicking it would create a new
  // note (and so a duplicate page). Fall back to the page whose title it is
  // when Obsidian's own lookup finds nothing.
  private _origLinkDest: ((linkpath: string, sourcePath: string) => TFile | null) | null = null;
  private _linkRefreshTimer: number | null = null;

  // `[[` suggestions by page title (Obsidian's own would list UUIDs).
  private installTitleLinkSuggest(): void {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const suggest = new TitleLinkSuggest(this.app, () => {
      const sync = this._sync;
      if (!sync || !this.settings.idAsFilename) return null;
      const titleOf = (path: string): string | null => {
        const m = sync.getMapping(path);
        const base = path.split("/").pop()!.replace(/\.md$/, "");
        if (m && base === m.pageId) return (m.title ?? "").trim() || "Untitled";
        return null;
      };
      const hintOf = (path: string): string => {
        const parts = path.split("/").slice(0, -1);
        const out: string[] = [];
        for (let k = 1; k <= parts.length; k++) {
          const dir = parts.slice(0, k).join("/");
          out.push(titleOf(dir) ?? parts[k - 1]);
        }
        return out.join(" / ");
      };
      const targets: LinkTarget[] = [];
      for (const file of this.app.vault.getFiles()) {
        if (file.path.startsWith(".obsidian/")) continue;
        const t = file.extension === "md" ? titleOf(file.path) : null;
        if (t !== null) targets.push({ file, title: t, hint: hintOf(file.path), synced: true });
        else if (!UUID.test(file.basename)) {
          targets.push({ file, title: file.extension === "md" ? file.basename : file.name, hint: hintOf(file.path), synced: false });
        }
      }
      return targets;
    });
    this.registerEditorSuggest(suggest);
    // ahead of Obsidian's built-in link suggester
    const list = (this.app.workspace as any).editorSuggest?.suggests as any[] | undefined;
    if (list) {
      const i = list.indexOf(suggest);
      if (i > 0) {
        list.splice(i, 1);
        list.unshift(suggest);
      }
    }
  }

  private installTitleLinkResolver(): void {
    const mc = this.app.metadataCache as any;
    if (this._origLinkDest || typeof mc.getFirstLinkpathDest !== "function") return;
    const orig = mc.getFirstLinkpathDest;
    this._origLinkDest = orig;
    const plugin = this;
    mc.getFirstLinkpathDest = function (linkpath: string, sourcePath: string) {
      const hit = orig.call(this, linkpath, sourcePath);
      if (hit || !plugin._sync || !linkpath) return hit;
      const m = plugin._sync.titleToPage(linkpath);
      const e = m ? plugin._sync.fileForPageId(m.pageId) : undefined;
      const f = e ? plugin.app.vault.getAbstractFileByPath(e.path) : null;
      return f instanceof TFile ? f : hit;
    };
  }

  private uninstallTitleLinkResolver(): void {
    if (!this._origLinkDest) return;
    const mc = this.app.metadataCache as any;
    // only restore if nobody wrapped us in the meantime
    mc.getFirstLinkpathDest = this._origLinkDest;
    this._origLinkDest = null;
    if (this._linkRefreshTimer) window.clearTimeout(this._linkRefreshTimer);
  }

  // Titles changed (pull, rename, poll…): re-resolve links so backlinks,
  // graph and "unresolved" styling follow.
  private scheduleLinkRefresh(): void {
    if (this._linkRefreshTimer) window.clearTimeout(this._linkRefreshTimer);
    this._linkRefreshTimer = window.setTimeout(() => {
      this._linkRefreshTimer = null;
      const mc = this.app.metadataCache as any;
      if (typeof mc.resolveLinks !== "function") return;
      for (const f of this.app.vault.getMarkdownFiles()) {
        try { mc.resolveLinks(f.path); } catch {}
      }
      mc.trigger?.("resolved");
    }, 800);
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
      .nav-folder-title-content[data-docmost-title],
      .workspace-tab-header-inner-title[data-docmost-title],
      .inline-title[data-docmost-title]:not(.docmost-editing),
      .view-header-title[data-docmost-title] {
        color: transparent !important;
        position: relative;
      }
      .nav-file-title-content[data-docmost-title]::before,
      .nav-folder-title-content[data-docmost-title]::before,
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
      .nav-folder-title-content[data-docmost-empty]::before,
      .workspace-tab-header-inner-title[data-docmost-empty]::before,
      .inline-title[data-docmost-empty]:not(.docmost-editing)::before,
      .view-header-title[data-docmost-empty]::before {
        content: "Untitled";
        opacity: 0.5;
      }
      /* While editing the inline title, the user types straight into an
         empty contenteditable. Show "Untitled" as a CSS placeholder until
         they type anything. */
      /* Synced notes: the alias (= the Docmost title, kept so [[Title]]
         links resolve) is maintained by the plugin — don't show it. */
      .docmost-synced-note .metadata-property[data-property-key="aliases"] {
        display: none;
      }
      .docmost-synced-note .metadata-container[data-property-count="1"]:has(.metadata-property[data-property-key="aliases"]),
      .docmost-synced-note .metadata-container[data-property-count="0"] {
        display: none;
      }
      .inline-title.docmost-editing:empty::before {
        content: "Untitled";
        opacity: 0.5;
        color: var(--text-normal);
        pointer-events: none;
      }
      /* Explorer rename in progress: the element becomes contenteditable
         and we pre-fill it with the live title — the overlay must get out
         of the way or the user edits invisible text under a stale label. */
      .nav-file-title-content[data-docmost-title][contenteditable="true"],
      .nav-folder-title-content[data-docmost-title][contenteditable="true"],
      .nav-file-title-content[data-docmost-empty][contenteditable="true"],
      .nav-folder-title-content[data-docmost-empty][contenteditable="true"] {
        color: var(--text-normal) !important;
      }
      .nav-file-title-content[data-docmost-title][contenteditable="true"]::before,
      .nav-folder-title-content[data-docmost-title][contenteditable="true"]::before,
      .nav-file-title-content[data-docmost-empty][contenteditable="true"]::before,
      .nav-folder-title-content[data-docmost-empty][contenteditable="true"]::before {
        content: none;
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
    // Immediately (a mutation observer runs before the next paint, so no
    // file name is ever painted), skipping editor-only changes so typing
    // stays cheap.
    const inEditor = (n: Node | null) => {
      const el = n instanceof Element ? n : n?.parentElement;
      return !!el?.closest(".cm-content");
    };
    // an embed rendered inside the editor (`![[Page]]`, or `![[]]` while
    // deleting one) has a title of its own to fix
    const EMBED = ".markdown-embed, .internal-embed, .file-embed, .markdown-embed-title, .embed-title, .file-embed-title";
    const editorOnly = (r: MutationRecord) => {
      if (!inEditor(r.target)) return false;
      const el = r.target instanceof Element ? r.target : r.target.parentElement;
      if (el?.closest(EMBED)) return false;
      for (const n of Array.from(r.addedNodes)) {
        if (n instanceof Element && (n.matches(EMBED) || n.querySelector(EMBED))) return false;
      }
      return true;
    };
    const obs = new MutationObserver((records) => {
      if (records.every(editorOnly)) return;
      refresh();
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-path"] });
    // the window title: fixed immediately (Obsidian sets it inside its own
    // animation frame, after ours)
    const titleEl = document.querySelector("title");
    if (titleEl) {
      const tobs = new MutationObserver(() => this.fixWindowTitle());
      tobs.observe(titleEl, { childList: true, characterData: true, subtree: true });
      this.register(() => tobs.disconnect());
    }
    this._titleObserver = obs;

    refresh();
  }

  teardownTitleOverlay(): void {
    this._titleStyle?.remove();
    this._titleStyle = null;
    this._titleObserver?.disconnect();
    this._titleObserver = null;
    document.querySelectorAll(".docmost-synced-note").forEach((el) => el.classList.remove("docmost-synced-note"));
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
  // Mapping/title data changed (not just the DOM): overlays + link targets.
  private onTitlesChanged(): void {
    this.refreshTitleOverlays();
    this.scheduleLinkRefresh();
  }

  private refreshTitleOverlays(): void {
    if (!this._sync) return;
    const stamp = (el: HTMLElement, filePath: string | undefined) => {
      const clear = () => {
        if (el.hasAttribute("data-docmost-title")) el.removeAttribute("data-docmost-title");
        if (el.hasAttribute("data-docmost-empty")) el.removeAttribute("data-docmost-empty");
      };
      if (!filePath) return clear();
      const basename = filePath.split("/").pop()?.replace(/\.md$/, "") ?? "";
      // a just-moved/renamed id file may not be re-keyed yet: its page id
      // (the basename) still names its title
      const m = this._sync!.getMapping(filePath) ?? this._sync!.findByPageId(basename)?.m;
      if (!m) return clear();
      if (basename !== m.pageId) return clear();
      const title = (m.title ?? "").trim();
      const cur = el.getAttribute("data-docmost-title");
      if (cur !== title) el.setAttribute("data-docmost-title", title);
      if (title) el.removeAttribute("data-docmost-empty");
      else el.setAttribute("data-docmost-empty", "1");
      this.wireInlineTitleEdit(el);
      this.wireNavTitleEdit(el);
    };

    document.querySelectorAll<HTMLElement>(".nav-file-title").forEach((nav) => {
      const path = nav.getAttribute("data-path") ?? undefined;
      const inner = nav.querySelector<HTMLElement>(".nav-file-title-content");
      if (inner) stamp(inner, path);
    });

    // Folders for pages with children are pulled as {pageId}/ — overlay
    // their mapped title the same way as files.
    document.querySelectorAll<HTMLElement>(".nav-folder-title").forEach((nav) => {
      const path = nav.getAttribute("data-path") ?? undefined;
      const inner = nav.querySelector<HTMLElement>(".nav-folder-title-content");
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
      // the alias property is the plugin's bookkeeping, not the user's
      root?.classList.toggle("docmost-synced-note", !!this._sync!.getMapping(file.path));
      const inline = root?.querySelector(".inline-title") as HTMLElement | null;
      if (inline) stamp(inline, file.path);
      const header = root?.querySelector(".view-header-title") as HTMLElement | null;
      if (header) stamp(header, file.path);
    });

    // Whatever Obsidian is about to show: any title surface whose text IS a
    // page id gets that page's title, independent of which file a view
    // reports (on file-open the DOM updates before the view's file does).
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    document
      .querySelectorAll<HTMLElement>(
        ".inline-title, .view-header-title, .workspace-tab-header-inner-title, .nav-file-title-content, .nav-folder-title-content",
      )
      .forEach((el) => {
        if (el.getAttribute("contenteditable") === "true" && el.classList.contains("docmost-editing")) return;
        const text = (el.textContent ?? "").trim();
        if (!UUID.test(text)) return;
        const known = this._sync!.titleForPageId(text);
        if (known === undefined) return;
        const title = known.trim();
        if (el.getAttribute("data-docmost-title") !== title) el.setAttribute("data-docmost-title", title);
        if (title) el.removeAttribute("data-docmost-empty");
        else el.setAttribute("data-docmost-empty", "1");
        this.wireInlineTitleEdit(el);
        this.wireNavTitleEdit(el);
      });
    this.fixWindowTitle();
    this.replaceIdsInPopups();
  }

  // Notices, tooltips, suggestion lists (quick switcher, link suggest),
  // menus: any page id in their text is shown as the page title.
  private replaceIdsInPopups(): void {
    if (!this._sync || !this.settings.idAsFilename) return;
    const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.md)?/gi;
    document.querySelectorAll<HTMLElement>(".notice, .tooltip, .suggestion-container, .prompt, .menu, .modal-title, .markdown-embed-title, .embed-title, .file-embed-title, .view-header-breadcrumb, .view-header-title-parent, .graph-view-container, .backlink-pane, .outgoing-link-pane, .search-result-file-title").forEach((root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const hits: Text[] = [];
      let t: Node | null;
      const HAS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
      while ((t = walker.nextNode())) if (HAS.test((t as Text).data)) hits.push(t as Text);
      for (const node of hits) {
        ID.lastIndex = 0;
        const next = node.data.replace(ID, (id, ext) => {
          const title = this._sync!.titleForPageId(id.slice(0, 36));
          return title === undefined || PAGE_ID.test(title) ? id : (title.trim() || "Untitled");
        });
        if (next !== node.data) node.data = next;
      }
      ID.lastIndex = 0;
    });
  }

  // The window title (taskbar, Alt+Tab) is "<file name> - <vault> - Obsidian".
  private fixWindowTitle(): void {
    if (!this._sync || !this.settings.idAsFilename) return;
    const t = document.title;
    const m = t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (!m) return;
    const known = this._sync.titleForPageId(m[0]);
    // a title holding a page id would be replaced again, forever
    if (known === undefined || PAGE_ID.test(known)) return;
    document.title = t.replace(m[0], known.trim() || "Untitled");
  }

  // Explorer rename (right-click → Rename / F2): Obsidian flips the title
  // element to contenteditable holding the RAW filename (the page UUID in
  // id mode) while our overlay keeps painting the old title on top — the
  // user would edit invisible UUID text at UUID width. On focus, swap the
  // editable text for the live title so they edit the title directly; the
  // resulting disk rename is treated as a retitle by VaultOps and the
  // filename snaps back to {pageId}.
  private _navWiredElements = new WeakSet<HTMLElement>();
  private wireNavTitleEdit(el: HTMLElement): void {
    if (
      !el.classList.contains("nav-file-title-content") &&
      !el.classList.contains("nav-folder-title-content")
    )
      return;
    if (this._navWiredElements.has(el)) return;
    this._navWiredElements.add(el);
    el.addEventListener(
      "focus",
      () => {
        if (el.getAttribute("contenteditable") !== "true") return;
        const title = el.getAttribute("data-docmost-title");
        if (title === null) return; // not an overlaid (id-named) entry
        el.textContent = title;
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel?.removeAllRanges();
        sel?.addRange(range);
      },
      true,
    );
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
      // Fallback: a Properties/frontmatter block can nest the inline title so
      // the containment walk misses it. The inline title the user clicked is
      // the active markdown view's, so use that rather than leave them editing
      // the raw uuid.
      if (!found) {
        const active = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (active?.file instanceof TFile) found = active.file;
      }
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

    // Obsidian reuses this element for every note shown in the pane, so
    // only take over Enter while a Docmost title edit is in progress.
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || !el.classList.contains("docmost-editing")) return;
      e.preventDefault();
      e.stopPropagation();
      el.blur();
      // Like Obsidian: Enter in the title continues in the note body.
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (view && view.containerEl.contains(el)) {
        const ed = view.editor;
        const fm = splitFrontmatter(ed.getValue()).fmLen;
        ed.focus();
        ed.setCursor(ed.offsetToPos(fm));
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
      // Keep the file's alias frontmatter in step with the new title so
      // [[NewTitle]] resolves (body is untouched, so no churn).
      await this._sync!.refreshAlias(file, m).catch(() => {});
      this.onTitlesChanged();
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
      this.onTitlesChanged();
    }
  }

  // The active file's content is owned by the live Yjs session while one is
  // open — REST-pulled content would fight the CRDT stream.
  private isActiveCollabPage(pageId: string): boolean {
    // a page embedded in the open note is live as well
    if (this._embeds.get(pageId)) return true;
    if (!this._activeSession || !this._activeFile) return false;
    return this._sync?.getMapping(this._activeFile.path)?.pageId === pageId;
  }

  // ---- pages embedded in the open note (![[Page]]) are live too -------------
  // Each gets a background session of its own (no presence: the Docmost
  // user sees no visitor); Docmost edits reach its file — and so the embed
  // Obsidian draws — as they happen, not on the next poll.
  private _embedCollab: CollabClient | null = null;
  private _embeds = new Map<string, { session: CollabSession | null; prev: string | null }>();
  private static readonly MAX_EMBEDS = 12;

  private embedCollab(): CollabClient {
    if (!this._embedCollab) {
      this._embedCollab = new CollabClient(deriveCollabUrl(this.settings.serverUrl), () => this.api().collabToken());
    }
    return this._embedCollab;
  }

  /** synced pages `file` embeds, and what those embed (two levels) */
  private embeddedPageIds(file: TFile): string[] {
    const out: string[] = [];
    const seen = new Set<string>([file.path]);
    const walk = (f: TFile, depth: number) => {
      for (const e of this.app.metadataCache.getFileCache(f)?.embeds ?? []) {
        if (out.length >= DocmostPlugin.MAX_EMBEDS) return;
        const dest = this.app.metadataCache.getFirstLinkpathDest(e.link.split(/[#|^]/)[0], f.path);
        if (!dest || dest.extension !== "md" || seen.has(dest.path)) continue;
        seen.add(dest.path);
        const id = this._sync?.getMapping(dest.path)?.pageId;
        if (id) out.push(id);
        if (depth < 2) walk(dest, depth + 1);
      }
    };
    walk(file, 1);
    return out;
  }

  private refreshEmbeds(file: TFile | null): void {
    const want = new Set<string>();
    if (file && file.extension === "md" && this.settings.realtime && this._collab && this._sync) {
      const self = this._sync.getMapping(file.path)?.pageId;
      for (const id of this.embeddedPageIds(file)) if (id !== self) want.add(id);
    }
    for (const [id, e] of [...this._embeds]) {
      if (want.has(id)) continue;
      this._embeds.delete(id);
      e.session?.close();
    }
    for (const id of want) if (!this._embeds.has(id)) this.openEmbed(id);
  }

  private closeEmbeds(): void {
    for (const e of this._embeds.values()) e.session?.close();
    this._embeds.clear();
    const c = this._embedCollab;
    this._embedCollab = null;
    c?.closeAll().catch(() => {});
  }

  private async openEmbed(pageId: string): Promise<void> {
    const entry: { session: CollabSession | null; prev: string | null } = { session: null, prev: null };
    this._embeds.set(pageId, entry);
    let session: CollabSession;
    try {
      session = await this.embedCollab().open(pageId, {
        onStatus: () => {},
        onRemoteMarkdown: (md) => this.onEmbedMarkdown(pageId, entry, md),
      });
    } catch {
      if (this._embeds.get(pageId) === entry) this._embeds.delete(pageId);
      return;
    }
    if (this._embeds.get(pageId) !== entry) {
      session.close();
      return;
    }
    session.hidePresence();
    entry.session = session;
    if (session.isSynced()) this.onEmbedMarkdown(pageId, entry, session.getMarkdown());
  }

  /** a Docmost update of an embedded page: into its file, around local edits */
  private onEmbedMarkdown(pageId: string, entry: { prev: string | null }, md: string): void {
    const sync = this._sync;
    const hit = sync?.fileForPageId(pageId);
    if (!sync || !hit || this._embeds.get(pageId) !== entry) return;
    // opened in the editor meanwhile: its own session owns it
    if (this._activeFile?.path === hit.path) return;
    const file = this.app.vault.getAbstractFileByPath(hit.path);
    if (!(file instanceof TFile)) return;
    const prev = entry.prev ?? sync.getBase(pageId) ?? null;
    entry.prev = md;
    this.enqueue(`embed-live ${hit.path}`, async () => {
      const raw = await this.app.vault.read(file);
      const { fm, body } = splitFrontmatter(raw);
      const clean = hit.m.lastSyncedHash === undefined || hash(body) === hit.m.lastSyncedHash;
      // only what changed in Docmost is applied: local edits not sent yet
      // and the user's own spelling elsewhere stay
      const next = rebaseEditorText(body, prev, md);
      if (clean) this.noteLiveSynced(hit.path, md);
      if (next !== body) await sync.writeFileText(file, fm + next);
    });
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

  // one load at a time: a second caller waits for the mapping to be loaded
  private _syncLoading: Promise<void> | null = null;
  private async ensureSync(): Promise<void> {
    if (!this.settings.authToken) throw new Error("Sign in to Docmost first");
    if (this._syncLoading) return this._syncLoading;
    this._syncLoading = this.ensureSyncInner().finally(() => {
      this._syncLoading = null;
    });
    return this._syncLoading;
  }

  private async ensureSyncInner(): Promise<void> {
    if (!this._sync) {
      this._sync = new SyncEngine(this.app, this.api(), this.settings, this.ensureSocket());
      this._sync.setSuppressEcho((path) => {
        this._suppressRemoteEcho.add(path);
        this._seenPaths.add(path);
        setTimeout(() => this._suppressRemoteEcho.delete(path), 1500);
      });
      this._sync.setMarkSeen((path) => this._seenPaths.add(path));
      this._sync.setContentGuard((pageId) => this.isActiveCollabPage(pageId));
      this._sync.setMerger((pageId, base, local, dirty) =>
        mergeViaCollab(this.mergeCollab(), pageId, base, local, dirty),
      );
      await this._sync.load();
      const attachments = new AttachmentManager({
        app: this.app,
        settings: this.settings,
        api: () => this.api(),
        suppress: (path) => {
          this._suppressRemoteEcho.add(path);
          this._seenPaths.add(path);
          setTimeout(() => this._suppressRemoteEcho.delete(path), 1500);
        },
      });
      await attachments.load();
      // also installs it as the markdown converter's link resolver
      this._sync.setAttachments(attachments);
      this.onTitlesChanged();
    } else {
      this._sync.setSocket(this.ensureSocket());
    }
  }

  private mergeCollab(): CollabClient {
    if (this._collab) return this._collab;
    if (!this._mergeCollab) {
      this._mergeCollab = new CollabClient(deriveCollabUrl(this.settings.serverUrl), () =>
        this.api().collabToken(),
      );
    }
    return this._mergeCollab;
  }

  // In a live session file and document agree after every applied change:
  // record that as the merge ancestor (debounced to disk).
  private noteLiveSynced(filePath: string, content: string): void {
    const m = this._sync?.getMapping(filePath);
    if (!m) return;
    this._sync!.markSynced(m, content);
    if (this._baseSaveTimer) window.clearTimeout(this._baseSaveTimer);
    this._baseSaveTimer = window.setTimeout(() => {
      this._baseSaveTimer = null;
      this._sync?.save().catch(() => {});
    }, 2000);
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
    this.closeEmbeds();
    this.detachPresence();
    this._activeSession = null;
    this._activeFile = null;
    this._pendingInitial = null;
    if (this._collab) {
      await this._collab.closeAll();
      this._collab = null;
    }
  }

  private detachPresence(): void {
    this._peersUnsub?.();
    this._peersUnsub = null;
    try {
      this._activeSession?.setLocalCursorAtMdOffset(null);
    } catch {}
  }

  // Release the editor's hold on its live session (cursor cleared; the
  // connection closes unless a background merge still holds it).
  // ---- links being typed ---------------------------------------------------
  private _linkHold: { path: string; since: number; timer: number } | null = null;

  private caretInOpenLink(editor: Editor): boolean {
    return this.openLinkRange(editor) !== null;
  }

  /**
   * The link the caret is in, still unfinished (`[[Pla|` / `![[Pla|]]` /
   * `[[Plans 20|` while deleting it), as editor offsets: from its `[[`
   * (and `!`) to the caret, plus a word running on and an auto-closed
   * `]]` after it.
   */
  private openLinkRange(editor: Editor): { from: number; to: number } | null {
    if (editor.listSelections().length !== 1) return null;
    const c = editor.getCursor();
    const line = editor.getLine(c.line);
    const before = line.slice(0, c.ch);
    let open = before.lastIndexOf("[[");
    if (open < 0 || before.slice(open).includes("]]")) return null;
    if (open > 0 && line[open - 1] === "!") open--;
    let end = c.ch;
    // (or one `]` left of a closing pair the user is deleting)
    const rest = line.slice(end).match(/^[^\][|#^\n]*\]\]?/);
    if (rest) end += rest[0].length;
    const base = editor.posToOffset({ line: c.line, ch: 0 });
    return { from: base + open, to: base + end };
  }

  /** the editor text without the unfinished link the caret is in */
  private withoutOpenLink(editor: Editor): string {
    const whole = editor.getValue();
    const r = this.openLinkRange(editor);
    return r ? whole.slice(0, r.from) + whole.slice(r.to) : whole;
  }

  /** true when the edit is held back (sent once the link is finished) */
  private holdOpenLink(path: string, editor: Editor): boolean {
    const session = this._activeSession;
    if (!session || !session.isSynced() || !this.caretInOpenLink(editor)) {
      this.endLinkHold(false);
      return false;
    }
    const h = this._linkHold;
    if (h && h.path === path) {
      if (Date.now() - h.since > 20_000) {
        this.endLinkHold(false);
        return false;
      }
      return true;
    }
    this.endLinkHold(true);
    const hold = { path, since: Date.now(), timer: 0 };
    // the caret leaving the link sends no editor-change: check for it
    const tick = () => {
      if (this._linkHold !== hold) return;
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      const ok = view && view.file?.path === path && this._activeSession === session;
      if (ok && this.caretInOpenLink(view!.editor) && Date.now() - hold.since <= 20_000) {
        hold.timer = window.setTimeout(tick, 250);
        return;
      }
      this.endLinkHold(true);
    };
    hold.timer = window.setTimeout(tick, 250);
    this._linkHold = hold;
    return true;
  }

  private endLinkHold(flush: boolean): void {
    const h = this._linkHold;
    if (!h) return;
    this._linkHold = null;
    window.clearTimeout(h.timer);
    if (!flush) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view && view.file?.path === h.path && this._activeSession) {
      this.sendLive(h.path, view.editor.getValue());
      // the caret was placed in the text without the link: place it again
      this.republishCaret();
    }
  }

  /** publish the editor's caret again (after the shared text changed under it) */
  private republishCaret(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file?.path !== this._activeFile?.path) return;
    const ed = view.editor;
    const sel = ed.listSelections()[0];
    if (!sel) return;
    this.onLocalCaret(ed.posToOffset(sel.anchor), ed.posToOffset(sel.head));
  }

  // The editor text at the last file-open: the previous note's, until
  // Obsidian has loaded the new one.
  private _staleEditorText: string | null = null;

  /** wait until the editor shows `file` (never read another note's text as this one's) */
  private async waitEditorLoaded(file: TFile, _staleText: string | null, stale: () => boolean): Promise<boolean> {
    const deadline = Date.now() + 10_000;
    while (!stale()) {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!view || view.file !== file) return true; // not in an editor: the file is the source
      // loaded = shows exactly this file (it cannot have been typed into
      // before it was loaded; if it was, Obsidian saves it within ~2 s)
      const text = view.editor.getValue();
      if (text === (await this.app.vault.read(file))) return true;
      if (stale()) return false;
      if (Date.now() > deadline) return false;
      await new Promise((r) => window.setTimeout(r, 20));
    }
    return false;
  }

  private releaseActive(): void {
    this.endLinkHold(true);
    this._sharedMd = null;
    this.detachPresence();
    const s = this._activeSession;
    this._activeSession = null;
    this._activeFile = null;
    this._pendingInitial = null;
    if (s && !s.isClosed()) s.close();
  }

  private _attachGen = 0;
  // Keystrokes typed before the first server sync: folded into the
  // first-sync merge instead of being written into an empty document.
  private _pendingInitial: ((body: string) => void) | null = null;
  private _pendingPath: string | null = null;

  private async attachActive(file: TFile | null): Promise<void> {
    dbg("attachActive", file?.path);
    const gen = ++this._attachGen;
    const stale = () => gen !== this._attachGen;
    if (!file || file.extension !== "md" || !this._collab) {
      this.releaseActive();
      this.refreshEmbeds(null);
      return;
    }
    if (this._activeFile === file && this._activeSession && !this._activeSession.isClosed()) return;
    this.releaseActive();
    // the new note's embeds go live (and the old note's stop) right away
    this.refreshEmbeds(file);
    const staleText = this._staleEditorText;
    this._staleEditorText = null;
    await this._opChain.catch(() => {});
    if (stale()) return;
    if (!(await this.waitEditorLoaded(file, staleText, stale))) {
      dbg("attachActive: editor never showed", file.path);
      return;
    }
    if (stale()) return;
    try {
      await this.ensureSync();
    } catch (e: any) {
      return;
    }
    let m = this._sync!.getMapping(file.path);
    if (!m) {
      // A brand-new note: Obsidian focuses its inline title just AFTER
      // file-open. Create the page once it has its real name (the
      // rename/create handlers may do it first) — never as "Untitled".
      await this.waitTitleSettled(file, 400);
      if (stale() || this.app.workspace.getActiveFile() !== file) return;
      await this._opChain.catch(() => {});
      if (stale()) return;
      m = this._sync!.getMapping(file.path);
    }
    if (!m) {
      const s = this._sync!.spaceForFile(file.path, this.settings.spaces);
      if (!s) {
        new Notice("Docmost: this note is not inside any synced space folder.");
        return;
      }
      // through the queue, so it can never race the vault create handler
      await this.enqueue(`attach-create ${file.path}`, async () => {
        if (this._sync!.getMapping(file.path)) return;
        try {
          await this._sync!.pushFile(file, s.spaceId, s.folder);
          new Notice(`Docmost: created remote page for "${file.basename}"`);
        } catch (e: any) {
          new Notice(`Docmost: failed to create remote page — ${e.message ?? e}`);
        }
      });
      if (stale()) return;
      m = this._sync!.getMapping(file.path);
      if (!m) return;
    }
    const sync = this._sync!;
    const mapping = m;
    // the editor's text (unsaved keystrokes included), else the file
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const raw = view?.file === file ? view.editor.getValue() : await this.app.vault.read(file);
    let initialLocal = splitFrontmatter(raw).body;
    // `file.path` is read at call time: Obsidian updates it on rename/move.
    let session: CollabSession | null = null;
    this._pendingInitial = (body) => { initialLocal = body; };
    this._pendingPath = file.path;
    const opened = await this._collab.open(mapping.pageId, {
      onStatus: () => {},
      onRemoteMarkdown: (md) => {
        const prev = this._sharedMd;
        this._sharedMd = md;
        const body = this.editorWithRemote(file.path, prev, md);
        // the other user deleted empty lines at the end: not ours to keep
        const endTrimmed = prev !== null && prev.length > md.length && prev.startsWith(md) && !prev.slice(md.length).trim();
        this.applyRemoteToFile(file.path, body, endTrimmed);
        // the other user's edit can remove the text our caret was anchored
        // to (blocks merged / replaced): place it again
        this.republishCaret();
        // our own edits not acknowledged yet are NOT synced
        if (session && !session.hasUnsyncedChanges()) this.noteLiveSynced(file.path, md);
      },
      // Offline edits in the file meet the server document: 3-way merge,
      // the way Docmost replays a client's unsynced drafts on reconnect.
      resolveInitial: (remoteMd) => {
        this._pendingInitial = null;
        const cur = sync.getMapping(file.path) ?? mapping;
        const dirty = hash(initialLocal) !== cur.lastSyncedHash;
        if (session?.isReadOnly()) {
          if (dirty && initialLocal !== remoteMd) {
            sync.saveRecoveryCopy(file.path, initialLocal, cur.title, "read-only on server").catch(() => {});
          }
          return null;
        }
        const out = reconcile(sync.trustedBase(cur), initialLocal, remoteMd, dirty);
        dbg("attach resolveInitial", file.path, "dirty", dirty, "outcome", out.kind, "local", initialLocal.length, "remote", remoteMd.length, "base", sync.trustedBase(cur)?.length);
        if (out.kind === "no-base") {
          sync.saveRecoveryCopy(file.path, initialLocal, cur.title, "conflict without common ancestor").catch(() => {});
          return null;
        }
        return out.markdown;
      },
    });
    session = opened;
    if (stale() || this.app.workspace.getActiveFile() !== file) {
      opened.close();
      return;
    }
    this._activeSession = opened;
    this._activeFile = file;
    this._sharedMd = opened.isSynced() ? opened.getMarkdown() : null;
    if (opened.isSynced()) this._pendingInitial = null;

    // presence: tell others who we are, and render their carets here
    opened.setLocalUser(this.presenceName(), this.presenceColor());
    this._peersUnsub?.();
    this._peersUnsub = opened.onPeers((peers) => this.renderRemoteCursors(peers));
  }

  // ------- presence (other users' cursors) ---------------------------

  private _peersUnsub: (() => void) | null = null;
  private _caretTimer: number | null = null;

  private presenceName(): string {
    const email = this.settings.email || "obsidian";
    return email.split("@")[0] || "obsidian";
  }

  private presenceColor(): string {
    const palette = ["#f783ac", "#74b816", "#1098ad", "#d6336c", "#fd7e14", "#7048e8", "#1971c2"];
    let h = 0;
    const s = this.presenceName();
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return palette[Math.abs(h) % palette.length];
  }

  // Length of the frontmatter prefix in the active editor. The synced
  // document (and awareness offsets) are body-only, so editor offsets are
  // shifted by this much relative to the shared document.
  private activeFmLen(): number {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view?.file;
    if (!view || !file || !this._activeFile || file.path !== this._activeFile.path) return 0;
    return splitFrontmatter(view.editor.getValue()).fmLen;
  }

  // Local caret/selection moved → publish to awareness (throttled; fires
  // on every keystroke/selection change in any editor).
  private onLocalCaret(anchor: number, head: number): void {
    if (!this._activeSession || !this._activeFile) return;
    // a whole-line embed shows its source while the caret is on it: the
    // other users' carets near it are drawn differently then
    if (this._lastPeers.length) this.renderRemoteCursors(this._lastPeers);
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.file || view.file.path !== this._activeFile.path) return;
    if (this._caretTimer) window.clearTimeout(this._caretTimer);
    this._caretTimer = window.setTimeout(() => {
      this._caretTimer = null;
      const session = this._activeSession;
      if (!session || !session.isSynced()) return;
      const whole = view.editor.getValue();
      const fm = splitFrontmatter(whole).fmLen;
      // editor offset → body offset (a caret in the frontmatter → 0) →
      // the shared document's spelling of the body (tabs, bullets, list
      // spacing may differ from what the user typed)
      const map = offsetMapper(whole.slice(fm), session.getMarkdown());
      session.setLocalSelection(map(Math.max(0, anchor - fm)), map(Math.max(0, head - fm)));
    }, 150);
  }

  private _lastPeers: RemotePeer[] = [];

  private renderRemoteCursors(peers: RemotePeer[]): void {
    this._lastPeers = peers;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.file || !this._activeFile || view.file.path !== this._activeFile.path) return;
    const cm = (view.editor as any)?.cm;
    if (!cm?.dispatch) return;
    const whole = view.editor.getValue();
    const fm = splitFrontmatter(whole).fmLen;
    const shared = this._activeSession?.getMarkdown();
    // shared document offset → the editor's spelling of the body → editor
    const map = shared === undefined ? (o: number) => o : offsetMapper(shared, whole.slice(fm));
    // a line that is only `![[Page]]` is drawn as a block (the embed) in
    // live preview, unless the local caret is on it (then its source shows)
    const live = (view.getState() as any)?.source !== true && view.getMode() === "source";
    const sel = cm.state.selection.main;
    const doc = cm.state.doc;
    const blockAt = (pos: number): "before" | "after" | undefined => {
      if (!live) return undefined;
      const line = doc.lineAt(Math.max(0, Math.min(doc.length, pos)));
      // (a line that is only `<br>` is an HTML block: drawn as a block too)
      if (!/^\s*!\[\[[^\]]+\]\]\s*$/.test(line.text) && !/^\s*<br\s*\/?>\s*$/i.test(line.text)) return undefined;
      if (sel.to >= line.from && sel.from <= line.to) return undefined;
      return pos - line.from <= line.to - pos ? "before" : "after";
    };
    const cursors = peers
      .filter((p) => p.head !== null)
      .map((p) => {
        const head = map(p.head!) + fm;
        // right after syntax live preview replaces with a widget (`<br>`,
        // a link's `]]`): drawn after it, or the widget would hide it
        const behind = doc.sliceString(Math.max(0, head - 4), Math.min(doc.length, head));
        return {
          clientId: p.clientId,
          name: p.name,
          color: p.color,
          anchor: map(p.anchor ?? p.head!) + fm,
          head,
          block: blockAt(head),
          after: /(<br>|\]\])$/.test(behind),
        };
      });
    try {
      cm.dispatch({ effects: setRemoteCursors.of(cursors) });
    } catch {}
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
    this.sendLive(file.path, content);
  }

  // Local text -> live document. Files the text references that are not on
  // the server yet are uploaded FIRST, so the converter writes native embed
  // nodes with server URLs (it resolves links synchronously).
  private sendLive(filePath: string, rawContent: string): void {
    const session = this._activeSession;
    if (!session) {
      // still connecting: the first-sync merge takes the latest text
      if (this._pendingInitial && this._pendingPath === filePath) this._pendingInitial(splitFrontmatter(rawContent).body);
      return;
    }
    dbgStack("sendLive", filePath, "len", rawContent.length);
    // The shared document is body-only; never send the alias frontmatter.
    const content = splitFrontmatter(rawContent).body;
    if (!session.isSynced()) {
      // not connected yet: the first-sync merge will take the latest text
      this._pendingInitial?.(content);
      return;
    }
    const att = this._sync?.attachments;
    const m = this._sync?.getMapping(filePath);
    if (att && m) {
      const ctx = { pageId: m.pageId, spaceId: m.spaceId, sourcePath: filePath };
      if (att.needsUpload(content, ctx)) {
        att
          .prepareUploads(content, ctx)
          .then(() => {
            if (this._activeSession !== session) return;
            const view = this.app.workspace.getActiveViewOfType(MarkdownView);
            const latestRaw =
              view && view.file && view.file.path === filePath ? view.editor.getValue() : rawContent;
            const latest = splitFrontmatter(latestRaw).body;
            session.setMarkdown(latest);
            this._sharedMd = session.getMarkdown();
            this.markWhenAcked(session, latest);
          })
          .catch((e) => console.warn("[docmost-sync] upload before live edit failed", e));
        return;
      }
    }
    session.setMarkdown(content);
    this._sharedMd = session.getMarkdown();
    this.markWhenAcked(session, content);
  }

  // ---- remote edits into the editor -----------------------------------------
  // The shared document as markdown, the last time we looked (our own send
  // or a remote update).
  private _sharedMd: string | null = null;

  /**
   * The editor text after a remote update: ONLY what changed in the shared
   * document is applied, placed into the editor's own text, so the user's
   * own spelling elsewhere (tabs, `*` bullets, `_it_`, unescaped
   * characters) is never rewritten. Falls back to the document's markdown
   * when the result would not say the same thing.
   */
  private editorWithRemote(path: string, prev: string | null, md: string): string {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file?.path !== path) return md;
    const whole = view.editor.getValue();
    const fm = splitFrontmatter(whole).fmLen;
    const body = whole.slice(fm);
    // an unfinished link is not in the shared document: rebase the rest,
    // then put the link back where it was
    const r = this._linkHold?.path === path ? this.openLinkRange(view.editor) : null;
    if (!r || r.from < fm) return rebaseEditorText(body, prev, md);
    const a = r.from - fm;
    const b = r.to - fm;
    const masked = body.slice(0, a) + body.slice(b);
    const out = rebaseEditorText(masked, prev, md);
    const at = offsetMapper(masked, out)(a);
    return out.slice(0, at) + body.slice(a, b) + out.slice(at);
  }


  // Record `content` as the synced base only once the server acknowledged
  // it: an edit lost with the connection must still count as unsynced.
  private _ackTimer: number | null = null;
  private _ackContent: string | null = null;
  private markWhenAcked(session: CollabSession, content: string): void {
    this._ackContent = content;
    if (this._ackTimer) return;
    const t0 = Date.now();
    const tick = () => {
      this._ackTimer = null;
      if (session.isClosed() || this._activeSession !== session || !this._activeFile) return;
      if (session.hasUnsyncedChanges()) {
        if (Date.now() - t0 < 60_000) this._ackTimer = window.setTimeout(tick, 300);
        return;
      }
      if (this._ackContent !== null) this.noteLiveSynced(this._activeFile.path, this._ackContent);
      this._ackContent = null;
    };
    this._ackTimer = window.setTimeout(tick, 150);
  }

  // `md` is body-only (the shared document). Apply it to the file's body
  // while leaving the alias frontmatter untouched.
  private applyRemoteToFile(filePath: string, md: string, endTrimmed = false): void {
    const target = this.app.vault.getAbstractFileByPath(filePath);
    if (!(target instanceof TFile)) return;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view && view.file && view.file.path === filePath) {
      const editor = view.editor;
      const whole = editor.getValue();
      const fmLen = splitFrontmatter(whole).fmLen; // body lives at [fmLen, end)
      const current = whole.slice(fmLen);
      // The document cannot hold trailing blank lines the user just typed
      // (a paragraph being started): keep them, or the next keystroke
      // would glue onto the previous paragraph.
      // The document cannot hold trailing blank lines the user just typed
      // (a paragraph being started): an update that only lacks them is
      // already shown — applying it would glue the next keystroke onto the
      // previous paragraph. Anything else (another user's space included)
      // is applied.
      if (current === md || (!endTrimmed && current.startsWith(md) && /^\s+$/.test(current.slice(md.length)))) return;
      let i = 0;
      const min = Math.min(current.length, md.length);
      while (i < min && current.charCodeAt(i) === md.charCodeAt(i)) i++;
      let j = 0;
      while (
        j < current.length - i &&
        j < md.length - i &&
        current.charCodeAt(current.length - 1 - j) === md.charCodeAt(md.length - 1 - j)
      )
        j++;
      // offsets are into the body; shift into editor coordinates
      const a = fmLen + i;
      const bOld = fmLen + current.length - j;
      const ins = md.substring(i, md.length - j);
      const from = editor.offsetToPos(a);
      const to = editor.offsetToPos(bOld);
      // Our caret keeps its place the way a Yjs relative position does:
      // text another user inserts AT the caret goes after it, so both
      // users' words stay whole when typing at the same spot.
      const mapOff = (o: number) =>
        o <= a ? o : o >= bOld ? o + ins.length - (bOld - a) : a + Math.min(o - a, ins.length);
      const sels = editor.listSelections().map((r) => ({
        anchor: mapOff(editor.posToOffset(r.anchor)),
        head: mapOff(editor.posToOffset(r.head)),
      }));
      this._suppressEditorSync = true;
      try {
        editor.replaceRange(ins, from, to);
        editor.setSelections(
          sels.map((r) => ({ anchor: editor.offsetToPos(r.anchor), head: editor.offsetToPos(r.head) })),
        );
      } finally {
        this._suppressEditorSync = false;
      }
      return;
    }

    // Not in the active editor: per-path write (never a global flag held
    // across an await — that would swallow keystrokes in other notes).
    const sync = this._sync;
    this.app.vault
      .read(target)
      .then((raw) => {
        const fm = splitFrontmatter(raw).fm;
        if (sync) return sync.writeFileText(target, fm + md);
        this._suppressRemoteEcho.add(target.path);
        setTimeout(() => this._suppressRemoteEcho.delete(target.path), 1500);
        return this.app.vault.modify(target, fm + md);
      })
      .catch(() => {});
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
