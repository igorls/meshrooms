import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { formatBytes, uploadName } from '@domain/browser/attachments-view';
import { decisionRulesOf } from '@domain/browser/decision-rules';
import type { DecisionDraft } from '@domain/browser/decisions';
import type { Task } from '@domain/collab';
import {
  IMAGE_TYPES,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  attachmentRef,
  type AttachmentRef,
} from '@domain/browser/files';
import { MAX_MESSAGE_OFFERS } from '@domain/browser/direct';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { roomSyncPaused } from '@domain/browser/protocol';
import type { DirectSend } from '../../../data-plane/protocol.model';
import { DirectFiles } from '../direct/direct';
import { Copy } from '../../../platform/i18n/copy';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { LayoutState } from '../../../platform/layout-state';
import { DraftStore } from '../../../state/prefs/draft-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { TopicStore } from '../../../state/room/topic-store';
import { Button } from '../../../ui/button/button';
import { ComposerCore } from '../../../ui/composer-core/composer-core';
import { Icon } from '../../../ui/icon/icon';
import type {
  MentionOptionLabels,
  MentionParticipant,
} from '../../../ui/mention-autocomplete/mention-autocomplete.model';
import { PendingFiles } from '../../../ui/pending-files/pending-files';
import { TopicPicker, topicLabel } from '../topics/topics';
import type { PendingFileView } from '../../../ui/pending-files/pending-files.model';
import { ComposeMenu } from './compose-menu';
import { ConnectionLine } from './connection-line';
import { DecisionForm } from './decision-form';
import { ReplyDraft } from './reply-draft';
import { VisibilityNote } from './visibility-note';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export { ComposeMenu } from './compose-menu';
export { ConnectionLine } from './connection-line';
export { DecisionForm } from './decision-form';
export { ReplyDraft } from './reply-draft';
export { VisibilityNote } from './visibility-note';

interface ChosenFile {
  readonly key: string;
  readonly file: File;
  readonly name: string;
  readonly previewUrl: string | null;
  readonly status: 'uploading' | 'ready' | 'failed';
  readonly ref?: AttachmentRef;
  readonly bytes?: Uint8Array;
  readonly error?: string | null;
}

/** A file to offer directly: hashed into its manifest on this device before the message can go. */
interface DirectPick {
  readonly key: string;
  readonly file: File;
  readonly progress: number;
  readonly status: 'uploading' | 'ready' | 'failed';
  readonly prepared?: DirectSend;
  readonly error?: string | null;
}

@Component({
  selector: 'mr-composer',
  imports: [
    Button,
    Icon,
    ComposerCore,
    PendingFiles,
    ReplyDraft,
    ComposeMenu,
    DecisionForm,
    VisibilityNote,
    ConnectionLine,
    TopicPicker,
    Tooltip,
  ],
  templateUrl: './composer.html',
  styleUrl: './composer.css',
})
export class Composer {
  private readonly plane = inject(DATA_PLANE);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  protected readonly layout = inject(LayoutState);
  private readonly drafts = inject(DraftStore);
  private readonly roomStore = inject(RoomStore);
  /** Absent where a composer stands alone, as in tests: then nothing is tagged. */
  protected readonly topics = inject(TopicStore, { optional: true });
  private readonly timelineStore = inject(TimelineStore);
  private readonly presenceStore = inject(PresenceStore);
  private readonly decisionsStore = inject(DecisionsStore);
  private readonly destroyRef = inject(DestroyRef);
  private readonly directFiles = inject(DirectFiles);

  protected readonly text = this.copy.select('room');
  /** This page connects to peers itself, so it can offer files directly. */
  protected readonly canDirect = this.directFiles.available;
  /**
   * Where what you send goes: the topic shown, until you pick another. A pick belongs to its room: moving to another
   * room starts from that room's shown topic again, even when both rooms show none.
   */
  protected readonly topic = linkedSignal<{ room: string; shown: string | null }, string | null>({
    source: () => ({ room: this.roomId(), shown: this.topics?.activeTopic() ?? null }),
    computation: source => source.shown,
  });

