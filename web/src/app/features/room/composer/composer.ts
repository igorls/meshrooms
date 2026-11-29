import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { formatBytes, uploadName } from '@domain/browser/attachments-view';
import type { DecisionDraft } from '@domain/browser/decisions';
import {
  IMAGE_TYPES,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  attachmentRef,
  type AttachmentRef,
} from '@domain/browser/files';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { LayoutState } from '../../../platform/layout-state';
import { DraftStore } from '../../../state/prefs/draft-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Button } from '../../../ui/button/button';
import { ComposerCore } from '../../../ui/composer-core/composer-core';
import { Icon } from '../../../ui/icon/icon';
import type {
  MentionOptionLabels,
  MentionParticipant,
} from '../../../ui/mention-autocomplete/mention-autocomplete.model';
import { PendingFiles } from '../../../ui/pending-files/pending-files';
import type { PendingFileView } from '../../../ui/pending-files/pending-files.model';
import { ComposeMenu } from './compose-menu';
import { ConnectionLine } from './connection-line';
import { DecisionForm } from './decision-form';
import { ReplyDraft } from './reply-draft';
import { VisibilityNote } from './visibility-note';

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
  private readonly timelineStore = inject(TimelineStore);
  private readonly presenceStore = inject(PresenceStore);
  private readonly decisionsStore = inject(DecisionsStore);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly text = this.copy.select('room');

  private readonly core = viewChild.required(ComposerCore);
  private readonly fileInput = viewChild.required<ElementRef<HTMLInputElement>>('fileInput');

  readonly roomId = input.required<string>();
  readonly title = input<string>('');
  readonly signInRequired = input<boolean>(false);
  readonly upgradeRequired = input<boolean>(false);
  readonly connectionProblem = input<boolean>(false);
  readonly droppedFiles = input<{ readonly seq: number; readonly files: readonly File[] } | null>(null);
  readonly mentionRequest = input<{ readonly seq: number; readonly name: string } | null>(null);

  readonly replyToId = model<string | null>(null);
  readonly sent = output();
  readonly decisionOpened = output();

  protected readonly draftText = signal('');
  protected readonly chosenFiles = signal<readonly ChosenFile[]>([]);
  protected readonly deciding = signal(false);
  protected readonly decisionBusy = signal(false);
  protected readonly sendInFlight = signal(false);

  private loadedDraftKey = '';
  private userEditedBeforeDevice = false;

  protected readonly members = this.roomStore.members;
  protected readonly deviceId = this.roomStore.deviceId;
  protected readonly memberId = this.roomStore.memberId;
  protected readonly devices = this.roomStore.devices;
  protected readonly historyForNewcomers = this.roomStore.historyForNewcomers;
  protected readonly connectedCount = this.presenceStore.connectedCount;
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
    return this.copy.format(hasAgents ? c.placeholderAgents : c.placeholderPlain, {
      title: this.title(),
    });
  });

  protected readonly pendingFileViews = computed<readonly PendingFileView[]>(() =>
    this.chosenFiles().map(f => ({
      key: f.key,
      name: f.name,
      size: f.file.size,
      previewUrl: f.previewUrl,
      status: f.status,
      error: f.error ?? null,
    }))
  );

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

  protected readonly canSend = computed(() => {
    const files = this.chosenFiles();
    const readyFiles = files.filter(f => f.status === 'ready');
    return (
      !this.roomBusy() &&
      !this.sendInFlight() &&
      !this.signInRequired() &&
      files.length <= MAX_MESSAGE_ATTACHMENTS &&
      files.every(f => f.status === 'ready') &&
      (this.draftText().trim().length > 0 || readyFiles.length > 0)
    );
  });

  protected readonly draftNotice = computed(() => {
    const c = this.text().composer;
    if (this.drafts.saveFailed()) return null;
    if (this.sendInFlight()) return null;
    const hasTextOrReply = Boolean(this.draftText() || this.replyToId());
    const hasFiles = this.chosenFiles().length > 0;
    if (!hasTextOrReply && !hasFiles) return null;
    if (hasTextOrReply && hasFiles) return `${c.draftSaved} ${c.draftFilesNote}`;
    return hasTextOrReply ? c.draftSaved : c.draftFilesNote;
  });

  protected readonly draftSaveFailed = this.drafts.saveFailed;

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

  protected onFileInputChange(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    this.addFiles(inputEl.files);
    inputEl.value = '';
  }

  protected removeFile(key: string): void {
    const item = this.chosenFiles().find(f => f.key === key);
    if (item?.previewUrl) {
      URL.revokeObjectURL(item.previewUrl);
    }
    this.chosenFiles.update(list => list.filter(f => f.key !== key));
  }

  protected retryFile(key: string): void {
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
      await this.decisionsStore.openDecision(draft);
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
    const sendingFiles = this.chosenFiles().filter(
      (f): f is ChosenFile & { ref: AttachmentRef; bytes: Uint8Array } =>
        f.status === 'ready' && Boolean(f.ref) && Boolean(f.bytes)
    );
    const sendingKeys = new Set(sendingFiles.map(f => f.key));

    this.sendInFlight.set(true);
    this.roomStore.setError(null);
    this.draftText.set('');
    this.replyToId.set(null);
    this.chosenFiles.update(list => list.filter(f => !sendingKeys.has(f.key)));
    this.persistDraft();

    try {
      await this.plane.session(roomId, {
        kind: 'send',
        text: sendingText,
        ...(sendingReply ? { replyTo: sendingReply } : {}),
        ...(sendingFiles.length > 0
          ? { files: sendingFiles.map(f => ({ ref: f.ref, bytes: f.bytes })) }
          : {}),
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
