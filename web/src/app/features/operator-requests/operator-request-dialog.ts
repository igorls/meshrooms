import { Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import {
  OPERATOR_REQUEST_MAX_NOTE,
  type OperatorRequestOption,
} from '@domain/browser/operator-requests';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Clock } from '../../platform/clock';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import {
  OperatorRequestsStore,
  type OperatorRequestView,
} from '../../state/rooms/operator-requests-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Avatar, type MemberView } from '../../ui/avatar/avatar';
import { Button, type ButtonVariant } from '../../ui/button/button';
import { DIALOG_DATA, DIALOG_REF, type DialogRef } from '../../ui/dialog/dialog';
import { Icon } from '../../ui/icon/icon';
import { formatOperatorTtl, optionButtonVariant } from './operator-requests-format';

export interface OperatorRequestDialogData {
  readonly requestId: string;
  readonly initial?: OperatorRequestView;
}

@Component({
  selector: 'mr-operator-request-dialog',
  imports: [Avatar, Button, Icon],
  templateUrl: './operator-request-dialog.html',
  styleUrl: './operator-request-dialog.css',
})
export class OperatorRequestDialog {
  private readonly store = inject(OperatorRequestsStore);
  private readonly rooms = inject(RoomsStore);
  private readonly plane = inject(DATA_PLANE);
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly destroyRef = inject(DestroyRef);
  private readonly ref = inject<DialogRef<string | undefined>>(DIALOG_REF);
  private readonly data = inject<OperatorRequestDialogData>(DIALOG_DATA);

  protected readonly t = this.copy.select('requests');
  protected readonly common = this.copy.select('common');
  protected readonly maxNoteLength = OPERATOR_REQUEST_MAX_NOTE;

  protected readonly note = signal('');
  protected readonly submittingOptionId = signal<string | null>(null);
  protected readonly submitError = signal<string | null>(null);
  private readonly avatarUrl = signal<string | null>(null);

  protected readonly request = computed<OperatorRequestView | null>(
    () => this.store.findById(this.data.requestId) ?? this.data.initial ?? null
  );

  protected readonly isExpired = computed(() => {
    const req = this.request();
    if (!req) return true;
    if (req.status === 'expired') return true;
    return req.status === 'pending' && this.clock.second() >= req.expiresAt;
  });

  protected readonly effectiveStatus = computed<'pending' | 'answered' | 'cancelled' | 'expired'>(() => {
    const req = this.request();
    if (!req) return 'expired';
    if (req.status === 'pending' && this.clock.second() >= req.expiresAt) return 'expired';
    return req.status;
  });

  protected readonly isPending = computed(() => this.effectiveStatus() === 'pending');
  protected readonly submitting = computed(() => this.submittingOptionId() !== null);

  protected readonly agentName = computed(
    () => this.request()?.agentName || this.t().unknownAgent
  );

  protected readonly roomLabel = computed(
    () => this.request()?.roomTitle || this.t().unknownRoom
  );

  protected readonly agentMember = computed<MemberView>(() => {
    const req = this.request();
    return {
      id: req?.agentMemberId ?? 'agent',
      name: this.agentName(),
      role: 'agent',
      avatarUrl: this.avatarUrl(),
    };
  });

  protected readonly ttlLabel = computed(() => {
    const req = this.request();
    if (!req) return this.t().expiredLabel;
    return formatOperatorTtl(req.expiresAt, this.clock.second(), this.copy, this.t());
  });

  protected readonly showSharedRoomCaution = computed(() => {
    const req = this.request();
    return Boolean(req && req.risk === 'high' && req.isSharedRoom);
  });

  protected readonly resolvedHeading = computed(() => {
    const req = this.request();
    const status = this.effectiveStatus();
    if (status === 'cancelled') return this.t().cancelledBanner;
    if (status === 'expired') return this.t().expiredBanner;
    const responder = req?.resolution?.responderDeviceId;
    const ownDevice = this.rooms.deviceId();
    if (responder && ownDevice && responder !== ownDevice) {
      return this.t().resolvedOtherDevice;
    }
    return this.t().resolvedBanner;
  });

  protected readonly chosenOptionText = computed(() => {
    const res = this.request()?.resolution;
    if (!res) return '';
    const label = res.optionLabel ?? res.optionId ?? '';
    return label ? this.copy.format(this.t().chosenOption, { label }) : '';
  });

  constructor() {
    const reqId = this.data.requestId;
    this.store.setActiveReview(reqId);
    const releaseClock = this.clock.acquireSecond();
    this.destroyRef.onDestroy(() => {
      releaseClock();
      if (this.store.activeReviewId() === reqId) {
        this.store.setActiveReview(null);
      }
    });

    effect(onCleanup => {
      const req = this.request();
      const hash = req?.agentAvatarHash;
      if (!req || !hash) {
        this.avatarUrl.set(null);
        return;
      }
      const acquired = this.plane.avatars.acquire(req.roomId, req.agentMemberId, hash);
      this.avatarUrl.set(acquired && acquired !== 'pending' ? acquired : null);
      onCleanup(() => {
        this.plane.avatars.release(req.roomId, req.agentMemberId, hash);
      });
    });
  }

  protected buttonVariant(tone?: OperatorRequestOption['tone']): ButtonVariant {
    return optionButtonVariant(tone);
  }

  protected onNoteInput(event: Event): void {
    const target = event.target as HTMLTextAreaElement | null;
    this.note.set(target?.value ?? '');
  }

  protected async choose(option: OperatorRequestOption): Promise<void> {
    const req = this.request();
    if (!req || !this.isPending() || this.submitting()) return;
    this.submittingOptionId.set(option.id);
    this.submitError.set(null);
    const trimmedNote = req.allowReply ? this.note().trim() : '';
    try {
      await this.store.respond(req.roomId, req.requestId, {
        optionId: option.id,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
    } catch (error: unknown) {
      this.submitError.set(this.errorCopy.messageFor(error));
    } finally {
      this.submittingOptionId.set(null);
    }
  }

  protected close(): void {
    this.ref.close(this.request()?.resolution?.optionId ?? undefined);
  }
}