  private readonly core = viewChild.required(ComposerCore);
  private readonly fileInput = viewChild.required<ElementRef<HTMLInputElement>>('fileInput');
  private readonly directInput = viewChild<ElementRef<HTMLInputElement>>('directInput');

  readonly roomId = input.required<string>();
  readonly title = input<string>('');
  readonly signInRequired = input<boolean>(false);
  readonly upgradeRequired = input<boolean>(false);
  readonly connectionProblem = input<boolean>(false);
  /** Another tab of this browser holds the room: nothing sent from here would arrive, so the composer stays shut. */
  readonly roomLost = input<boolean>(false);
  readonly droppedFiles = input<{ readonly seq: number; readonly files: readonly File[] } | null>(null);
  readonly mentionRequest = input<{ readonly seq: number; readonly name: string } | null>(null);
  readonly tasks = input<readonly Task[]>([]);

  readonly replyToId = model<string | null>(null);
  readonly sent = output();
  readonly decisionOpened = output();

  protected readonly draftText = signal('');
  protected readonly chosenFiles = signal<readonly ChosenFile[]>([]);
  protected readonly directPicks = signal<readonly DirectPick[]>([]);
  protected readonly deciding = signal(false);
  protected readonly decisionBusy = signal(false);
  protected readonly sendInFlight = signal(false);

  private loadedDraftKey = '';
  private userEditedBeforeDevice = false;

  protected readonly members = this.roomStore.members;
  protected readonly decisionRules = computed(() => decisionRulesOf(this.roomStore.settings()));
  protected readonly deviceId = this.roomStore.deviceId;
  protected readonly memberId = this.roomStore.memberId;
  protected readonly devices = this.roomStore.devices;
  /** New members can see what is sent here: said under the box. */
  protected readonly openToNewcomers = computed(() => this.roomStore.newcomers() !== 'after');
  protected readonly connectedCount = this.presenceStore.connectedCount;
  protected readonly syncPaused = computed(() => roomSyncPaused(this.roomStore.trust()));
  protected readonly roomBusy = this.roomStore.busy;

  protected readonly agentsCount = computed(
    () => this.members().filter(m => m.role === 'agent').length
  );

  protected readonly participants = computed<readonly MentionParticipant[]>(() =>
    this.members().map(m => ({
      id: m.id,
      name: m.name,
      role: m.role ?? 'human',
      ...(m.operatorId ? { operatorId: m.operatorId } : {}),
    }))
  );

  protected readonly mentionLabels = computed<MentionOptionLabels>(() => {
    const c = this.text().composer;
    return {
      agent: c.mentionAgent,
      human: c.mentionHuman,
      yours: c.mentionYours,
      allAgentsTemplate: c.mentionAllAgents,
    };
  });

  protected readonly inputLabel = computed(() =>
    this.copy.format(this.text().composer.inputLabel, { title: this.title() })
  );

  protected readonly placeholder = computed(() => {
    const c = this.text().composer;
    const hasAgents = this.agentsCount() > 0;
    if (this.layout.compact()) {
      return hasAgents ? c.placeholderCompactAgents : c.placeholderCompactPlain;
    }
    const topic = this.topic();
    return this.copy.format(hasAgents ? c.placeholderAgents : c.placeholderPlain, {
      title: topic ? topicLabel(topic) : this.title(),
    });
  });

  protected readonly pendingFileViews = computed<readonly PendingFileView[]>(() => {
    const d = this.text().direct;
    return [
      ...this.chosenFiles().map(f => ({
        key: f.key,
        name: f.name,
        size: f.file.size,
        previewUrl: f.previewUrl,
        status: f.status,
        error: f.error ?? null,
      })),
      ...this.directPicks().map(p => ({
        key: p.key,
        name: p.file.name,
        size: p.file.size,
        status: p.status,
        error: p.error ?? null,
        direct: true,
        progress: p.status === 'uploading' ? p.progress : null,
        note:
          p.status === 'uploading'
            ? this.copy.format(d.preparing, { percent: Math.floor(p.progress * 100) })
            : this.copy.format(d.ready, { size: formatBytes(p.file.size) }),
      })),
    ];
  });

