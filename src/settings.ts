import { App, FuzzySuggestModal, PluginSettingTab, Setting, Notice } from "obsidian";
import type DocmostPlugin from "../main";
import { Space } from "./types";

class SpacePickerModal extends FuzzySuggestModal<Space> {
  constructor(
    app: App,
    private spaces: Space[],
    private onChoose: (space: Space) => void,
  ) {
    super(app);
    this.setPlaceholder("Select a Docmost space");
  }
  getItems(): Space[] {
    return this.spaces;
  }
  getItemText(s: Space): string {
    return `${s.name}  (${s.id})`;
  }
  onChooseItem(s: Space): void {
    this.onChoose(s);
  }
}

export class DocmostSettingsTab extends PluginSettingTab {
  constructor(app: App, private plugin: DocmostPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Docmost Sync" });

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Root URL of your Docmost server (e.g. https://docs.example.com)")
      .addText((t) =>
        t
          .setPlaceholder("https://docs.example.com")
          .setValue(this.plugin.settings.serverUrl)
          .onChange(async (v) => {
            this.plugin.settings.serverUrl = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Email")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.email)
          .onChange(async (v) => {
            this.plugin.settings.email = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Password")
      .setDesc("Only used to fetch an auth token. Stored locally.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(this.plugin.settings.password).onChange(async (v) => {
          this.plugin.settings.password = v;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Login")
      .setDesc("Sign in and store the auth token.")
      .addButton((b) =>
        b.setButtonText("Login").onClick(async () => {
          try {
            await this.plugin.login();
            new Notice("Docmost: logged in");
            this.display();
          } catch (e: any) {
            new Notice(`Docmost login failed: ${e.message}`);
          }
        }),
      );

    new Setting(containerEl)
      .setName("Auth token")
      .setDesc(this.plugin.settings.authToken ? "Token stored." : "Not signed in.")
      .addButton((b) =>
        b.setButtonText("Clear").onClick(async () => {
          this.plugin.settings.authToken = "";
          await this.plugin.saveSettings();
          this.display();
        }),
      );

    new Setting(containerEl)
      .setName("Default space")
      .setDesc(
        this.plugin.settings.defaultSpaceName
          ? `Current: ${this.plugin.settings.defaultSpaceName}`
          : "No space selected. Pick one to start syncing.",
      )
      .addButton((b) =>
        b.setButtonText("Pick space").onClick(async () => {
          try {
            const spaces = await this.plugin.api().listSpaces();
            if (!spaces.length) {
              new Notice("No spaces found");
              return;
            }
            new SpacePickerModal(this.app, spaces, async (s) => {
              this.plugin.settings.defaultSpaceId = s.id;
              this.plugin.settings.defaultSpaceName = s.name;
              await this.plugin.saveSettings();
              this.display();
              new Notice(`Docmost: pulling "${s.name}"…`);
              try {
                const n = await this.plugin.pullSpace(s.id);
                new Notice(`Docmost: pulled ${n} pages from "${s.name}"`);
              } catch (e: any) {
                new Notice(`Pull failed: ${e.message}`);
              }
            }).open();
          } catch (e: any) {
            new Notice(`Failed: ${e.message}`);
          }
        }),
      );

    new Setting(containerEl)
      .setName("Sync folder")
      .setDesc("Vault folder where Docmost pages are written.")
      .addText((t) =>
        t.setValue(this.plugin.settings.syncFolder).onChange(async (v) => {
          this.plugin.settings.syncFolder = v.trim() || "Docmost";
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Realtime collaboration")
      .setDesc("Open a Hocuspocus WebSocket for the active note.")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.realtime)
          .onChange(async (v) => {
            this.plugin.settings.realtime = v;
            await this.plugin.saveSettings();
            if (v) await this.plugin.startRealtime();
            else await this.plugin.stopRealtime();
          }),
      );
  }
}
