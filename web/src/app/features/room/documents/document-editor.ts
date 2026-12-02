import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { RoomVfsApi, VfsDiffResult, VfsHistoryEntry } from '../../../data-plane/protocol.model';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Button } from '../../../ui/button/button';
import { HistoryRail } from '../../../ui/history-rail/history-rail';
import { Icon } from '../../../ui/icon/icon';
import { Notice } from '../../../ui/notice/notice';
import { LayoutState } from '../../../platform/layout-state';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { PaneCopy } from '../side-pane/shared/shared';
import type { OpenDocument } from './documents-panel';
import { vfsCode, vfsProblem } from './documents-errors';
import { DocumentDiff } from './document-diff';
import { docPathParts } from './documents-path';
import { DocWriter, type Caret, type WriterMode } from './doc-writer';
import { isMarkdownPath } from './markdown-commands';

/** What is open: the head as last read (or nothing yet for a new document), and the person's draft of it. */
type Loaded = {
  readonly nodeId: string | null;
  readonly path: string;
  readonly rev: string | null;
  readonly text: string;
  readonly deleted: boolean;
  readonly large: boolean;
};

/**
 * One shared document: its text to edit and save, with the room's other edits in view. A save names the revision the
 * person edited (`baseRev`), so another's change in between is never overwritten unseen: the editor says who changed it
 * and offers their version or saving over it. A change arriving while there's no draft just shows; one arriving while
 * the person types never replaces their text. A new document is created with `createOnly`, so a name that exists
 * (however it is spelled) is never overwritten. History lists the document's edits; one can be compared with the
 * current text or restored (a new commit, so nothing is lost).
 */
@Component({
  selector: 'mr-document-editor',
  imports: [Avatar, Button, DocumentDiff, DocWriter, HistoryRail, Icon, NgTemplateOutlet, Notice, TimeAgo],
  // Escape in the wide sheet brings it back to the panel: the panel around it must not hear it and close too.
  host: { '(keydown.escape)': 'wide() && $event.stopPropagation()' },
  templateUrl: './document-editor.html',
  styleUrl: './document-editor.css',
})
export class DocumentEditor {
  private readonly paneCopy = inject(PaneCopy);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly layout = inject(LayoutState);
  protected readonly t = this.paneCopy.text;

  readonly roomId = input.required<string>();
  readonly vfs = input.required<RoomVfsApi | null>();
  readonly doc = input.required<OpenDocument>();
  readonly nameOf = input.required<(memberId: string) => string>();
  readonly memberOf = input.required<(memberId: string) => MemberView>();

  /** Leaving the document (the person confirmed losing a draft, if there was one); its node id, once it has one. */
  readonly back = output<string | null>();
  /** A new document's first save: it has a node id now. */
  readonly created = output<string>();

  protected readonly loaded = signal<Loaded | null>(null);
  protected readonly draft = signal('');
  protected readonly saving = signal(false);
  protected readonly savedOnce = signal(false);
  protected readonly problem = signal<string | null>(null);
  /** Who changed the document under the person's draft, once a save was refused or their change arrived. */
  protected readonly conflictBy = signal<string | null>(null);
  protected readonly confirmLeave = signal(false);
  protected readonly historyOpen = signal(false);
  protected readonly history = signal<readonly VfsHistoryEntry[]>([]);
  protected readonly comparing = signal<{ readonly entry: VfsHistoryEntry; readonly diff: VfsDiffResult } | null>(null);
  /** Open over the room instead of in the panel; how the text shows (kept from one document to the next). */
  protected readonly wide = signal(false);
  protected readonly mode = signal<WriterMode>('write');
  /** Where the caret was, so it stays put while the document moves between the panel and wide. */
  protected caret: Caret | null = null;
  protected readonly canWiden = computed(() => !this.layout.viewportCompact());
  protected readonly markdown = computed(() => isMarkdownPath(this.loaded()?.path ?? ''));

  private readonly writer = viewChild(DocWriter);
  private readonly sheet = viewChild<ElementRef<HTMLDialogElement>>('sheet');

  protected readonly dirty = computed(() => {
    const loaded = this.loaded();
    return !!loaded && this.draft() !== loaded.text;
  });
  protected readonly isNew = computed(() => this.loaded()?.nodeId === null);
  protected readonly parts = computed(() => docPathParts(this.loaded()?.path ?? ''));
  /** Where the text stands, for the chip beside Save. */
  protected readonly status = computed<'new' | 'dirty' | 'saved' | 'idle'>(() =>
    this.isNew() ? 'new' : this.dirty() ? 'dirty' : this.savedOnce() ? 'saved' : 'idle'
  );
  /** The document's edits: deletes and restores are tree commits, which keep the text and its revision. */
  protected readonly edits = computed(() => this.history().filter(entry => entry.scope === 'doc'));

  /** Only the latest read applies: an older one landing late changes nothing. */
  private reads = 0;
  /** Who changed the document while a save was on its way: the head is read again once it lands. */
  private changedDuringSave: string | null = null;

