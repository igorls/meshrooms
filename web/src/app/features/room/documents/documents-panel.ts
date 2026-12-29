import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, Injector, afterNextRender, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { foldVfsPath, normalizeVfsPath } from '@domain/browser/vfs/path';
import { DeferError } from '../../../boot/defer-error';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import type { RoomVfsApi, VfsDocSummary, VfsRoomState } from '../../../data-plane/protocol.model';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { FilesStore } from '../../../state/room/files-store';
import { RoomStore } from '../../../state/room/room-store';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Button } from '../../../ui/button/button';
import { CheckboxRow } from '../../../ui/checkbox-row/checkbox-row';
import { Field } from '../../../ui/field/field';
import { Icon } from '../../../ui/icon/icon';
import { Notice } from '../../../ui/notice/notice';
import { SegmentedToggle, type SegmentedToggleOption } from '../../../ui/segmented-toggle/segmented-toggle';
import { SidePanel } from '../../../ui/side-panel/side-panel';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { PaneCopy, toMemberView } from '../side-pane/shared/shared';
import { DocumentEditor } from './document-editor';
import { DocumentsEmpty } from './documents-empty';
import { vfsProblem } from './documents-errors';
import { SharedFiles } from './shared-files';
import { WorkNav } from '../side-pane/work-nav';
import { WorkspaceNotShared } from '../workspace/workspace-not-shared';
import { defaultDocumentPath, docPathParts } from './documents-path';
import {
  AUTO_COLLAPSE_THRESHOLD,
  ancestorFolderPaths,
  buildDisplayTree,
  buildDocTree,
  collectAllFolderPaths,
  filterDocuments,
  findFolderNode,
  folderBreadcrumbs,
  splitPathHighlightSegments,
  type DisplayTree,
  type PathHighlightSegments,
} from './documents-tree';

/** What the editor shows: a document of the room (by node id), or a new one not saved yet (by the name given). */
export type OpenDocument = { readonly nodeId: string } | { readonly newPath: string };

/** How the document list is organized when not actively filtering by search. */
export type DocumentsViewMode = 'folders' | 'recent';

/**
 * The room's Files: its shared documents (Room VFS, `DataPlane.vfs`), then what was shared in the chat and the room's
 * repositories (SharedFiles). Organizes the documents as a collapsible folder tree or a
 * newest-first recent list, filters instantaneously by name or folder path, supports breadcrumb folder scoping,
 * creates documents by name, and opens them in the editor.
 */
@Component({
  selector: 'mr-documents-panel',
  imports: [
    NgTemplateOutlet,
    SidePanel,
    Avatar,
    Button,
    Icon,
    Notice,
    Field,
    CheckboxRow,
    SegmentedToggle,
    TimeAgo,
    DocumentEditor,
    DocumentsEmpty,
    DeferError,
    SharedFiles,
    WorkNav,
    WorkspaceNotShared,
  ],
  templateUrl: './documents-panel.html',
  styleUrl: './documents-panel.css',
})
export class DocumentsPanel {
  private readonly plane = inject(DATA_PLANE);
  private readonly paneCopy = inject(PaneCopy);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  private readonly filesStore = inject(FilesStore, { optional: true });
  protected readonly sidePanel = inject(SidePanelStore);

  protected readonly t = this.paneCopy.text;
  /** One document fills the panel. */
  protected readonly editing = computed(() => !!this.selected() && !!this.vfs() && !this.notShared());
  /** There is something to search: a document, or a file sent in the chat. */
  protected readonly searchable = computed(
    () => this.rows().length > 0 || (this.filesStore?.sharedFiles().length ?? 0) > 0
  );

