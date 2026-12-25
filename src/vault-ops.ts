// Local vault events → server mutations. Extracted from main.ts behind a
// small host interface so the node test harness can drive the REAL handlers
// with a mock vault (tests/e2e-vault.ts).
//
// Naming rules in idAsFilename mode:
//   - mapped files are {pageId}.md, mapped pulled folders are {pageId}
//   - a manual rename (right-click) is a TITLE EDIT: push the new name as
//     the page title, then restore the on-disk name to the pageId form so
//     the overlay (which only engages when basename === pageId) keeps
//     rendering the live title.

import { App, Notice, TFile, TFolder, normalizePath } from "obsidian";
import { DocmostApi } from "./api";
import { DocmostSocket } from "./socket";
import { SyncEngine } from "./sync";
import { DocmostSettings, PageMapping } from "./types";

export interface VaultHost {
  app: App;
  settings: DocmostSettings;
  engine: SyncEngine;
  api: () => DocmostApi;
  socket: () => DocmostSocket | null;
  // Mark a path as plugin-written so vault events for it are ignored.
  suppress: (path: string) => void;
  noteFileRenamed?: (file: TFile, oldPath: string) => void;
  refreshOverlays?: () => void;
}

function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

function stripMd(name: string): string {
  return name.replace(/\.md$/, "");
}

export class VaultOps {
  constructor(private host: VaultHost) {}

  private get engine(): SyncEngine {
    return this.host.engine;
  }
  private get app(): App {
    return this.host.app;
  }

  private emitTitle(m: PageMapping, title: string, updated: any): void {
    this.host.socket()?.emitUpdateOne(m.spaceId, m.pageId, {
      title,
      slugId: updated?.slugId,
      parentPageId: updated?.parentPageId ?? null,
      icon: updated?.icon ?? null,
    });
  }

  private async pushTitle(m: PageMapping, title: string): Promise<void> {
    const updated = await this.host.api().updatePageTitle(m.pageId, title);
    for (const e of this.engine.findAllByPageId(m.pageId)) e.m.title = title;
    this.emitTitle(m, title, updated);
  }

  // A right-click rename in idAsFilename mode = title edit. Push the title,
  // then (if the old name was the normalized pageId form) rename the disk
  // entry back so the overlay stays active.
  private async retitleAndRestore(
    af: TFile | TFolder,
    m: PageMapping,
    oldBase: string,
    isFolder: boolean,
  ): Promise<void> {
    const newTitle = isFolder ? af.name : (af as TFile).basename;
    if (newTitle === m.pageId) return; // it's a restore echo or the id typed back
    try {
      await this.pushTitle(m, newTitle);
      new Notice(`Docmost: retitled → "${newTitle}"`);
    } catch (e: any) {
      if (isNetworkError(e)) {
        for (const x of this.engine.findAllByPageId(m.pageId)) x.m.title = newTitle;
        await this.engine.addPending({ op: "title", pageId: m.pageId, spaceId: m.spaceId, title: newTitle });
      } else new Notice(`Docmost: retitle failed — ${e?.message ?? e}`);
    }
    // Track where the file ends up so we can refresh its alias frontmatter
    // from the new title (so [[NewTitle]] resolves). Folders carry no alias.
    let finalPath = af.path;
    if (stripMd(oldBase) === m.pageId) {
      const dir = dirOf(af.path);
      const restore = normalizePath((dir ? dir + "/" : "") + m.pageId + (isFolder ? "" : ".md"));
      if (restore !== af.path && !this.app.vault.getAbstractFileByPath(restore)) {
        this.host.suppress(restore);
        if (isFolder) this.engine.renameFolder(af.path, restore);
        else this.engine.renameMapping(af.path, restore);
        try {
          await this.app.fileManager.renameFile(af, restore);
          finalPath = restore;
        } catch {
          if (isFolder) this.engine.renameFolder(restore, af.path);
          else this.engine.renameMapping(restore, af.path);
        }
      }
    }
    if (!isFolder) {
      const tf = this.app.vault.getAbstractFileByPath(finalPath);
      if (tf instanceof TFile) await this.engine.refreshAlias(tf, m).catch(() => {});
    }
    this.host.refreshOverlays?.();
  }

