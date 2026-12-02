import { App, FuzzySuggestModal, PluginSettingTab, Setting, Notice } from "obsidian";
import type DocmostPlugin from "../main";
import { Space, SpaceMapping } from "./types";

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
    return s.name;
  }
  onChooseItem(s: Space): void {
    this.onChoose(s);
  }
}

function sanitizeFolder(s: string): string {
  return s.replace(/[\\/:*?"<>|]/g, "-").trim() || "Untitled";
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

    new Setting(containerEl).setName("Email").addText((t) =>
      t.setValue(this.plugin.settings.email).onChange(async (v) => {
        this.plugin.settings.email = v.trim();
        await this.plugin.saveSettings();
      }),
    );

    new Setting(containerEl)
      .setName("Password")
      .setDesc("Used only to fetch an auth token. Stored locally.")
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

    containerEl.createEl("h3", { text: "Spaces" });
    containerEl.createEl("p", {
      text: "Each space syncs into its own vault folder. Toggle off to pause sync for that space.",
      cls: "setting-item-description",
    });

    new Setting(containerEl)
      .setName("Add space")
      .setDesc("Pick a Docmost space and bind it to a folder.")
      .addButton((b) =>
        b.setButtonText("Add space").onClick(async () => {
          try {
            const all = await this.plugin.api().listSpaces();
            const taken = new Set(this.plugin.settings.spaces.map((s) => s.spaceId));
            const available = all.filter((s) => !taken.has(s.id));
            if (!available.length) {
              new Notice("All spaces are already added");
              return;
            }
            new SpacePickerModal(this.app, available, async (s) => {
              const mapping: SpaceMapping = {
                spaceId: s.id,
                spaceName: s.name,
                folder: sanitizeFolder(s.name),
                enabled: true,
              };
              this.plugin.settings.spaces.push(mapping);
              await this.plugin.saveSettings();
              this.display();
              new Notice(`Docmost: pulling "${s.name}"…`);
              try {
                const n = await this.plugin.pullSpace(mapping.spaceId, mapping.folder);
                new Notice(`Docmost: pulled ${n} pages from "${s.name}"`);
              } catch (e: any) {
                new Notice(`Pull failed: ${e.message}`);
              }
            }).open();
          } catch (e: any) {
            new Notice(`Failed to list spaces: ${e.message}`);
          }
        }),
      );

    for (let i = 0; i < this.plugin.settings.spaces.length; i++) {
      this.renderSpaceRow(containerEl, i);
    }

    containerEl.createEl("h3", { text: "Realtime" });

    new Setting(containerEl)
      .setName("Realtime collaboration")
      .setDesc("Open a Hocuspocus WebSocket for the active mapped note.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.realtime).onChange(async (v) => {
          this.plugin.settings.realtime = v;
          await this.plugin.saveSettings();
          if (v) await this.plugin.startRealtime();
          else await this.plugin.stopRealtime();
        }),
      );

    new Setting(containerEl)
      .setName("Remote poll interval (seconds)")
      .setDesc(
        "How often to check enabled spaces for changes made by other users. Edits typed in the Docmost editor only reach Obsidian through this poll (or a live collab session). 0 disables polling.",
      )
      .addText((t) =>
        t
          .setPlaceholder("30")
          .setValue(String(this.plugin.settings.pollSeconds ?? 30))
          .onChange(async (v) => {
            const n = parseInt(v.trim(), 10);
            this.plugin.settings.pollSeconds = Number.isFinite(n) && n >= 0 ? n : 30;
            await this.plugin.saveSettings();
            this.plugin.startPolling();
          }),
      );

    containerEl.createEl("h3", { text: "Attachments" });

    new Setting(containerEl)
      .setName("Sync attachments and other files")
      .setDesc(
        "Download files referenced by Docmost pages, and upload files your notes link to (![[x.png]], [[file.pdf]], ![](x.png)) as native Docmost images/attachments.",
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.syncAttachments !== false).onChange(async (v) => {
          this.plugin.settings.syncAttachments = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Attachment folder")
      .setDesc("Downloaded attachments are stored in this subfolder of each space folder. It is never synced as a page.")
      .addText((t) =>
        t
          .setPlaceholder("_attachments")
          .setValue(this.plugin.settings.attachmentFolder ?? "_attachments")
          .onChange(async (v) => {
            this.plugin.settings.attachmentFolder = v.trim().replace(/^\/+|\/+$/g, "") || "_attachments";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Page for loose files")
      .setDesc(
        "A file dropped into a space folder that no note links to is attached to its folder's page; at the space root it goes to a page with this title.",
      )
      .addText((t) =>
        t
          .setPlaceholder("Files")
          .setValue(this.plugin.settings.unreferencedPageTitle ?? "Files")
          .onChange(async (v) => {
            this.plugin.settings.unreferencedPageTitle = v.trim() || "Files";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Display all names as "A"')
      .setDesc("Cosmetic only — files on disk keep their real names.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.displayAsA).onChange(async (v) => {
          this.plugin.settings.displayAsA = v;
          await this.plugin.saveSettings();
          this.plugin.applyDisplayAsA();
        }),
      );

    new Setting(containerEl)
      .setName("Use docmost page ID as filename")
      .setDesc(
        "Files on disk become {pageId}.md; the UI overlays the real title (or a faded 'Untitled' placeholder). Editing the inline title only updates the server title — the filename never changes.",
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.idAsFilename).onChange(async (v) => {
          this.plugin.settings.idAsFilename = v;
          await this.plugin.saveSettings();
          this.plugin.applyTitleOverlay();
        }),
      );

    containerEl.createEl("h3", { text: "Debug" });

    new Setting(containerEl)
      .setName("Test socket.io emit")
      .setDesc("Appends 'a' to the active note, pushes via REST, then emits an updateOne over /socket.io.")
      .addButton((b) =>
        b.setButtonText("Append 'a' + emit").onClick(async () => {
          try {
            await this.plugin.testSocketEmit();
          } catch (e: any) {
            new Notice(`Test failed: ${e.message ?? e}`);
          }
        }),
      );
  }

  private renderSpaceRow(containerEl: HTMLElement, index: number): void {
    const s = this.plugin.settings.spaces[index];
    const setting = new Setting(containerEl)
      .setName(s.spaceName || s.spaceId)
      .setDesc(`Space ID: ${s.spaceId}`);

    setting.addToggle((t) =>
      t
        .setTooltip("Enable sync for this space")
        .setValue(s.enabled)
        .onChange(async (v) => {
          this.plugin.settings.spaces[index].enabled = v;
          await this.plugin.saveSettings();
        }),
    );

    setting.addText((t) =>
      t
        .setPlaceholder("Folder")
        .setValue(s.folder)
        .onChange(async (v) => {
          this.plugin.settings.spaces[index].folder = v.trim() || sanitizeFolder(s.spaceName);
          await this.plugin.saveSettings();
        }),
    );

    setting.addButton((b) =>
      b
        .setIcon("download")
        .setTooltip("Pull this space now")
        .onClick(async () => {
          const cur = this.plugin.settings.spaces[index];
          new Notice(`Docmost: pulling "${cur.spaceName}"…`);
          try {
            const n = await this.plugin.pullSpace(cur.spaceId, cur.folder);
            new Notice(`Docmost: pulled ${n} pages`);
          } catch (e: any) {
            new Notice(`Pull failed: ${e.message}`);
          }
        }),
    );

    setting.addButton((b) =>
      b
        .setIcon("trash")
        .setTooltip("Remove space mapping (does not delete the folder)")
        .setWarning()
        .onClick(async () => {
          this.plugin.settings.spaces.splice(index, 1);
          await this.plugin.saveSettings();
          this.display();
        }),
    );
  }
}
