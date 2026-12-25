export type Env = {
  DB: D1Database;
  ZEEE_DEV_AUTH?: string;
  AUTHZ_ISSUER?: string;
  AUTHZ_CLIENT_ID?: string;
  ZOO_SYNC_TOKEN_SHA256?: string;
  EMOJI_SERVICE_URL?: string;
  EMOJI_ACCOUNT_PROFILE_URL?: string;
  PUBLIC_ORIGIN?: string;
  /** Enable the migration-only POST /api/pages/:id/import-state endpoint. */
  ZEEE_MIGRATION_IMPORT?: string;
};

export type PageSort = 'updated' | 'created' | 'title';

export type SessionUser = {
  id: string;
  username: string;
  displayName: string;
};

export type LinkTarget = {
  id: string;
  title: string;
  updatedAt: number;
  aliases: string[];
};

export type PageNavigation = {
  id: string;
  title: string;
  updatedAt: number;
};

export type PageSlice<T> = {
  items: T[];
  nextCursor: string | null;
  limit: number;
  total?: number;
};

export type PaginationOptions = {
  cursor?: string | null;
  limit?: number;
};

export type PageSummary = {
  id: string;
  title: string;
  createdAt: number;
  createdByName: string;
  updatedBy: string | null;
  updatedByName: string;
  excerpt: string;
  updatedAt: number;
};

export type PageRecord = PageSummary & {
  markdown: string;
  createdBy: string;
};

export type DeletedPageSummary = PageSummary & {
  deletedAt: number;
};

export type RevisionRecord = {
  id: string;
  pageId: string;
  version: number;
  markdown: string;
  authorId: string | null;
  authorName: string | null;
  manual: number;
  createdAt: number;
};

export type SearchResult = {
  updatedBy: string | null;
  updatedByName: string;
  id: string;
  title: string;
  excerpt: string;
  updatedAt: number;
};