  // Keep the sibling entry (file {id}.md ↔ folder {id}) of a moved page
  // co-located, mirroring what applyRemoteMove does for remote moves.
  private async moveSibling(pageId: string, newDir: string, movedPath: string): Promise<void> {
    for (const e of this.engine.findAllByPageId(pageId)) {
      if (e.path === movedPath) continue;
      const isFolder = !e.path.endsWith(".md");
      const base = e.path.split("/").pop()!;
      const target = normalizePath((newDir ? newDir + "/" : "") + base);
      if (target === e.path || this.app.vault.getAbstractFileByPath(target)) continue;
      const af = this.app.vault.getAbstractFileByPath(e.path);
      if (!af) continue;
      this.host.suppress(target);
      if (isFolder) this.engine.renameFolder(e.path, target);
      else this.engine.renameMapping(e.path, target);
      try {
        await this.app.fileManager.renameFile(af, target);
      } catch {
        if (isFolder) this.engine.renameFolder(target, e.path);
        else this.engine.renameMapping(target, e.path);
      }
    }
  }

  // Trash the sibling entry of a deleted page (deleting a page server-side
  // also trashes its children, so the local subtree must go too).
  private async trashSibling(pageId: string, deletedPath: string): Promise<void> {
    for (const e of this.engine.findAllByPageId(pageId)) {
      if (e.path === deletedPath) continue;
      const af = this.app.vault.getAbstractFileByPath(e.path);
      if (e.path.endsWith(".md")) this.engine.removeMapping(e.path);
      else this.engine.removeSubtreeMappings(e.path);
      if (af) {
        this.host.suppress(e.path);
        try {
          await this.app.vault.trash(af, false);
        } catch {}
      }
    }
  }

  async onRenameFile(file: TFile, oldPath: string): Promise<void> {
    // Folder rename+restore replays child events whose paths net out to
    // no change (live TFile) or to a location that no longer exists
    // (event queued before the restore). Both are stale — touching them
    // would delete mappings or duplicate pages remotely.
    if (oldPath === file.path) return;
    if (!(this.app.vault.getAbstractFileByPath(file.path) instanceof TFile)) return;
    this.engine.renameMapping(oldPath, file.path);
    this.host.noteFileRenamed?.(file, oldPath);

    const m = this.engine.getMapping(file.path);
    const newSpace = this.engine.spaceForPath(file.path, this.host.settings.spaces);
    const oldDir = dirOf(oldPath);
    const oldParentStillExists =
      oldDir === "" || this.app.vault.getAbstractFileByPath(oldDir) instanceof TFolder;
    const isRipple = !!oldDir && !oldParentStillExists;
    const oldBase = oldPath.split("/").pop() ?? oldPath;
    const newBase = file.path.split("/").pop() ?? file.path;
    const baseChanged = oldBase !== newBase;

    if (isRipple) {
      // Parent folder was renamed/moved — our basename didn't change, the
      // tree change is handled by the folder's own event.
      if (m && newSpace && baseChanged && !this.host.settings.idAsFilename) {
        try {
          await this.pushTitle(m, file.basename);
        } catch {}
      }
      await this.engine.save();
      return;
    }

    if (!m) {
      if (newSpace) {
        try {
          await this.engine.pushFile(file, newSpace.spaceId, newSpace.folder);
          new Notice(`Docmost: created remote page for "${file.basename}"`);
        } catch (e: any) {
          new Notice(`Docmost: push failed — ${e.message ?? e}`);
        }
      }
      await this.engine.save();
      return;
    }

    if (!newSpace) {
      this.engine.removeMapping(file.path);
      await this.engine.save();
      try {
        await this.host.api().deletePage(m.pageId);
        this.host.socket()?.emitDeleteTreeNode(m.spaceId, {
          id: m.pageId,
          spaceId: m.spaceId,
          name: file.basename,
        });
        new Notice(`Docmost: trashed remote page "${file.basename}" (moved out of sync)`);
        await this.trashSibling(m.pageId, file.path);
        await this.engine.save();
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        if (isNetworkError(e)) await this.engine.addPending({ op: "delete", pageId: m.pageId, spaceId: m.spaceId, title: m.title });
        else if (!/-> 404\b/.test(msg)) {
          new Notice(`Docmost: remote trash failed — ${msg}`);
        }
      }
      return;
    }

    const newDir = dirOf(file.path);
    const moved = oldDir !== newDir;

    try {
      if (moved) {
        const newParentId = await this.engine.ensureAncestorPages(
          file.path,
          newSpace.folder,
          newSpace.spaceId,
        );
        if (newSpace.spaceId !== m.spaceId) {
          await this.host.api().movePageToSpace(m.pageId, newSpace.spaceId);
          m.spaceId = newSpace.spaceId;
          this.engine.setSubtreeSpace(m.pageId, newSpace.spaceId);
        }
        const position = await this.engine.computeEndPosition(newSpace.spaceId, newParentId);
        await this.host.api().movePage(m.pageId, position, newParentId);
        this.host.socket()?.emitMoveTreeNode(
          newSpace.spaceId,
          m.pageId,
          newParentId ?? "",
          null,
          0,
          position,
          { title: m.title ?? file.basename, parentPageId: newParentId },
        );
        await this.moveSibling(m.pageId, newDir, file.path);
      }
      if (baseChanged) {
        if (this.host.settings.idAsFilename) {
          await this.retitleAndRestore(file, m, oldBase, false);
        } else {
          await this.pushTitle(m, file.basename);
          new Notice(`Docmost: renamed → "${file.basename}"`);
        }
      }
      await this.engine.save();
      if (moved) {
        new Notice(`Docmost: moved → "${m.title || file.basename}"`);
      }
    } catch (e: any) {
      if (isNetworkError(e)) {
        if (moved) await this.engine.addPending({ op: "move", pageId: m.pageId, spaceId: m.spaceId });
        if (baseChanged && !this.host.settings.idAsFilename) {
          for (const x of this.engine.findAllByPageId(m.pageId)) x.m.title = file.basename;
          await this.engine.addPending({ op: "title", pageId: m.pageId, spaceId: m.spaceId, title: file.basename });
        }
      } else new Notice(`Docmost: rename/move failed — ${e.message ?? e}`);
    }
  }