  constructor() {
    // Wide is a modal sheet over the room: the page shows in the top layer, and Escape brings it back to the panel.
    effect(() => {
      const sheet = this.sheet()?.nativeElement;
      if (!sheet || sheet.open) return;
      // `showModal` puts it in the top layer; where a DOM has no dialogs (tests), it still shows.
      if (typeof sheet.showModal === 'function') sheet.showModal();
      else sheet.setAttribute('open', '');
    });
    // A phone has no room for wide: it goes back to the panel, which is the screen there.
    effect(() => {
      if (!this.canWiden()) untracked(() => { this.wide.set(false); });
    });
    effect(() => {
      const doc = this.doc();
      untracked(() => { void this.load(doc); });
    });
    effect(onCleanup => {
      const vfs = this.vfs(), roomId = this.roomId();
      if (!vfs) return;
      onCleanup(vfs.changes(roomId, event => {
        const loaded = this.loaded();
        if (!loaded?.nodeId || event.nodeId !== loaded.nodeId || event.source === 'self') return;
        const who = this.nameOf()(event.authorMemberId ?? '');
        this.comparing.set(null);
        if (this.saving()) this.changedDuringSave = who;
        else void this.follow(loaded.nodeId, who);
        if (this.historyOpen()) void this.loadHistory();
      }));
    });
  }

  private async load(doc: OpenDocument): Promise<void> {
    // The first save of a new document names it: it is already open.
    if ('nodeId' in doc && doc.nodeId === this.loaded()?.nodeId) return;
    this.problem.set(null);
    this.conflictBy.set(null);
    this.confirmLeave.set(false);
    this.comparing.set(null);
    this.historyOpen.set(false);
    this.caret = null;
    if ('newPath' in doc) {
      this.loaded.set({ nodeId: null, path: doc.newPath, rev: null, text: '', deleted: false, large: false });
      this.draft.set('');
    } else {
      await this.read(doc.nodeId, 'replace');
    }
    this.focusText();
  }

  /**
   * Reads the head. `replace`: the draft becomes it (opening the document, their version, a restore). `follow`: only
   * while the person hasn't typed since the read began; otherwise their draft stays on the revision they edited, and
   * the change is named instead.
   */
  private async read(nodeId: string, mode: 'replace' | 'follow' | 'keep', changedBy?: string): Promise<void> {
    const vfs = this.vfs(), roomId = this.roomId();
    if (!vfs) return;
    const read = ++this.reads, draftBefore = this.draft();
    try {
      const doc = await vfs.read(roomId, nodeId);
      if (read !== this.reads || roomId !== this.roomId()) return;
      if (mode === 'follow' && this.draft() !== draftBefore) {
        this.conflictBy.set(changedBy ?? this.t().documents.someone);
        return;
      }
      this.loaded.set({ nodeId: doc.nodeId, path: doc.path, rev: doc.rev, text: doc.text, deleted: doc.deleted, large: doc.overSoftLimit });
      if (mode !== 'keep') this.draft.set(doc.text);
    } catch (error) {
      if (read === this.reads) this.problem.set(vfsProblem(error, this.t().documents, this.paneCopy));
    }
  }

  /** Another member's change: shown at once without a draft, named over one. */
  private async follow(nodeId: string, who: string): Promise<void> {
    if (this.dirty()) {
      this.conflictBy.set(who);
      return;
    }
    await this.read(nodeId, 'follow', who);
  }

  /** The head again, replacing the draft (their version). */
  protected async reload(): Promise<void> {
    const nodeId = this.loaded()?.nodeId;
    if (!nodeId) return;
    this.conflictBy.set(null);
    await this.read(nodeId, 'replace');
  }

  protected onEdited(text: string): void {
    this.draft.set(text);
    this.savedOnce.set(false);
    this.confirmLeave.set(false);
  }

  /** Ctrl+S or ⌘S: saves when there's something to save. */
  protected saveShortcut(): void {
    if (this.loaded()?.deleted || this.saving() || (!this.dirty() && !this.isNew())) return;
    void this.save();
  }

  /** Between the panel and wide: the page is drawn again in its new place, with the caret where it was. */
  protected setWide(wide: boolean): void {
    if (wide === this.wide()) return;
    this.caret ??= { start: 0, end: 0 };
    this.wide.set(wide);
  }

