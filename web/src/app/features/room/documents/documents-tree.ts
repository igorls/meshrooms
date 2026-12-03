/** Minimal document shape required to organize and search a room's document tree. */
export interface DocTreeItem {
  readonly nodeId: string;
  readonly path: string;
  readonly updatedAt: number;
  readonly deleted?: boolean;
}

/** A folder node in the canonical document hierarchy. */
export interface DocFolderNode<T extends DocTreeItem = DocTreeItem> {
  /** Canonical folder path without leading or trailing slash (e.g. `demos/live-dashboard`). */
  readonly path: string;
  /** Single segment name (e.g. `live-dashboard`). */
  readonly name: string;
  /** Zero-based nesting depth from the room root. */
  readonly depth: number;
  /** Direct child folders, sorted alphabetically. */
  readonly folders: readonly DocFolderNode<T>[];
  /** Direct documents in this folder, sorted alphabetically by filename. */
  readonly files: readonly T[];
  /** Recursive count of all documents inside this folder subtree. */
  readonly fileCount: number;
  /** Most recent `updatedAt` timestamp across all documents in this subtree. */
  readonly latestUpdatedAt: number;
}

/** Root of the document hierarchy. */
export interface DocTree<T extends DocTreeItem = DocTreeItem> {
  readonly folders: readonly DocFolderNode<T>[];
  readonly files: readonly T[];
  readonly totalFiles: number;
  readonly hasFolders: boolean;
}

/** Compacted folder node ready for nested `<ul>`/`<li>` disclosure-tree rendering. */
export interface DisplayFolderNode<T extends DocTreeItem = DocTreeItem> {
  /** Safe, unique DOM id for the controlled child `<ul>` (`aria-controls`). */
  readonly groupId: string;
  /** Canonical path of the leaf folder in this (possibly compacted) chain. */
  readonly path: string;
  /** Display label (single segment or compacted chain like `reviews/pr294/round2/probes`). */
  readonly label: string;
  /** Zero-based depth within the current rendered scope. */
  readonly depth: number;
  /** Indentation depth capped at `MAX_VISUAL_DEPTH`. */
  readonly visualDepth: number;
  /** Capped indentation depth for direct files and child folders inside this folder. */
  readonly childVisualDepth: number;
  /** Recursive count of all documents inside this folder subtree. */
  readonly fileCount: number;
  readonly latestUpdatedAt: number;
  readonly folders: readonly DisplayFolderNode<T>[];
  readonly files: readonly T[];
}

/** Nested display tree rooted at either the room root or a focused folder. */
export interface DisplayTree<T extends DocTreeItem = DocTreeItem> {
  readonly folders: readonly DisplayFolderNode<T>[];
  readonly files: readonly T[];
}

/** Flattened visible row for rendering or testing the collapsible folder tree. */
export type DocTreeRow<T extends DocTreeItem = DocTreeItem> =
  | {
      readonly kind: 'folder';
      readonly path: string;
      readonly label: string;
      readonly depth: number;
      readonly visualDepth: number;
      readonly fileCount: number;
      readonly latestUpdatedAt: number;
      readonly expanded: boolean;
    }
  | {
      readonly kind: 'file';
      readonly doc: T;
      readonly depth: number;
      readonly visualDepth: number;
    };

/** One clickable segment in a folder breadcrumb trail. */
export interface DocBreadcrumb {
  readonly label: string;
  readonly path: string;
}

/** One piece of text in a highlighted search match (safe to render without innerHTML). */
export interface HighlightSegment {
  readonly text: string;
  readonly match: boolean;
}

/** Highlight segments partitioned at the folder/filename boundary so cross-boundary matches highlight cleanly. */
export interface PathHighlightSegments {
  readonly folder: readonly HighlightSegment[];
  readonly name: readonly HighlightSegment[];
}

/** Maximum visual indentation level so deeply nested paths stay readable on narrow side panels. */
export const MAX_VISUAL_DEPTH = 4;

/** Rooms with more than this many documents start with folders collapsed for quick scanning. */
export const AUTO_COLLAPSE_THRESHOLD = 12;

const COMBINING_MARK = /\p{M}/u;

interface MutableFolder<T extends DocTreeItem> {
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly children: Map<string, MutableFolder<T>>;
  readonly files: T[];
}

function splitPathSegments(rawPath: string): string[] {
  const parts = rawPath.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part.length > 0) out.push(part);
  }
  return out;
}

function fileNameOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function normalizeForSearch(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

function compareNames(a: string, b: string): number {
  const natural = a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  if (natural !== 0) return natural;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareDocsByName<T extends DocTreeItem>(a: T, b: T): number {
  const byFile = compareNames(fileNameOf(a.path), fileNameOf(b.path));
  if (byFile !== 0) return byFile;
  const byPath = compareNames(a.path, b.path);
  if (byPath !== 0) return byPath;
  return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
}

function finalizeFolder<T extends DocTreeItem>(node: MutableFolder<T>): DocFolderNode<T> {
  const folders: DocFolderNode<T>[] = [];
  for (const child of node.children.values()) {
    folders.push(finalizeFolder(child));
  }
  folders.sort((a, b) => compareNames(a.name, b.name));

  const files = [...node.files].sort(compareDocsByName);
  let fileCount = files.length;
  let latestUpdatedAt = 0;
  for (const file of files) {
    if (file.updatedAt > latestUpdatedAt) latestUpdatedAt = file.updatedAt;
  }
  for (const folder of folders) {
    fileCount += folder.fileCount;
    if (folder.latestUpdatedAt > latestUpdatedAt) latestUpdatedAt = folder.latestUpdatedAt;
  }

  return {
    path: node.path,
    name: node.name,
    depth: node.depth,
    folders,
    files,
    fileCount,
    latestUpdatedAt,
  };
}

/**
 * Builds a deterministic, cycle-free, case-sensitive folder tree from canonical `/` document paths in O(n * depth).
 * Folders are sorted alphabetically; files within each folder are sorted alphabetically by filename.
 */
export function buildDocTree<T extends DocTreeItem>(docs: readonly T[]): DocTree<T> {
  const rootFolders = new Map<string, MutableFolder<T>>();
  const rootFiles: T[] = [];

  for (const doc of docs) {
    const segments = splitPathSegments(doc.path);
    if (segments.length <= 1) {
      rootFiles.push(doc);
      continue;
    }

    let level = rootFolders;
    let prefix = '';
    let target: MutableFolder<T> | undefined;

    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i] ?? '';
      prefix = prefix ? `${prefix}/${seg}` : seg;
      let folder = level.get(seg);
      if (!folder) {
        folder = {
          path: prefix,
          name: seg,
          depth: i,
          children: new Map(),
          files: [],
        };
        level.set(seg, folder);
      }
      target = folder;
      level = folder.children;
    }

    if (target) {
      target.files.push(doc);
    } else {
      rootFiles.push(doc);
    }
  }

  const folders: DocFolderNode<T>[] = [];
  for (const folder of rootFolders.values()) {
    folders.push(finalizeFolder(folder));
  }
  folders.sort((a, b) => compareNames(a.name, b.name));
  rootFiles.sort(compareDocsByName);

  return {
    folders,
    files: rootFiles,
    totalFiles: docs.length,
    hasFolders: folders.length > 0,
  };
}

/** Looks up a canonical folder node by its exact case-sensitive folder path, or `null` when absent. */
export function findFolderNode<T extends DocTreeItem>(tree: DocTree<T>, folderPath: string): DocFolderNode<T> | null {
  const segments = splitPathSegments(folderPath);
  if (segments.length === 0) return null;

  let currentList = tree.folders;
  let found: DocFolderNode<T> | null = null;
  for (const seg of segments) {
    const match = currentList.find(folder => folder.name === seg) ?? null;
    if (!match) return null;
    found = match;
    currentList = match.folders;
  }
  return found;
}

/** Collects every canonical folder path in the tree. */
export function collectAllFolderPaths<T extends DocTreeItem>(tree: DocTree<T>): ReadonlySet<string> {
  const paths = new Set<string>();
  const visit = (folders: readonly DocFolderNode<T>[]) => {
    for (const folder of folders) {
      paths.add(folder.path);
      visit(folder.folders);
    }
  };
  visit(tree.folders);
  return paths;
}

export interface FlattenTreeOptions {
  /** Merge single-child folder chains (e.g. `reviews/pr294/round2/probes`) into one row. Defaults to `true`. */
  readonly compactSingleChild?: boolean;
  /** Cap visual indentation depth so deep folders never crush filenames. Defaults to `MAX_VISUAL_DEPTH`. */
  readonly maxVisualDepth?: number;
}

/**
 * Builds a nested display tree (with single-child chain compacting, visual depth capping, and safe unique DOM group ids)
 * for accessible nested `<ul>`/`<li>` disclosure rendering.
 */