  async onRenameFolder(folder: TFolder, oldPath: string): Promise<void> {
    if (oldPath === folder.path) return;
    if (!(this.app.vault.getAbstractFileByPath(folder.path) instanceof TFolder)) return;
    this.engine.renameFolder(oldPath, folder.path);
    await this.engine.save();
    if (this.engine.isAttachmentPath(folder.path) || this.engine.isAttachmentPath(oldPath)) return;

    const m = this.engine.getMapping(folder.path);
    const newSpace = this.engine.spaceForPath(folder.path, this.host.settings.spaces);

    if (!m) {
      if (newSpace && !isSpaceRoot(folder.path, newSpace.folder)) {
        try {
          const parentPageId = await this.engine.ensureAncestorPages(
            folder.path,
            newSpace.folder,
            newSpace.spaceId,
          );
          await this.engine.ensureFolderPage(folder.path, folder.name, newSpace.spaceId, parentPageId);
          await this.engine.save();
        } catch {}
      }
      return;
    }

    if (!newSpace) {
      const removed = this.engine.removeSubtreeMappings(folder.path);
      await this.engine.save();
      try {
        await this.host.api().deletePage(m.pageId);
        this.host.socket()?.emitDeleteTreeNode(m.spaceId, {
          id: m.pageId,
          spaceId: m.spaceId,
          name: folder.name,
        });
        new Notice(
          `Docmost: trashed folder "${folder.name}" (moved out; ${removed.length - 1} descendant mapping(s) cleared)`,
        );
        await this.trashSibling(m.pageId, folder.path);
        await this.engine.save();
      } catch {}
      return;
    }

    const oldDir = dirOf(oldPath);
    const newDir = dirOf(folder.path);
    const oldBase = oldPath.split("/").pop() ?? oldPath;
    const baseChanged = oldBase !== folder.name;
    const moved = oldDir !== newDir;
    const oldParentStillExists =
      oldDir === "" || this.app.vault.getAbstractFileByPath(oldDir) instanceof TFolder;
    const isRipple = !!oldDir && !oldParentStillExists;

    if (isRipple) {
      if (baseChanged && !this.host.settings.idAsFilename) {
        try {
          await this.pushTitle(m, folder.name);
          await this.engine.save();
        } catch {}
      }
      return;
    }

    try {
      if (moved) {
        const newParentId = await this.engine.ensureAncestorPages(
          folder.path,
          newSpace.folder,
          newSpace.spaceId,
        );
        if (newSpace.spaceId !== m.spaceId) {
          await this.host.api().movePageToSpace(m.pageId, newSpace.spaceId);
          m.spaceId = newSpace.spaceId;
          this.engine.setSubtreeSpace(m.pageId, newSpace.spaceId);
        }
        const position = await this.engine.computeEndPosition(newSpace.spaceId, newParentId);
        await this.host.api().movePage(m.pageId, position, newParentId);
        this.host.socket()?.emitMoveTreeNode(
          newSpace.spaceId,
          m.pageId,
          newParentId ?? "",
          null,
          0,
          position,
          { title: m.title ?? folder.name, parentPageId: newParentId },
        );
        await this.moveSibling(m.pageId, newDir, folder.path);
      }
      if (baseChanged) {
        if (this.host.settings.idAsFilename) {
          await this.retitleAndRestore(folder, m, oldBase, true);
        } else {
          await this.pushTitle(m, folder.name);
          new Notice(`Docmost: folder renamed → "${folder.name}"`);
        }
      }
      await this.engine.save();
      if (moved) {
        new Notice(`Docmost: folder moved → "${m.title || folder.name}"`);
      }
    } catch (e: any) {
      if (isNetworkError(e)) {
        if (moved) await this.engine.addPending({ op: "move", pageId: m.pageId, spaceId: m.spaceId });
      } else new Notice(`Docmost: folder rename/move failed — ${e.message ?? e}`);
    }
  }

