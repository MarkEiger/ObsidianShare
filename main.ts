import { MarkdownView, Notice, Plugin, TAbstractFile, TFile, TFolder } from "obsidian";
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

  async onload(): Promise<void> {
    await this.loadSettings();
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
        console.log("[docmost-plugin] file-open", file?.path, "realtime=", this.settings.realtime);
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
        if (!(f instanceof TFile)) return;
        if (f !== this._activeFile) return;
        if (!this._activeSession) return;
        if (this._suppressEditorSync) return;
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (view && view.file && view.file.path === f.path) return;
        this.pushLocalToCollab(f);
      }),
    );

    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        if (f instanceof TFile && f.extension === "md") {
          this.onVaultRename(f, oldPath).catch((e) =>
            console.error("[docmost-plugin] rename handling failed", e),
          );
        } else if (f instanceof TFolder) {
          this.onVaultRenameFolder(f, oldPath).catch((e) =>
            console.error("[docmost-plugin] folder rename handling failed", e),
          );
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on("create", (f) => {
        if (this._seenPaths.has(f.path)) return;
        this._seenPaths.add(f.path);
        if (f instanceof TFolder) {
          this.onVaultCreateFolder(f).catch((e) =>
            console.error("[docmost-plugin] folder create handling failed", e),
          );
        }
      }),
    );

    this.app.workspace.onLayoutReady(() => {
      this.primeSeenPaths();
      if (this.settings.authToken) this.ensureSocket();
      if (this.settings.realtime) this.startRealtime();
    });
  }

  private primeSeenPaths(): void {
    this._seenPaths.clear();
    const walk = (af: TAbstractFile) => {
      this._seenPaths.add(af.path);
      if (af instanceof TFolder) for (const c of af.children) walk(c);
    };
    walk(this.app.vault.getRoot());
  }

  private async onVaultRename(file: TFile, oldPath: string): Promise<void> {
    const LOG = "[docmost-plugin]";
    if (!this.settings.authToken) return;
    await this.ensureSync();

    const moved = this._sync!.renameMapping(oldPath, file.path);
    if (!moved) {
      console.log(LOG, "rename ignored (no mapping for", oldPath + ")");
      return;
    }
    if (this._activeFile && this._activeFile.path === oldPath) {
      this._activeFile = file;
    }
    await this._sync!.save();

    const m = this._sync!.getMapping(file.path)!;
    try {
      console.log(LOG, "rename: updating remote title for", m.pageId, "→", file.basename);
      const updated = await this.api().updatePageTitle(m.pageId, file.basename);
      this.ensureSocket()?.emitUpdateOne(m.spaceId, m.pageId, {
        title: file.basename,
        slugId: (updated as any)?.slugId,
        parentPageId: updated?.parentPageId ?? null,
        icon: updated?.icon ?? null,
      });
      new Notice(`Docmost: renamed remote page → "${file.basename}"`);
    } catch (e: any) {
      console.error(LOG, "rename: remote update failed", e);
      new Notice(`Docmost: rename failed — ${e.message ?? e}`);
    }
  }

  private async onVaultCreateFolder(folder: TFolder): Promise<void> {
    const LOG = "[docmost-plugin]";
    if (!this.settings.authToken) return;
    await this.ensureSync();
    const s = this._sync!.spaceForFile(folder.path, this.settings.spaces);
    if (!s) {
      console.log(LOG, "folder create ignored (not in synced space):", folder.path);
      return;
    }
    try {
      const parentPageId = await this._sync!.ensureAncestorPages(
        folder.path + "/_dummy.md",
        s.folder,
        s.spaceId,
      );
      const id = await this._sync!.ensureFolderPage(folder.path, folder.name, s.spaceId, parentPageId);
      await this._sync!.save();
      console.log(LOG, "folder create → ensured page", id, "for", folder.path);
    } catch (e: any) {
      console.error(LOG, "folder create failed", e);
      new Notice(`Docmost: folder create failed — ${e.message ?? e}`);
    }
  }

  private async onVaultRenameFolder(folder: TFolder, oldPath: string): Promise<void> {
    const LOG = "[docmost-plugin]";
    if (!this.settings.authToken) return;
    await this.ensureSync();

    const result = this._sync!.renameFolder(oldPath, folder.path);
    console.log(LOG, "folder rename", oldPath, "→", folder.path, "result=", result);
    if (!result.folderRekeyed && result.descendants === 0) return;
    await this._sync!.save();

    const m = this._sync!.getMapping(folder.path);
    if (!m) return;
    try {
      const updated = await this.api().updatePageTitle(m.pageId, folder.name);
      this.ensureSocket()?.emitUpdateOne(m.spaceId, m.pageId, {
        title: folder.name,
        slugId: (updated as any)?.slugId,
        parentPageId: updated?.parentPageId ?? null,
        icon: updated?.icon ?? null,
      });
      new Notice(`Docmost: renamed folder page → "${folder.name}"`);
    } catch (e: any) {
      console.error(LOG, "folder rename remote failed", e);
      new Notice(`Docmost: folder rename failed — ${e.message ?? e}`);
    }
  }

  async onunload(): Promise<void> {
    await this.stopRealtime();
    this.teardownSocket();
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
    this.ensureSocket();
  }

  private ensureSocket(): DocmostSocket | null {
    if (!this.settings.authToken || !this.settings.serverUrl) return null;
    if (!this._socket) {
      this._socket = new DocmostSocket(this.settings.serverUrl, this.settings.authToken);
      this._socket.connect();
      if (this._sync) this._sync.setSocket(this._socket);
    }
    return this._socket;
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
      this._sync = new SyncEngine(this.app, this.api(), this.ensureSocket());
      await this._sync.load();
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
    const LOG = "[docmost-plugin]";
    if (!file || file.extension !== "md" || !this._collab) {
      console.log(LOG, "attachActive skipped: no md file or no collab");
      this._activeSession = null;
      this._activeFile = null;
      return;
    }
    await this.ensureSync();
    let m = this._sync!.getMapping(file.path);
    if (!m) {
      const s = this._sync!.spaceForFile(file.path, this.settings.spaces);
      if (!s) {
        console.log(LOG, "attachActive: not in any synced space folder:", file.path);
        new Notice("Docmost: this note is not inside any synced space folder.");
        this._activeSession = null;
        this._activeFile = null;
        return;
      }
      console.log(LOG, "attachActive: auto-creating remote page for", file.path, "in space", s.spaceName);
      new Notice(`Docmost: creating remote page for "${file.basename}" in "${s.spaceName}"…`);
      try {
        await this._sync!.pushFile(file, s.spaceId, s.folder);
        m = this._sync!.getMapping(file.path);
      } catch (e: any) {
        console.error(LOG, "auto-create failed for", file.path, e);
        new Notice(`Docmost: failed to create remote page — ${e.message ?? e}`);
        this._activeSession = null;
        this._activeFile = null;
        return;
      }
      if (!m) {
        console.error(LOG, "auto-create returned no mapping for", file.path);
        this._activeSession = null;
        this._activeFile = null;
        return;
      }
      new Notice(`Docmost: created remote page for "${file.basename}"`);
    }
    console.log(
      LOG,
      "attachActive: local path =", file.path,
      "| local basename =", file.basename,
      "| remote pageId =", m.pageId,
      "| remote documentName = page." + m.pageId,
      "(local folder/path is not sent to server — name is keyed off pageId only)",
    );
    const initialLocal = await this.app.vault.read(file);
    const filePath = file.path;
    const session = await this._collab.open(m.pageId, {
      onStatus: (s) => {
        console.log(LOG, filePath, "status →", s);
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
      console.error("[docmost]", e);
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
