import type { Doc } from './types.js';
export interface PageLinkReference {
    pageId: string;
    blockId: string;
    kind: 'block' | 'inline';
    /** Plain-text context snippet from the linking block. */
    snippet: string;
    title?: string;
    icon?: string;
}
export interface BacklinkItem {
    sourceDocId: string;
    sourceTitle: string;
    sourceIcon?: string;
    blockId: string;
    kind: 'block' | 'inline';
    snippet: string;
}
export interface BacklinkOptions {
    /** Include links where a document references itself. Defaults to `false`. */
    includeSelf?: boolean;
}
export interface PageTreeInput {
    id: string;
    title: string;
    icon?: string;
    parentId?: string | null;
    favorite?: boolean;
    order?: number;
    updatedAt?: number;
    /** Epoch ms timestamp when moved to Trash; omitted or null means active. */
    deletedAt?: number | null;
}
export interface PageTreeNode {
    id: string;
    title: string;
    icon?: string;
    parentId: string | null;
    favorite: boolean;
    order?: number;
    updatedAt: number;
    depth: number;
    children: PageTreeNode[];
}
export interface PageSearchHit {
    docId: string;
    title: string;
    icon?: string;
    matchType: 'title' | 'block';
    blockId?: string;
    snippet?: string;
    score: number;
}
/**
 * Extract all outgoing page links from a document — including `page` blocks,
 * inline `marks.page` chips, `#page-<id>` links, and rich-text cells inside
 * tables and databases.
 */
export declare function extractPageLinks(doc: Doc): PageLinkReference[];
/**
 * Build a map from target `pageId` to incoming backlinks across all workspace
 * documents. Multiple links from the same `(sourceDocId, blockId)` to the same
 * target page are deduplicated into one entry.
 */
export declare function buildBacklinkIndex(docs: readonly Doc[], options?: BacklinkOptions): Map<string, BacklinkItem[]>;
/** Return incoming backlinks pointing to `targetPageId`. */
export declare function getBacklinks(docs: readonly Doc[], targetPageId: string, options?: BacklinkOptions): BacklinkItem[];
/** Return `true` when a page record has been soft-deleted into Trash. */
export declare function isTrashedPage(page: Pick<PageTreeInput, 'deletedAt'>): boolean;
/**
 * Build a cycle-safe hierarchical page tree from flat page records.
 * Missing parents and cyclic parent pointers are promoted to root so every
 * page appears exactly once.
 */
export declare function buildPageTree(pages: readonly PageTreeInput[]): PageTreeNode[];
/** Pre-order depth-first flattening of a page tree. */
export declare function flattenPageTree(tree: readonly PageTreeNode[]): PageTreeNode[];
/** Return the cycle-safe ancestor path from root down to `pageId` (inclusive). */
export declare function getPageBreadcrumbs(pages: readonly PageTreeInput[], pageId: string): PageTreeInput[];
/** Return the set of all descendant page IDs below `pageId` (excluding `pageId` itself). */
export declare function getPageDescendantIds(pages: readonly PageTreeInput[], pageId: string): Set<string>;
/**
 * Check whether `pageId` can be moved under `newParentId` (`null` for root)
 * without creating a self-loop or ancestor cycle.
 */
export declare function canReparentPage(pages: readonly PageTreeInput[], pageId: string, newParentId: string | null): boolean;
/**
 * Partition page records into active and trashed lists.
 * Trashed pages are sorted most recently deleted first.
 */
export declare function partitionTrashedPages<T extends PageTreeInput>(pages: readonly T[]): {
    active: T[];
    trashed: T[];
};
/**
 * Collect `pageId` and all of its active descendant IDs to soft-delete together.
 * Already-trashed descendants are left untouched so their original deletion
 * timestamp is preserved.
 */
export declare function collectTrashTargetIds(pages: readonly PageTreeInput[], pageId: string): Set<string>;
/**
 * Resolve a safe `parentId` when restoring `pageId` from Trash.
 * Keeps the original parent if it exists and is currently active; otherwise
 * promotes the restored page to workspace root (`null`).
 */
export declare function resolveRestoreParentId(pages: readonly PageTreeInput[], pageId: string): string | null;
/**
 * Collect `pageId` and its trashed descendants that should be restored together.
 * By default, only descendants deleted at or after `pageId.deletedAt` are
 * included so children previously trashed on their own stay in Trash.
 */
export declare function collectRestoreTargetIds(pages: readonly PageTreeInput[], pageId: string, options?: {
    includeAllDescendants?: boolean;
}): Set<string>;
/**
 * Search workspace documents across titles and block body text.
 * Title matches rank ahead of body matches; an empty query lists all docs.
 */
export declare function searchWorkspacePages(docs: readonly Doc[], query: string): PageSearchHit[];