  async onCreateFile(file: TFile): Promise<void> {
    if (this.engine.getMapping(file.path)) return;
    if (this.engine.isAttachmentPath(file.path)) return;
    const s = this.engine.spaceForFile(file.path, this.host.settings.spaces);
    if (!s) return;
    try {
      await this.engine.pushFile(file, s.spaceId, s.folder);
      new Notice(`Docmost: created remote page for "${file.basename}"`);
      this.host.refreshOverlays?.();
    } catch (e: any) {
      new Notice(`Docmost: create failed — ${e.message ?? e}`);
    }
  }

  async onCreateFolder(folder: TFolder): Promise<void> {
    if (this.engine.getMapping(folder.path)) return;
    // the managed attachments folder is storage, not a page
    if (this.engine.isAttachmentPath(folder.path)) return;
    const s = this.engine.spaceForFile(folder.path, this.host.settings.spaces);
    if (!s) return;
    // The space folder itself is the space, not a page in it.
    if (isSpaceRoot(folder.path, s.folder)) return;
    try {
      const parentPageId = await this.engine.ensureAncestorPages(folder.path, s.folder, s.spaceId);
      await this.engine.ensureFolderPage(folder.path, folder.name, s.spaceId, parentPageId);
      await this.engine.save();
    } catch (e: any) {
      new Notice(`Docmost: folder create failed — ${e.message ?? e}`);
    }
  }

  async onDeleteFile(path: string): Promise<void> {
    const m = this.engine.getMapping(path);
    if (!m) return;
    this.engine.removeMapping(path);
    await this.engine.save();
    const name = path.split("/").pop()?.replace(/\.md$/, "") ?? "";
    try {
      await this.host.api().deletePage(m.pageId);
      this.host.socket()?.emitDeleteTreeNode(m.spaceId, {
        id: m.pageId,
        spaceId: m.spaceId,
        name: m.title ?? name,
      });
      // server-side delete cascades to children → drop the local subtree too
      await this.trashSibling(m.pageId, path);
      await this.engine.save();
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/-> 404\b/.test(msg) || /not found/i.test(msg)) {
      } else if (isNetworkError(e)) {
        await this.engine.addPending({ op: "delete", pageId: m.pageId, spaceId: m.spaceId, title: m.title });
      } else {
        new Notice(`Docmost: delete failed — ${msg}`);
      }
    }
  }

  async onDeleteFolder(path: string): Promise<void> {
    const top = this.engine.getMapping(path);
    const removed = this.engine.removeSubtreeMappings(path);
    if (removed.length === 0) return;
    await this.engine.save();
    if (!top) return;
    try {
      await this.host.api().deletePage(top.pageId);
      this.host.socket()?.emitDeleteTreeNode(top.spaceId, {
        id: top.pageId,
        spaceId: top.spaceId,
        name: top.title ?? (path.split("/").pop() ?? ""),
      });
      await this.trashSibling(top.pageId, path);
      await this.engine.save();
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/-> 404\b/.test(msg) || /not found/i.test(msg)) {
      } else if (isNetworkError(e)) {
        await this.engine.addPending({ op: "delete", pageId: top.pageId, spaceId: top.spaceId, title: top.title });
      } else {
        new Notice(`Docmost: folder delete failed — ${msg}`);
      }
    }
  }

  // ---- non-markdown files (attachments) -----------------------------------
  //
  // Delegated to AttachmentManager; see src/attachments.ts for the rules.
  // Nothing here ever deletes server data.

  onCreateOther(file: TFile): void {
    this.engine.attachments?.onLocalCreate(file);
  }

  onRenameOther(file: TFile, oldPath: string): void {
    this.engine.attachments?.onLocalRename(file, oldPath);
  }

  onDeleteOther(path: string): void {
    this.engine.attachments?.onLocalDelete(path);
  }

  async onModifyOther(file: TFile): Promise<void> {
    await this.engine.attachments?.onLocalModify(file);
  }
}

function isSpaceRoot(path: string, spaceFolder: string): boolean {
  return normalizePath(path).replace(/\/+$/, "").toLowerCase() === normalizePath(spaceFolder).replace(/\/+$/, "").toLowerCase();
}

// No HTTP status (connection refused, DNS, timeout) or a 5xx/408/429:
// the server may take the operation later.
export function isNetworkError(e: any): boolean {
  const msg = String(e?.message ?? e);
  const m = msg.match(/-> (\d{3})\b/);
  if (!m) return true;
  const st = Number(m[1]);
  return st >= 500 || st === 408 || st === 429;
}