export function buildDisplayTree<T extends DocTreeItem>(
  scope: { readonly folders: readonly DocFolderNode<T>[]; readonly files: readonly T[] },
  options: FlattenTreeOptions = {}
): DisplayTree<T> {
  const compact = options.compactSingleChild ?? true;
  const maxDepth = options.maxVisualDepth ?? MAX_VISUAL_DEPTH;
  let seq = 0;

  const mapFolders = (folders: readonly DocFolderNode<T>[], depth: number): readonly DisplayFolderNode<T>[] => {
    const visualDepth = Math.min(depth, maxDepth);
    const childVisualDepth = Math.min(depth + 1, maxDepth);

    return folders.map(folder => {
      let node = folder;
      let label = folder.name;

      if (compact) {
        while (node.files.length === 0 && node.folders.length === 1) {
          const onlyChild = node.folders[0];
          node = onlyChild;
          label = `${label}/${onlyChild.name}`;
        }
      }

      seq += 1;
      return {
        groupId: `mr-docs-grp-${String(seq)}`,
        path: node.path,
        label,
        depth,
        visualDepth,
        childVisualDepth,
        fileCount: node.fileCount,
        latestUpdatedAt: node.latestUpdatedAt,
        folders: mapFolders(node.folders, depth + 1),
        files: node.files,
      };
    });
  };

  return {
    folders: mapFolders(scope.folders, 0),
    files: scope.files,
  };
}

/**
 * Flattens a tree (or focused folder subtree) into visible folder and file rows respecting `expanded`.
 */
export function flattenVisibleTree<T extends DocTreeItem>(
  scope: { readonly folders: readonly DocFolderNode<T>[]; readonly files: readonly T[] },
  expanded: ReadonlySet<string>,
  options: FlattenTreeOptions = {}
): readonly DocTreeRow<T>[] {
  const display = buildDisplayTree(scope, options);
  const maxDepth = options.maxVisualDepth ?? MAX_VISUAL_DEPTH;
  const rows: DocTreeRow<T>[] = [];

  const visit = (folders: readonly DisplayFolderNode<T>[], files: readonly T[], depth: number) => {
    const visualDepth = Math.min(depth, maxDepth);
    for (const folder of folders) {
      const isExpanded = expanded.has(folder.path);
      rows.push({
        kind: 'folder',
        path: folder.path,
        label: folder.label,
        depth,
        visualDepth,
        fileCount: folder.fileCount,
        latestUpdatedAt: folder.latestUpdatedAt,
        expanded: isExpanded,
      });
      if (isExpanded) {
        visit(folder.folders, folder.files, depth + 1);
      }
    }
    for (const doc of files) {
      rows.push({
        kind: 'file',
        doc,
        depth,
        visualDepth,
      });
    }
  };

  visit(display.folders, display.files, 0);
  return rows;
}

/**
 * Filters documents by NFC-normalized, case-insensitive substring match against filename or full path.
 * Filename matches rank ahead of folder-only matches, tie-broken by most recent update.
 */
export function filterDocuments<T extends DocTreeItem>(docs: readonly T[], query: string): readonly T[] {
  const needle = normalizeForSearch(query.trim());
  if (!needle) {
    return [...docs].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  const scored: { readonly doc: T; readonly rank: number }[] = [];
  for (const doc of docs) {
    const pathNorm = normalizeForSearch(doc.path);
    if (!pathNorm.includes(needle)) continue;
    const nameNorm = normalizeForSearch(fileNameOf(doc.path));
    let rank = 3;
    if (nameNorm === needle) {
      rank = 0;
    } else if (nameNorm.startsWith(needle)) {
      rank = 1;
    } else if (nameNorm.includes(needle)) {
      rank = 2;
    }
    scored.push({ doc, rank });
  }

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (b.doc.updatedAt !== a.doc.updatedAt) return b.doc.updatedAt - a.doc.updatedAt;
    return compareNames(a.doc.path, b.doc.path);
  });

  return scored.map(entry => entry.doc);
}

/** Returns every ancestor folder path from shallowest to deepest. */
export function ancestorFolderPaths(path: string, isFolder = false): readonly string[] {
  const segments = splitPathSegments(path);
  const limit = isFolder ? segments.length : segments.length - 1;
  if (limit <= 0) return [];
  const out: string[] = [];
  let acc = '';
  for (let i = 0; i < limit; i++) {
    const seg = segments[i] ?? '';
    acc = acc ? `${acc}/${seg}` : seg;
    out.push(acc);
  }
  return out;
}