  protected readonly replyTarget = computed(() => {
    const id = this.replyToId();
    if (!id) return null;
    const selfMemberId = this.memberId();
    for (const key of this.timelineStore.keys()) {
      const row = this.timelineStore.maybeRow(key)?.();
      if (row?.kind === 'message' && row.id === id) {
        return {
          resolved: true,
          authorName: row.authorName,
          isSelf: !!selfMemberId && row.memberId === selfMemberId,
        };
      }
    }
    return { resolved: false, authorName: null, isSelf: false };
  });

  /** Nothing can be sent from this tab: the person must sign in again, or another tab holds the room. */
  protected readonly blocked = computed(() => this.signInRequired() || this.roomLost());

  protected readonly canSend = computed(() => {
    const files = this.chosenFiles();
    const picks = this.directPicks();
    const readyFiles = files.filter(f => f.status === 'ready');
    return (
      !this.roomBusy() &&
      !this.sendInFlight() &&
      !this.blocked() &&
      files.length <= MAX_MESSAGE_ATTACHMENTS &&
      files.every(f => f.status === 'ready') &&
      picks.length <= MAX_MESSAGE_OFFERS &&
      picks.every(p => p.status === 'ready') &&
      (this.draftText().trim().length > 0 || readyFiles.length > 0 || picks.length > 0)
    );
  });

  /** Text drafts keep themselves without a word; chosen files don't outlive the page, and that is worth saying. */
  protected readonly filesNote = computed(() => !this.sendInFlight() && this.chosenFiles().length > 0);

  protected readonly draftSaveFailed = this.drafts.saveFailed;
  /** Nothing to say under the box: connected to someone, no problem with the draft, its files or the connection. */
  protected readonly footerQuiet = computed(
    () =>
      !this.draftSaveFailed() &&
      !this.filesNote() &&
      !this.connectionProblem() &&
      !this.syncPaused() &&
      !this.upgradeRequired() &&
      !this.signInRequired() &&
      this.connectedCount() > 0
  );

  constructor() {
    effect(() => {
      const rId = this.roomId();
      const dId = this.deviceId();
      if (!rId || !dId) return;
      const cacheKey = `${dId}:${rId}`;
      if (this.loadedDraftKey === cacheKey) return;
      this.loadedDraftKey = cacheKey;
      const saved = untracked(() => this.drafts.read(dId, rId));
      untracked(() => {
        if (!this.userEditedBeforeDevice) {
          this.draftText.set(saved.text);
          this.replyToId.set(saved.replyId ?? null);
        } else {
          this.persistDraft();
        }
      });
    });

    effect(() => {
      const sendInFlight = this.sendInFlight();
      const pendingFilesCount = this.chosenFiles().length;
      const draftSaveFailed = this.drafts.saveFailed();
      untracked(() => {
        this.roomStore.setExitBlockers({
          sendInFlight,
          pendingFilesCount,
          draftSaveFailed,
        });
      });
    });

    this.destroyRef.onDestroy(() => {
      for (const f of this.chosenFiles()) {
        if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
      }
    });

    effect(() => {
      const batch = this.droppedFiles();
      if (batch && batch.files.length > 0) {
        untracked(() => {
          this.addFiles(batch.files);
        });
      }
    });

    effect(() => {
      const req = this.mentionRequest();
      if (req?.name) {
        untracked(() => {
          this.insertMention(req.name);
        });
      }
    });

    let lastReplyId: string | null = null;
    effect(() => {
      const replyId = this.replyToId();
      if (replyId !== null && replyId !== lastReplyId) {
        lastReplyId = replyId;
        untracked(() => {
          this.persistDraft();
          this.core().focus();
        });
      } else {
        lastReplyId = replyId;
      }
    });
  }

  focus(): void {
    this.core().focus();
  }

  insertMention(name: string): void {
    const token = `@${name} `;
    this.draftText.update(cur => (cur && !/\s$/.test(cur) ? `${cur} ${token}` : `${cur}${token}`));
    this.persistDraft();
    this.core().focus();
  }

  setReplyTarget(messageId: string): void {
    this.replyToId.set(messageId);
    this.persistDraft();
    this.core().focus();
  }

