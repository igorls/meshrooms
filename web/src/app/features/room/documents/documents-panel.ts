import { Component, ElementRef, Injector, afterNextRender, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { foldVfsPath, normalizeVfsPath } from '@domain/browser/vfs/path';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import type { RoomVfsApi, VfsDocSummary, VfsRoomState } from '../../../data-plane/protocol.model';
import { RoomStore } from '../../../state/room/room-store';
import { Button } from '../../../ui/button/button';
import { CheckboxRow } from '../../../ui/checkbox-row/checkbox-row';
import { Field } from '../../../ui/field/field';
import { Icon } from '../../../ui/icon/icon';
import { Notice } from '../../../ui/notice/notice';
import { SidePanel } from '../../../ui/side-panel/side-panel';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { PaneCopy } from '../side-pane/shared/shared';
import { DocumentEditor } from './document-editor';
import { vfsProblem } from './documents-errors';

/** What the editor shows: a document of the room (by node id), or a new one not saved yet (by the name given). */
export type OpenDocument = { readonly nodeId: string } | { readonly newPath: string };

/**
 * The room's shared documents (Room VFS, `DataPlane.vfs`). Lists them, newest change first, creates one by name, and
 * opens one in the editor. Follows the room's documents as they change, the person's own and their peers' (agents
 * included). Where the data plane runs no engine, it says documents aren't available here.
 */
@Component({
  selector: 'mr-documents-panel',
  imports: [SidePanel, Button, Icon, Notice, Field, CheckboxRow, TimeAgo, DocumentEditor],
  templateUrl: './documents-panel.html',
  styleUrl: './documents-panel.css',
})
export class DocumentsPanel {
  private readonly plane = inject(DATA_PLANE);
  private readonly paneCopy = inject(PaneCopy);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  protected readonly t = this.paneCopy.text;

  readonly roomId = input.required<string>();
  readonly open = input<boolean>(true);
  /** For specs and previews: another engine than the data plane's. */
  readonly vfsOverride = input<RoomVfsApi | null>(null);

  readonly closed = output();

  protected readonly vfs = computed(() => this.vfsOverride() ?? this.plane.vfs ?? null);
  protected readonly state = signal<VfsRoomState>({ status: 'loading', epoch: 0 });
  protected readonly docs = signal<readonly VfsDocSummary[]>([]);
  protected readonly showDeleted = signal(false);
  protected readonly selected = signal<OpenDocument | null>(null);
  protected readonly creating = signal(false);
  protected readonly newName = signal('');
  protected readonly problem = signal<string | null>(null);

  protected readonly rows = computed(() => [...this.docs()].sort((a, b) => b.updatedAt - a.updatedAt));

  /** A member's name as the room shows it, `you` for this person. */
  protected readonly nameOf = (memberId: string): string => {
    const d = this.t().documents;
    if (memberId === this.roomStore?.memberId()) return d.you;
    return this.roomStore?.members().find(m => m.id === memberId)?.name ?? d.someone;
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
        });
      }
      shownRoom = roomId;
    });
    effect(onCleanup => {
      const vfs = this.vfs(), roomId = this.roomId();
      if (!vfs) return;
      untracked(() => { this.refresh(vfs, roomId); });
      onCleanup(vfs.changes(roomId, () => { this.refresh(vfs, roomId); }));
    });
    effect(() => {
      this.showDeleted();
      const vfs = untracked(() => this.vfs());
      if (vfs) untracked(() => { this.refresh(vfs, this.roomId()); });
    });
  }

  private refresh(vfs: RoomVfsApi, roomId: string): void {
    this.state.set(vfs.state(roomId));
    if (this.state().status !== 'ready') return;
    vfs.list(roomId, { includeDeleted: this.showDeleted() }).then(
      docs => {
        if (roomId !== this.roomId()) return;
        this.docs.set(docs);
        this.problem.set(null);
      },
      (error: unknown) => { this.problem.set(vfsProblem(error, this.t().documents, this.paneCopy)); }
    );
  }

  protected openDoc(nodeId: string): void {
    this.problem.set(null);
    this.selected.set({ nodeId });
  }

  protected startNew(): void {
    this.problem.set(null);
    this.newName.set('');
    this.creating.set(true);
    this.focusSoon('[data-documents-name]');
  }

  protected onNameInput(event: Event): void {
    this.newName.set((event.target as HTMLInputElement).value);
  }

  /** Opens the editor on a new name; the document exists once it is first saved. */
  protected create(event?: Event): void {
    event?.preventDefault();
    const path = this.newName().trim();
    if (!path) return;
    // A name that is already a document opens it, however it is spelled (the engine folds case and normalizes); the
    // editor creates only with `createOnly`, so one made meanwhile is never overwritten either.
    const folded = foldedPath(path);
    const existing = folded === undefined ? undefined : this.docs().find(d => !d.deleted && foldedPath(d.path) === folded);
    this.creating.set(false);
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

  /** Back to the list, at the document's row (or the New button). */
  protected back(nodeId: string | null): void {
    this.selected.set(null);
    const vfs = this.vfs();
    if (vfs) this.refresh(vfs, this.roomId());
    this.focusSoon(nodeId ? `[data-documents-row][data-node="${nodeId}"]` : '[data-documents-new]', '[data-documents-new]');
  }

  private focusSoon(selector: string, fallback?: string): void {
    afterNextRender(() => {
      const root = this.host.nativeElement;
      const target = root.querySelector<HTMLElement>(selector) ?? (fallback ? root.querySelector<HTMLElement>(fallback) : null);
      target?.focus({ preventScroll: true });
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