/** Returns the parent folder path of a document (without trailing slash), or `""` for root-level files. */
export function parentFolderPath(docPath: string): string {
  const ancestors = ancestorFolderPaths(docPath, false);
  return ancestors[ancestors.length - 1] ?? '';
}

/** Builds clickable breadcrumb segments for a folder path (excluding the root "All documents" crumb). */
export function folderBreadcrumbs(folderPath: string): readonly DocBreadcrumb[] {
  const segments = splitPathSegments(folderPath);
  const out: DocBreadcrumb[] = [];
  let acc = '';
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg;
    out.push({ label: seg, path: acc });
  }
  return out;
}

interface TextSpan {
  readonly origStart: number;
  readonly origEnd: number;
  readonly normStart: number;
  readonly normEnd: number;
}

function buildNormalizedSpans(text: string): { readonly norm: string; readonly spans: readonly TextSpan[] } {
  const spans: TextSpan[] = [];
  let norm = '';
  let i = 0;

  while (i < text.length) {
    const start = i;
    const cp = text.codePointAt(i) ?? 0;
    i += cp > 0xffff ? 2 : 1;
    while (i < text.length) {
      const nextCp = text.codePointAt(i) ?? 0;
      const step = nextCp > 0xffff ? 2 : 1;
      if (!COMBINING_MARK.test(text.slice(i, i + step))) break;
      i += step;
    }
    const folded = normalizeForSearch(text.slice(start, i));
    const normStart = norm.length;
    norm += folded;
    spans.push({ origStart: start, origEnd: i, normStart, normEnd: norm.length });
  }

  return { norm, spans };
}

/**
 * Splits text into matched and unmatched segments for NFC-normalized, case-insensitive search highlighting.
 * Maps normalized indices back to original UTF-16 character clusters so length-changing lowercasing (e.g. `İ`)
 * and combining marks (NFD/NFC) always highlight the exact matching characters.
 */
export function splitHighlightSegments(text: string, query: string): readonly HighlightSegment[] {
  const needle = normalizeForSearch(query.trim());
  if (!needle || !text) {
    return text ? [{ text, match: false }] : [];
  }

  const { norm, spans } = buildNormalizedSpans(text);
  const ranges: { start: number; end: number }[] = [];
  let normCursor = 0;

  while (normCursor < norm.length) {
    const idx = norm.indexOf(needle, normCursor);
    if (idx < 0) break;
    const endIdx = idx + needle.length;

    let origStart = -1;
    let origEnd = -1;
    for (const span of spans) {
      if (span.normEnd <= idx) continue;
      if (span.normStart >= endIdx) break;
      if (origStart < 0) origStart = span.origStart;
      origEnd = span.origEnd;
    }

    if (origStart >= 0 && origEnd > origStart) {
      const prev = ranges.at(-1);
      if (prev && origStart <= prev.end) {
        prev.end = Math.max(prev.end, origEnd);
      } else {
        ranges.push({ start: origStart, end: origEnd });
      }
    }
    normCursor = endIdx;
  }

  if (ranges.length === 0) {
    return [{ text, match: false }];
  }

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      segments.push({ text: text.slice(cursor, range.start), match: false });
    }
    segments.push({ text: text.slice(range.start, range.end), match: true });
    cursor = range.end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }
  return segments;
}

/**
 * Highlights matches against the full document path and partitions the resulting segments cleanly into `folder`
 * (including trailing `/`) and `name`, so queries spanning the `/` boundary (e.g. `es/pl` in `notes/plan.md`)
 * highlight both the folder suffix and the filename prefix.
 */
export function splitPathHighlightSegments(path: string, query: string): PathHighlightSegments {
  const slash = path.lastIndexOf('/');
  const boundary = slash >= 0 ? slash + 1 : 0;
  const full = splitHighlightSegments(path, query);
  if (boundary === 0) {
    return { folder: [], name: full };
  }

  const folder: HighlightSegment[] = [];
  const name: HighlightSegment[] = [];
  let offset = 0;

  for (const seg of full) {
    const segEnd = offset + seg.text.length;
    if (segEnd <= boundary) {
      folder.push(seg);
    } else if (offset >= boundary) {
      name.push(seg);
    } else {
      const cut = boundary - offset;
      folder.push({ text: seg.text.slice(0, cut), match: seg.match });
      name.push({ text: seg.text.slice(cut), match: seg.match });
    }
    offset = segEnd;
  }

  return { folder, name };
}