  addFiles(files: FileList | readonly File[] | null | undefined): void {
    const picked = files ? Array.from(files) : [];
    if (picked.length === 0) return;
    const current = this.chosenFiles();
    const roomLeft = Math.max(0, MAX_MESSAGE_ATTACHMENTS - current.length);
    const accepted = picked
      .filter(f => f.size > 0 && f.size <= MAX_ATTACHMENT_BYTES)
      .slice(0, roomLeft);

    if (accepted.length < picked.length) {
      this.roomStore.setError(
        this.copy.format(this.text().composer.filesLimitError, {
          maxFiles: MAX_MESSAGE_ATTACHMENTS,
          maxSize: formatBytes(MAX_ATTACHMENT_BYTES),
        })
      );
    }

    if (accepted.length === 0) return;

    const items: ChosenFile[] = accepted.map(file => ({
      key: crypto.randomUUID(),
      file,
      name: uploadName(file),
      previewUrl: IMAGE_TYPES.includes(file.type) ? URL.createObjectURL(file) : null,
      status: 'uploading',
    }));

    this.chosenFiles.update(list => [...list, ...items]);
    for (const item of items) {
      void this.prepareFile(item);
    }
  }

  protected onTextChange(next: string): void {
    this.userEditedBeforeDevice = true;
    this.draftText.set(next);
    this.persistDraft();
  }

  protected cancelReply(): void {
    this.replyToId.set(null);
    this.persistDraft();
  }

  protected onEscapePressed(): void {
    if (this.replyToId()) {
      this.cancelReply();
    }
  }

  protected openFilePicker(): void {
    this.fileInput().nativeElement.click();
  }

  protected openDirectPicker(): void {
    this.directInput()?.nativeElement.click();
  }

  protected onDirectInputChange(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    this.addDirect(inputEl.files);
    inputEl.value = '';
  }

  /** Files to offer directly, any size: each is hashed piece by piece here, with its progress shown. */
  addDirect(files: FileList | readonly File[] | null | undefined): void {
    const picked = (files ? Array.from(files) : []).filter(f => f.size > 0);
    if (picked.length === 0) return;
    const roomLeft = Math.max(0, MAX_MESSAGE_OFFERS - this.directPicks().length);
    const accepted = picked.slice(0, roomLeft);
    if (accepted.length < picked.length) {
      this.roomStore.setError(this.copy.format(this.text().direct.limit, { max: MAX_MESSAGE_OFFERS }));
    }
    const items: DirectPick[] = accepted.map(file => ({
      key: crypto.randomUUID(),
      file,
      progress: 0,
      status: 'uploading',
    }));
    this.directPicks.update(list => [...list, ...items]);
    for (const item of items) void this.prepareDirect(item);
  }

  private async prepareDirect(item: DirectPick): Promise<void> {
    this.patchPick(item.key, { status: 'uploading', progress: 0, error: null });
    let shown = 0;
    try {
      const prepared = await this.directFiles.prepare(item.file, done => {
        if (done - shown >= 0.01 || done === 1) {
          shown = done;
          this.patchPick(item.key, { progress: done });
        }
      });
      this.patchPick(item.key, { status: 'ready', progress: 1, prepared });
    } catch (err) {
      this.patchPick(item.key, {
        status: 'failed',
        error: this.errorCopy.messageFor(err, this.text().direct.readFailed),
      });
    }
  }

  private patchPick(key: string, patch: Partial<DirectPick>): void {
    this.directPicks.update(list => list.map(p => (p.key === key ? { ...p, ...patch } : p)));
  }

  protected onFileInputChange(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    this.addFiles(inputEl.files);
    inputEl.value = '';
  }

  protected removeFile(key: string): void {
    if (this.directPicks().some(p => p.key === key)) {
      this.directPicks.update(list => list.filter(p => p.key !== key));
      return;
    }
    const item = this.chosenFiles().find(f => f.key === key);
    if (item?.previewUrl) {
      URL.revokeObjectURL(item.previewUrl);
    }
    this.chosenFiles.update(list => list.filter(f => f.key !== key));
  }

