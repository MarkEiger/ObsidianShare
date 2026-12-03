import { MarkdownView, Notice, Plugin, TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import { io, Socket } from "socket.io-client";
import { DocmostApi } from "./src/api";
import { CollabClient, CollabSession, RemotePeer, deriveCollabUrl } from "./src/collab";
import { AttachmentManager } from "./src/attachments";
import { caretNotifier, remoteCursorField, setRemoteCursors } from "./src/cursors";
import { DocmostSocket } from "./src/socket";
import { SyncEngine, hash } from "./src/sync";
import { splitFrontmatter, withAlias } from "./src/frontmatter";
import { mergeViaCollab, reconcile } from "./src/merge";
import { VaultOps } from "./src/vault-ops";
import { DocmostSettingsTab } from "./src/settings";
import { DEFAULT_SETTINGS, DocmostSettings } from "./src/types";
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

  async onload(): Promise<void> {
    await this.loadSettings();
    this.applyDisplayAsA();
    this.applyTitleOverlay();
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
          this.enqueue(`create-file ${f.path}`, () => this.onVaultCreateFile(f));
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
    if (updated || created) this.refreshTitleOverlays();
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
    this.refreshTitleOverlays();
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
        refreshOverlays: () => this.refreshTitleOverlays(),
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
      const inline = root?.querySelector(".inline-title") as HTMLElement | null;
      if (inline) stamp(inline, file.path);
      const header = root?.querySelector(".view-header-title") as HTMLElement | null;
      if (header) stamp(header, file.path);
    });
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
      // Keep the file's alias frontmatter in step with the new title so
      // [[NewTitle]] resolves (body is untouched, so no churn).
      await this._sync!.refreshAlias(file, m).catch(() => {});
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
      this.refreshTitleOverlays();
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
    this.detachPresence();
    this._activeSession = null;
    this._activeFile = null;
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

  private async attachActive(file: TFile | null): Promise<void> {
    if (!file || file.extension !== "md" || !this._collab) {
      this.detachPresence();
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
    const initialLocal = splitFrontmatter(await this.app.vault.read(file)).body;
    const filePath = file.path;
    const mapping = m;
    const sync = this._sync!;
    let session: CollabSession | null = null;
    session = await this._collab.open(m.pageId, {
      onStatus: (s) => {
      },
      onRemoteMarkdown: (md) => {
        this.applyRemoteToFile(filePath, md);
        this.noteLiveSynced(filePath, md);
      },
      // Offline edits in the file meet the server document: 3-way merge,
      // the way Docmost replays a client's unsynced drafts on reconnect.
      resolveInitial: (remoteMd) => {
        const dirty = hash(initialLocal) !== mapping.lastSyncedHash;
        if (session?.isReadOnly()) {
          if (dirty && initialLocal !== remoteMd) {
            sync.saveRecoveryCopy(filePath, initialLocal, mapping.title, "read-only on server").catch(() => {});
          }
          return null;
        }
        const out = reconcile(sync.getBase(mapping.pageId), initialLocal, remoteMd, dirty);
        if (out.kind === "no-base") {
          sync.saveRecoveryCopy(filePath, initialLocal, mapping.title, "conflict without common ancestor").catch(() => {});
          return null;
        }
        return out.markdown;
      },
    });
    this._activeSession = session;
    this._activeFile = file;

    // presence: tell others who we are, and render their carets here
    session.setLocalUser(this.presenceName(), this.presenceColor());
    this._peersUnsub?.();
    this._peersUnsub = session.onPeers((peers) => this.renderRemoteCursors(peers));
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
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.file || view.file.path !== this._activeFile.path) return;
    const fm = this.activeFmLen();
    // editor offset → body offset; a caret inside the frontmatter maps to 0
    const a = Math.max(0, anchor - fm);
    const h = Math.max(0, head - fm);
    if (this._caretTimer) window.clearTimeout(this._caretTimer);
    this._caretTimer = window.setTimeout(() => {
      this._caretTimer = null;
      this._activeSession?.setLocalSelection(a, h);
    }, 150);
  }

  private renderRemoteCursors(peers: RemotePeer[]): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.file || !this._activeFile || view.file.path !== this._activeFile.path) return;
    const cm = (view.editor as any)?.cm;
    if (!cm?.dispatch) return;
    const fm = this.activeFmLen();
    const cursors = peers
      .filter((p) => p.head !== null)
      .map((p) => ({
        clientId: p.clientId,
        name: p.name,
        color: p.color,
        // body offset → editor offset
        anchor: (p.anchor ?? p.head!) + fm,
        head: p.head! + fm,
      }));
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
    if (!session) return;
    // The shared document is body-only; never send the alias frontmatter.
    const content = splitFrontmatter(rawContent).body;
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
            this.noteLiveSynced(filePath, latest);
          })
          .catch((e) => console.warn("[docmost-sync] upload before live edit failed", e));
        return;
      }
    }
    session.setMarkdown(content);
    this.noteLiveSynced(filePath, content);
  }

  // `md` is body-only (the shared document). Apply it to the file's body
  // while leaving the alias frontmatter untouched.
  private applyRemoteToFile(filePath: string, md: string): void {
    const target = this.app.vault.getAbstractFileByPath(filePath);
    if (!(target instanceof TFile)) return;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view && view.file && view.file.path === filePath) {
      const editor = view.editor;
      const whole = editor.getValue();
      const fmLen = splitFrontmatter(whole).fmLen; // body lives at [fmLen, end)
      const current = whole.slice(fmLen);
      if (current === md) return;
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
      const from = editor.offsetToPos(fmLen + i);
      const to = editor.offsetToPos(fmLen + current.length - j);
      this._suppressEditorSync = true;
      try {
        editor.replaceRange(md.substring(i, md.length - j), from, to);
      } finally {
        this._suppressEditorSync = false;
      }
      return;
    }

    this._suppressEditorSync = true;
    this.app.vault
      .read(target)
      .then((raw) => {
        const fm = splitFrontmatter(raw).fm;
        return this.app.vault.modify(target, fm + md);
      })
      .finally(() => {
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
