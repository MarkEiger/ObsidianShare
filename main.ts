import { Notice, Plugin, TFile, debounce } from "obsidian";
import { DocmostApi } from "./src/api";
import { CollabClient, CollabSession, deriveCollabUrl } from "./src/collab";
import { SyncEngine, hash } from "./src/sync";
import { DocmostSettingsTab } from "./src/settings";
import { DEFAULT_SETTINGS, DocmostSettings } from "./src/types";

export default class DocmostPlugin extends Plugin {
  settings!: DocmostSettings;
  private _api: DocmostApi | null = null;
  private _sync: SyncEngine | null = null;
  private _collab: CollabClient | null = null;
  private _activeSession: CollabSession | null = null;
  private _activeFile: TFile | null = null;
  private _suppressEditorSync = false;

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
          const { pushed, pulled } = await this._sync!.syncAll(
            this.settings.defaultSpaceId,
          );
          new Notice(`Docmost: pushed ${pushed}, pulled ${pulled}`);
        }),
    });

    this.addCommand({
      id: "docmost-pull-space",
      name: "Docmost: Pull entire default space",
      callback: () =>
        this.guard(async () => {
          await this.ensureSync();
          if (!this.settings.defaultSpaceId)
            throw new Error("Set a default space ID in settings");
          const n = await this._sync!.pullSpace(this.settings.defaultSpaceId);
          new Notice(`Docmost: pulled ${n} pages`);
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
          if (!this.settings.defaultSpaceId)
            throw new Error("Set a default space ID in settings");
          await this._sync!.pushFile(file, this.settings.defaultSpaceId);
          new Notice(`Docmost: pushed ${file.basename}`);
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
      this.app.vault.on("modify", (f) => {
        if (!(f instanceof TFile)) return;
        if (f !== this._activeFile) {
          console.log("[docmost-plugin] modify ignored (not active):", f.path);
          return;
        }
        if (!this._activeSession) {
          console.log("[docmost-plugin] modify ignored (no session):", f.path);
          return;
        }
        if (this._suppressEditorSync) {
          console.log("[docmost-plugin] modify suppressed (remote write):", f.path);
          return;
        }
        this.pushLocalToCollab(f);
      }),
    );

    if (this.settings.realtime) {
      this.app.workspace.onLayoutReady(() => this.startRealtime());
    }
  }

  async onunload(): Promise<void> {
    await this.stopRealtime();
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
  }

  async pullSpace(spaceId: string): Promise<number> {
    await this.ensureSync();
    return this._sync!.pullSpace(spaceId);
  }

  private async ensureSync(): Promise<void> {
    if (!this.settings.authToken) throw new Error("Sign in to Docmost first");
    if (!this._sync) {
      this._sync = new SyncEngine(this.app, this.api(), this.settings.syncFolder);
      await this._sync.load();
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
    const m = this._sync!.getMapping(file.path);
    if (!m) {
      console.log(LOG, "attachActive: no mapping for", file.path, "- realtime requires a mapped page");
      new Notice("Docmost: this note is not mapped to a page. Push it first.");
      this._activeSession = null;
      this._activeFile = null;
      return;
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
      onRemoteMarkdown: async (md) => {
        console.log(LOG, "remote→local", filePath, "len=", md.length);
        const target = this.app.vault.getAbstractFileByPath(filePath);
        if (!(target instanceof TFile)) {
          console.warn(LOG, "no target file found in vault for", filePath);
          return;
        }
        const current = await this.app.vault.read(target);
        if (current === md) {
          console.log(LOG, "skipping write — vault matches remote");
          return;
        }
        this._suppressEditorSync = true;
        try {
          await this.app.vault.modify(target, md);
          console.log(LOG, "vault.modify OK len=", md.length);
        } finally {
          setTimeout(() => (this._suppressEditorSync = false), 50);
        }
      },
    });
    this._activeSession = session;
    this._activeFile = file;
    session.seedIfEmpty(initialLocal);
  }

  private pushLocalToCollab = debounce(
    async (file: TFile) => {
      const LOG = "[docmost-plugin]";
      if (!this._activeSession) {
        console.log(LOG, "pushLocal: no active session");
        return;
      }
      const content = await this.app.vault.read(file);
      console.log(LOG, "local→remote", file.path, "len=", content.length);
      this._activeSession.setMarkdown(content);
    },
    250,
    true,
  );

  private async guard(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e: any) {
      console.error("[docmost]", e);
      new Notice(`Docmost: ${e.message ?? e}`);
    }
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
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