  readonly roomId = input.required<string>();
  readonly open = input<boolean>(true);
  readonly requestedDocument = input<{roomId:string;nodeId:string} | null>(null);
  readonly requestHandled = output();
  /** For specs and previews: another engine than the data plane's. */
  readonly vfsOverride = input<RoomVfsApi | null>(null);
  /** The room's members' pictures, by member id, for the editors' avatars. */
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});

  readonly closed = output();
  /** A shared file's message, to show in the conversation. */
  readonly showMessage = output<string>();

  protected readonly vfs = computed(() => this.vfsOverride() ?? this.plane.vfs ?? null);
  /**
   * The room's documents are not shared with this device yet (history for newcomers off): the panel says so and asks
   * nothing of the documents, which stay closed on this device until the host shares them.
   */
  protected readonly notShared = computed(() => !!this.roomStore?.trust().noWorkspace);
  protected readonly state = signal<VfsRoomState>({ status: 'loading', epoch: 0 });
  protected readonly docs = signal<readonly VfsDocSummary[]>([]);
  protected readonly showDeleted = signal(false);
  protected readonly selected = signal<OpenDocument | null>(null);
  protected readonly creating = signal(false);
  protected readonly newName = signal('');
  protected readonly problem = signal<string | null>(null);

  /** User-chosen view mode; when null, defaults to Folders if any doc is in a folder, else Recent. */
  private readonly viewModeOverride = signal<DocumentsViewMode | null>(null);
  protected readonly searchQuery = signal('');
  protected readonly expandedFolders = signal<ReadonlySet<string>>(new Set());
  protected readonly focusedFolder = signal<string | null>(null);

  protected readonly rows = computed(() => [...this.docs()].sort((a, b) => b.updatedAt - a.updatedAt));
  protected readonly tree = computed(() => buildDocTree(this.docs()));
  protected readonly viewMode = computed<DocumentsViewMode>(
    () => this.viewModeOverride() ?? (this.tree().hasFolders ? 'folders' : 'recent')
  );
  protected readonly viewModeOptions = computed<readonly SegmentedToggleOption<DocumentsViewMode>[]>(() => {
    const nav = this.t().documents.nav;
    return [
      { value: 'folders', label: nav.folders },
      { value: 'recent', label: nav.recent },
    ];
  });
  protected readonly trimmedQuery = computed(() => this.searchQuery().trim());
  protected readonly isSearching = computed(() => this.trimmedQuery().length > 0);
  protected readonly searchMatches = computed(() =>
    this.isSearching() ? filterDocuments(this.docs(), this.trimmedQuery()) : []
  );
  protected readonly breadcrumbs = computed(() => {
    const folder = this.focusedFolder();
    return folder ? folderBreadcrumbs(folder) : [];
  });
  protected readonly displayTree = computed<DisplayTree<VfsDocSummary>>(() => {
    const folder = this.focusedFolder();
    if (folder) {
      const node = findFolderNode(this.tree(), folder);
      return node ? buildDisplayTree(node) : { folders: [], files: [] };
    }
    return buildDisplayTree(this.tree());
  });
  protected readonly displayTreeEmpty = computed(
    () => this.displayTree().folders.length === 0 && this.displayTree().files.length === 0
  );
  protected readonly canCreate = computed(() => {
    const trimmed = this.newName().trim();
    return trimmed.length > 0 && !trimmed.endsWith('/');
  });

  /** Documents someone else just changed or made: their rows light up for a moment. */
  protected readonly fresh = signal<ReadonlySet<string>>(new Set());
  /** The kind & tone the new name will have (defaulting to .md when no extension is typed). */
  protected readonly newParts = computed(() => docPathParts(defaultDocumentPath(this.newName())));
  protected readonly parts = docPathParts;
  /** The list as last shown, to tell what changed since; null until the room's list first arrives. */
  private lastSeen: ReadonlyMap<string, number> | null = null;
  /** Whether default folder expansion has been applied for the current room's non-empty document set. */
  private hasInitializedExpansion = false;
  /** Path of the most recently opened/created document, so returning reveals its folder even before refresh finishes. */
  private lastOpenedPath: string | null = null;
  /** Node id awaiting reveal after an async refresh completes on return from the editor. */
  private pendingRevealNodeId: string | null = null;

  /** A member's name as the room shows it, `you` for this person. */
  protected readonly nameOf = (memberId: string): string => {
    const d = this.t().documents;
    if (memberId === this.roomStore?.memberId()) return d.you;
    return this.roomStore?.members().find(m => m.id === memberId)?.name ?? d.someone;
  };

  /** A member as their avatar shows them. */
  protected readonly memberOf = (memberId: string): MemberView => {
    const member = this.roomStore?.members().find(m => m.id === memberId);
    const urls = this.avatarUrls();
    const url = Object.prototype.hasOwnProperty.call(urls, memberId) ? urls[memberId] : undefined;
    return toMemberView(member ?? { id: memberId, name: this.t().documents.someone }, this.t().documents.someone, url);
  };

  constructor() {
    // Another room (the room page stays, its room changes): nothing of this one's carries over.
    let shownRoom: string | undefined;
    effect(() => {
      const roomId = this.roomId();
      if (shownRoom !== undefined && shownRoom !== roomId) {
        untracked(() => {
          this.selected.set(null);
          this.creating.set(false);
          this.docs.set([]);
          this.problem.set(null);
          this.fresh.set(new Set());
          this.searchQuery.set('');
          this.focusedFolder.set(null);
          this.viewModeOverride.set(null);
          this.expandedFolders.set(new Set());
          this.lastSeen = null;
          this.hasInitializedExpansion = false;
          this.lastOpenedPath = null;
          this.pendingRevealNodeId = null;
        });
      }
      shownRoom = roomId;
    });
    effect(onCleanup => {
      const vfs = this.vfs(), roomId = this.roomId();
      if (!vfs || this.notShared()) return;
      untracked(() => { this.refresh(vfs, roomId); });
      onCleanup(vfs.changes(roomId, () => { this.refresh(vfs, roomId); }));
    });
    effect(() => {
      const doc = this.requestedDocument();
      if (!doc || !this.open()) return;
      if (doc.roomId === this.roomId() && !this.notShared()) untracked(() => { this.openDoc(doc.nodeId); });
      this.requestHandled.emit();
    });
    // Whether the host has confirmed this device comes with the room's status, not as a document event: read the
    // documents' state again when it changes.
    let wasWaiting: boolean | undefined;
    effect(() => {
      const waiting = this.roomStore?.trust().waiting ?? false;
      const changed = wasWaiting !== undefined && waiting !== wasWaiting;
      wasWaiting = waiting;
      const vfs = untracked(() => this.vfs());
      if (changed && vfs && !untracked(() => this.notShared())) untracked(() => { this.refresh(vfs, this.roomId()); });
    });
    effect(() => {
      this.showDeleted();
      const vfs = untracked(() => this.vfs());
      if (vfs && !untracked(() => this.notShared())) untracked(() => { this.refresh(vfs, this.roomId()); });
    });
  }

  private refresh(vfs: RoomVfsApi, roomId: string): void {
    this.state.set(vfs.state(roomId));
    if (this.state().status !== 'ready') return;
    vfs.list(roomId, { includeDeleted: this.showDeleted() }).then(
      docs => {
        if (roomId !== this.roomId()) return;
        this.markFresh(docs);
        this.docs.set(docs);
        this.problem.set(null);
        if (!this.hasInitializedExpansion && docs.length > 0) {
          this.hasInitializedExpansion = true;
          if (docs.length <= AUTO_COLLAPSE_THRESHOLD) {
            this.expandedFolders.set(collectAllFolderPaths(buildDocTree(docs)));
          }
        }
        if (this.pendingRevealNodeId) {
          const revealId = this.pendingRevealNodeId;
          const found = docs.find(doc => doc.nodeId === revealId);
          if (found) {
            this.pendingRevealNodeId = null;
            this.revealDocPath(found.path);
            if (!this.selected()) {
              this.focusSoon(`[data-documents-row][data-node="${revealId}"]`, '[data-documents-new]');
            }
          }
        }
      },
      (error: unknown) => { this.problem.set(vfsProblem(error, this.t().documents, this.paneCopy)); }
    );
  }

  /** Rows another member changed or made since the list was last shown (never on its first showing). */
  private markFresh(docs: readonly VfsDocSummary[]): void {
    const seen = this.lastSeen;
    this.lastSeen = new Map(docs.map(doc => [doc.nodeId, doc.updatedAt]));
    if (!seen) return;
    const me = this.roomStore?.memberId();
    const changed = docs.filter(doc => !doc.deleted && doc.updatedBy !== me && (seen.get(doc.nodeId) ?? -1) < doc.updatedAt);
    if (changed.length === 0) return;
    this.fresh.set(new Set([...this.fresh(), ...changed.map(doc => doc.nodeId)]));
  }

  /** A row's highlight has played out: it settles. */
  protected onRowAnimationEnd(event: AnimationEvent, nodeId: string): void {
    if (!event.animationName.endsWith('mr-documents-fresh') || !this.fresh().has(nodeId)) return;
    const next = new Set(this.fresh());
    next.delete(nodeId);
    this.fresh.set(next);
  }

  protected setViewMode(mode: DocumentsViewMode): void {
    this.viewModeOverride.set(mode);
  }

  protected onSearchInput(event: Event): void {
    this.searchQuery.set((event.target as HTMLInputElement).value);
  }

  protected onSearchEscape(event: Event): void {
    if (this.searchQuery().length === 0) return;
    event.stopPropagation();
    this.searchQuery.set('');
  }

  protected clearSearch(): void {
    this.searchQuery.set('');
    this.focusSoon('[data-documents-search]');
  }

  protected isFolderExpanded(folderPath: string): boolean {
    return this.expandedFolders().has(folderPath);
  }

  protected toggleFolder(folderPath: string): void {
    this.hasInitializedExpansion = true;
    const next = new Set(this.expandedFolders());
    if (next.has(folderPath)) {
      next.delete(folderPath);
    } else {
      next.add(folderPath);
    }
    this.expandedFolders.set(next);
  }

  protected focusFolder(folderPath: string | null): void {
    const previous = this.focusedFolder();
    this.focusedFolder.set(folderPath);
    if (folderPath) {
      this.viewModeOverride.set('folders');
      this.hasInitializedExpansion = true;
      const next = new Set(this.expandedFolders());
      for (const ancestor of ancestorFolderPaths(folderPath, true)) {
        next.add(ancestor);
      }
      this.expandedFolders.set(next);
      this.focusSoon('[data-documents-crumb-current]', '[data-documents-folder], [data-documents-row], [data-documents-search]');
      return;
    }
    this.focusAfterRootReturn(previous);
  }

  protected pathHighlight(path: string): PathHighlightSegments {
    return splitPathHighlightSegments(path, this.trimmedQuery());
  }

  protected folderCountLabel(count: number): string {
    return this.paneCopy.plural(this.t().documents.nav.folderCount, count, { n: count });
  }

  protected focusFolderLabel(path: string): string {
    return this.paneCopy.format(this.t().documents.nav.focusFolder, { path });
  }

  protected searchEmptyTitle(): string {
    return this.paneCopy.format(this.t().documents.nav.searchEmptyTitle, { query: this.trimmedQuery() });
  }

  protected openDoc(nodeId: string): void {
    const existing = this.docs().find(d => d.nodeId === nodeId);
    if (existing) {
      this.lastOpenedPath = existing.path;
    }
    this.problem.set(null);
    this.selected.set({ nodeId });
  }

  protected startNew(): void {
    this.problem.set(null);
    const folder = this.focusedFolder();
    this.newName.set(folder ? `${folder}/` : '');
    this.creating.set(true);
    this.focusSoon('[data-documents-name]', undefined, true);
  }

  protected onNameInput(event: Event): void {
    this.newName.set((event.target as HTMLInputElement).value);
  }

  /** Opens the editor on a new name; the document exists once it is first saved. */
  protected create(event?: Event): void {
    event?.preventDefault();
    const raw = this.newName().trim();
    if (!raw || raw.endsWith('/')) return;
    // A name that is already a document opens it, however it is spelled (the engine folds case and normalizes); check
    // the exact typed path first so existing extensionless documents (e.g. `notes/standup`) open instead of becoming `.md`.
    const rawFolded = foldedPath(raw);
    const existingRaw = rawFolded === undefined ? undefined : this.docs().find(d => !d.deleted && foldedPath(d.path) === rawFolded);
    if (existingRaw) {
      this.creating.set(false);
      this.lastOpenedPath = existingRaw.path;
      this.selected.set({ nodeId: existingRaw.nodeId });
      return;
    }
    const path = defaultDocumentPath(raw);
    const folded = foldedPath(path);
    const existing = folded === undefined ? undefined : this.docs().find(d => !d.deleted && foldedPath(d.path) === folded);
    this.creating.set(false);
    this.lastOpenedPath = existing?.path ?? path;
    this.selected.set(existing ? { nodeId: existing.nodeId } : { newPath: path });
  }

  protected async restore(nodeId: string): Promise<void> {
    const vfs = this.vfs();
    if (!vfs) return;
    try {
      await vfs.restore(this.roomId(), nodeId);
    } catch (error) {
      this.problem.set(vfsProblem(error, this.t().documents, this.paneCopy));
    }
  }

  protected paneFormat(template: string, error: string): string {
    return this.paneCopy.format(template, { error });
  }

  /** Back to the list, revealing the document's folder and returning focus to its row (or the New button). */
  protected back(nodeId: string | null): void {
    this.selected.set(null);
    const existing = nodeId ? this.docs().find(d => d.nodeId === nodeId) : undefined;
    const path = existing?.path ?? this.lastOpenedPath;
    if (path) {
      this.revealDocPath(path);
    }
    this.pendingRevealNodeId = nodeId && !existing ? nodeId : null;
    const vfs = this.vfs();
    if (vfs) this.refresh(vfs, this.roomId());
    this.focusSoon(nodeId ? `[data-documents-row][data-node="${nodeId}"]` : '[data-documents-new]', '[data-documents-new]');
  }

  private revealDocPath(path: string): void {
    const ancestors = ancestorFolderPaths(path, false);
    if (ancestors.length > 0) {
      this.hasInitializedExpansion = true;
      const next = new Set(this.expandedFolders());
      for (const ancestor of ancestors) {
        next.add(ancestor);
      }
      this.expandedFolders.set(next);
    }
    const focused = this.focusedFolder();
    if (focused && path !== focused && !path.startsWith(`${focused}/`)) {
      this.focusedFolder.set(null);
    }
  }

  private focusAfterRootReturn(previousFolder: string | null): void {
    afterNextRender(() => {
      const root = this.host.nativeElement;
      const folders = [...root.querySelectorAll<HTMLElement>('[data-documents-folder]')];
      let target: HTMLElement | null = null;
      if (previousFolder) {
        target =
          folders.find(el => el.getAttribute('data-folder') === previousFolder) ??
          folders.find(el => {
            const p = el.getAttribute('data-folder');
            return !!p && (previousFolder.startsWith(`${p}/`) || p.startsWith(`${previousFolder}/`));
          }) ??
          null;
      }
      target ??= root.querySelector<HTMLElement>('[data-documents-folder], [data-documents-row], [data-documents-search], [data-documents-new]');
      target?.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  private focusSoon(selector: string, fallback?: string, caretAtEnd = false): void {
    afterNextRender(() => {
      const root = this.host.nativeElement;
      const target = root.querySelector<HTMLElement>(selector) ?? (fallback ? root.querySelector<HTMLElement>(fallback) : null);
      if (!target) return;
      target.focus({ preventScroll: true });
      if (caretAtEnd && target instanceof HTMLInputElement) {
        const end = target.value.length;
        target.setSelectionRange(end, end);
      }
    }, { injector: this.injector });
  }
}

function foldedPath(path: string): string | undefined {
  try {
    return foldVfsPath(normalizeVfsPath(path));
  } catch {
    return undefined;
  }
}
