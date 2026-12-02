export interface SpaceMapping {
  spaceId: string;
  spaceName: string;
  folder: string;
  enabled: boolean;
}

export interface DocmostSettings {
  serverUrl: string;
  email: string;
  password: string;
  authToken: string;
  spaces: SpaceMapping[];
  realtime: boolean;
  displayAsA: boolean;
  // When on, files on disk are named {pageId}.md and the UI overlays the
  // real title (or "Untitled" as a placeholder for empty titles).
  idAsFilename: boolean;
  // How often to poll /pages/recent per enabled space for changes made by
  // other users (Yjs edits produce no socket event). 0 disables polling.
  pollSeconds: number;
  // Attachments / non-markdown files (src/attachments.ts).
  syncAttachments: boolean;
  // Downloaded attachments land in "<spaceFolder>/<attachmentFolder>".
  attachmentFolder: string;
  // Title of the per-space root page that collects files dropped at the
  // space root that no note references.
  unreferencedPageTitle: string;
  // Grace period before a newly created non-md file counts as
  // "unreferenced" (Obsidian creates a pasted image BEFORE it inserts the
  // link into the note).
  unreferencedDelayMs: number;
}

export const DEFAULT_SETTINGS: DocmostSettings = {
  serverUrl: "",
  email: "",
  password: "",
  authToken: "",
  spaces: [],
  realtime: false,
  displayAsA: false,
  idAsFilename: false,
  pollSeconds: 30,
  syncAttachments: true,
  attachmentFolder: "_attachments",
  unreferencedPageTitle: "Files",
  unreferencedDelayMs: 4000,
};

export interface Space {
  id: string;
  name: string;
  slug?: string;
}

export interface Page {
  id: string;
  slugId?: string;
  title: string;
  icon?: string | null;
  parentPageId?: string | null;
  spaceId: string;
  content?: unknown;
  updatedAt?: string;
  createdAt?: string;
}

export interface PageMapping {
  pageId: string;
  spaceId: string;
  remoteUpdatedAt?: string;
  lastSyncedHash?: string;
  // Server-side title; the on-disk filename is the pageId when
  // idAsFilename is on, so this is the only authoritative source for
  // what to render in the UI.
  title?: string;
  // Docmost page slug, needed to build a complete page-mention node
  // ({ entityId, slugId, label }) when a [[Title]] link is pushed.
  slugId?: string;
}

export type Mapping = Record<string, PageMapping>;

// One server-side copy of a local file. Docmost attachments belong to a
// page, so the same local file referenced from two spaces gets two copies.
export interface AttachmentRemote {
  attachmentId: string;
  pageId?: string;
  spaceId?: string;
  fileName: string;
  mimeType?: string;
  fileSize?: number;
}

export interface AttachmentRecord {
  remotes: AttachmentRemote[];
  // The local file was deleted by the user. The record is kept so notes
  // that still reference it keep pointing at the server copy.
  deleted?: boolean;
}

export interface AttachmentState {
  // keyed by vault path of the local file
  files: Record<string, AttachmentRecord>;
  // spaceId -> pageId of the "Files" page holding unreferenced root files
  filesPages: Record<string, string>;
  // attachmentId -> Docmost node type it was seen as (image, attachment,
  // pdf, video, audio), so a pull/push round trip keeps the node type even
  // where the file extension would suggest another (e.g. a .pdf attachment).
  nodeTypes?: Record<string, string>;
}