  /** Saves the draft over the revision it was edited from; `over` saves over whatever is there now. */
  protected async save(over = false): Promise<void> {
    const vfs = this.vfs(), loaded = this.loaded(), roomId = this.roomId();
    if (!vfs || !loaded || this.saving()) return;
    this.saving.set(true);
    this.problem.set(null);
    this.changedDuringSave = null;
    const text = this.draft();
    try {
      let baseRev = loaded.rev ?? undefined;
      if (over && loaded.nodeId) baseRev = (await vfs.read(roomId, loaded.nodeId)).rev;
      const saved = await vfs.write(roomId, loaded.nodeId ?? loaded.path, text, loaded.nodeId ? (baseRev ? { baseRev } : {}) : { createOnly: true });
      if (roomId !== this.roomId()) return;
      this.loaded.set({ ...loaded, nodeId: saved.nodeId, path: saved.path, rev: saved.rev, text, large: saved.overSoftLimit });
      this.conflictBy.set(null);
      this.comparing.set(null);
      this.savedOnce.set(true);
      if (!loaded.nodeId) this.created.emit(saved.nodeId);
      // Another member's change merged in while this one was on its way: show the head, unless the person typed on.
      const changedBy = this.takeChangedDuringSave();
      if (changedBy) await this.read(saved.nodeId, 'follow', changedBy);
      if (this.historyOpen()) void this.loadHistory();
    } catch (error) {
      if (vfsCode(error) === 'VFS_CONFLICT') this.conflictBy.set(this.conflictBy() ?? this.changedDuringSave ?? this.t().documents.someone);
      else this.problem.set(vfsProblem(error, this.t().documents, this.paneCopy));
    } finally {
      this.saving.set(false);
      this.changedDuringSave = null;
    }
  }

  /** Who changed the document while the last save was on its way (a call: a change event sets it meanwhile). */
  private takeChangedDuringSave(): string | null {
    const who = this.changedDuringSave;
    this.changedDuringSave = null;
    return who;
  }

  /** Back to the list; with a draft, only once the person confirms losing it. */
  protected leave(confirmed = false): void {
    if (this.dirty() && !confirmed) {
      this.confirmLeave.set(true);
      return;
    }
    this.back.emit(this.loaded()?.nodeId ?? null);
  }

  protected async toggleHistory(): Promise<void> {
    this.comparing.set(null);
    this.historyOpen.update(open => !open);
    if (this.historyOpen()) await this.loadHistory();
  }

  private async loadHistory(): Promise<void> {
    const vfs = this.vfs(), nodeId = this.loaded()?.nodeId, roomId = this.roomId();
    if (!vfs || !nodeId) return;
    try {
      const history = await vfs.history(roomId, nodeId);
      if (roomId === this.roomId() && nodeId === this.loaded()?.nodeId) this.history.set(history);
    } catch (error) {
      this.problem.set(vfsProblem(error, this.t().documents, this.paneCopy));
    }
  }

  protected async compare(entry: VfsHistoryEntry): Promise<void> {
    const vfs = this.vfs(), nodeId = this.loaded()?.nodeId;
    if (!vfs || !nodeId) return;
    if (this.comparing()?.entry.commitId === entry.commitId) {
      this.comparing.set(null);
      return;
    }
    try {
      this.comparing.set({ entry, diff: await vfs.diff(this.roomId(), nodeId, entry.rev) });
    } catch (error) {
      this.problem.set(vfsProblem(error, this.t().documents, this.paneCopy));
    }
  }

  /** Back to that version, as a new commit (only without a draft: the buttons say so). */
  protected async restoreVersion(entry: VfsHistoryEntry): Promise<void> {
    const vfs = this.vfs(), loaded = this.loaded();
    if (!vfs || !loaded?.nodeId || this.dirty()) return;
    try {
      await vfs.revert(this.roomId(), loaded.nodeId, entry.commitId, loaded.rev ? { baseRev: loaded.rev } : {});
      this.comparing.set(null);
      this.conflictBy.set(null);
      await this.read(loaded.nodeId, 'replace');
      await this.loadHistory();
    } catch (error) {
      if (vfsCode(error) === 'VFS_CONFLICT') this.conflictBy.set(this.t().documents.someone);
      else this.problem.set(vfsProblem(error, this.t().documents, this.paneCopy));
    }
  }

  /** Deletes the document (only without a draft); it can be restored, here or from the list. */
  protected async remove(): Promise<void> {
    const vfs = this.vfs(), loaded = this.loaded();
    if (!vfs || !loaded?.nodeId || this.dirty()) return;
    try {
      await vfs.remove(this.roomId(), loaded.nodeId);
      this.comparing.set(null);
      await this.read(loaded.nodeId, 'keep');
    } catch (error) {
      this.problem.set(vfsProblem(error, this.t().documents, this.paneCopy));
    }
  }

  protected async restoreDoc(): Promise<void> {
    const vfs = this.vfs(), loaded = this.loaded();
    if (!vfs || !loaded?.nodeId) return;
    try {
      await vfs.restore(this.roomId(), loaded.nodeId);
      await this.read(loaded.nodeId, 'replace');
      this.focusText();
    } catch (error) {
      this.problem.set(vfsProblem(error, this.t().documents, this.paneCopy));
    }
  }

  /** What a history entry says besides who and when: a restore, or the author's message. */
  protected entryNote(entry: VfsHistoryEntry): string | null {
    return entry.revertsCommit ? this.t().documents.revertedEntry : entry.message ?? null;
  }

  protected format(template: string, params: Record<string, string | number>): string {
    return this.paneCopy.format(template, params);
  }

  /** The text, once it shows: opening a document puts the person in it. */
  private focusText(): void {
    afterNextRender(() => {
      this.writer()?.focus();
    }, { injector: this.injector });
  }
}
