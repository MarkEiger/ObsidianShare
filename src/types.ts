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
}

export type Mapping = Record<string, PageMapping>;