  protected retryFile(key: string): void {
    const pick = this.directPicks().find(p => p.key === key);
    if (pick) {
      void this.prepareDirect(pick);
      return;
    }
    const item = this.chosenFiles().find(f => f.key === key);
    if (item) {
      void this.prepareFile(item);
    }
  }

  protected toggleDecide(): void {
    this.deciding.update(v => !v);
  }

  protected async onSubmitDecision(draft: DecisionDraft): Promise<void> {
    if (this.decisionBusy()) return;
    this.decisionBusy.set(true);
    this.roomStore.setError(null);
    try {
      const topic = this.topic();
      await this.decisionsStore.openDecision(topic && draft.topicTag === undefined ? { ...draft, topicTag: topic } : draft);
      this.deciding.set(false);
      this.decisionOpened.emit();
    } catch (err) {
      this.roomStore.setError(this.errorCopy.messageFor(err));
    } finally {
      this.decisionBusy.set(false);
    }
  }

  protected async send(): Promise<void> {
    if (!this.canSend() || this.sendInFlight()) return;
    const roomId = this.roomId();
    if (!roomId) return;

    const sendingText = this.draftText();
    const sendingReply = this.replyToId();
    const sendingTopic = this.topic();
    const sendingFiles = this.chosenFiles().filter(
      (f): f is ChosenFile & { ref: AttachmentRef; bytes: Uint8Array } =>
        f.status === 'ready' && Boolean(f.ref) && Boolean(f.bytes)
    );
    const sendingKeys = new Set(sendingFiles.map(f => f.key));
    const sendingPicks = this.directPicks().filter(
      (p): p is DirectPick & { prepared: DirectSend } => p.status === 'ready' && Boolean(p.prepared)
    );
    const pickKeys = new Set(sendingPicks.map(p => p.key));

    this.sendInFlight.set(true);
    this.roomStore.setError(null);
    this.draftText.set('');
    this.replyToId.set(null);
    this.chosenFiles.update(list => list.filter(f => !sendingKeys.has(f.key)));
    this.directPicks.update(list => list.filter(p => !pickKeys.has(p.key)));
    this.persistDraft();

    try {
      await this.plane.session(roomId, {
        kind: 'send',
        text: sendingText,
        ...(sendingReply ? { replyTo: sendingReply } : {}),
        ...(sendingTopic ? { topicTag: sendingTopic } : {}),
        ...(sendingFiles.length > 0
          ? { files: sendingFiles.map(f => ({ ref: f.ref, bytes: f.bytes })) }
          : {}),
        ...(sendingPicks.length > 0 ? { direct: sendingPicks.map(p => p.prepared) } : {}),
      });
      for (const f of sendingFiles) {
        if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
      }
      this.sent.emit();
    } catch (err) {
      this.draftText.update(current =>
        !sendingText
          ? current
          : current.trim()
            ? `${sendingText}\n${current}`
            : sendingText
      );
      this.replyToId.update(current => current ?? sendingReply);
      this.chosenFiles.update(current => [...sendingFiles, ...current]);
      this.directPicks.update(current => [...sendingPicks, ...current]);
      this.persistDraft();
      this.roomStore.setError(this.errorCopy.messageFor(err));
    } finally {
      this.sendInFlight.set(false);
    }
  }

  private async prepareFile(item: ChosenFile): Promise<void> {
    this.patchFile(item.key, { status: 'uploading', error: null });
    try {
      const buffer = await item.file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const ref = await attachmentRef(bytes, item.name);
      this.patchFile(item.key, { status: 'ready', bytes, ref, error: null });
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? this.errorCopy.messageFor(err)
          : this.text().composer.uploadReadFailed;
      this.patchFile(item.key, { status: 'failed', error: msg });
    }
  }

  private patchFile(key: string, patch: Partial<ChosenFile>): void {
    this.chosenFiles.update(list =>
      list.map(f => (f.key === key ? { ...f, ...patch } : f))
    );
  }

  private persistDraft(): void {
    const rId = this.roomId();
    const dId = this.deviceId();
    if (!rId || !dId) return;
    const text = this.draftText();
    const replyId = this.replyToId() ?? undefined;
    this.drafts.save(dId, rId, { text, ...(replyId ? { replyId } : {}) });
  }
}
