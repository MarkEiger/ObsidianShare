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
}

export const DEFAULT_SETTINGS: DocmostSettings = {
  serverUrl: "",
  email: "",
  password: "",
  authToken: "",
  spaces: [],
  realtime: false,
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
}

export type Mapping = Record<string, PageMapping>;
