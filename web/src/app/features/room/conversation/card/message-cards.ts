import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import type { AttachmentRef } from '@domain/browser/files';
import { Copy } from '../../../../platform/i18n/copy';
import { CardTrust, type CardStop } from '../../../../state/prefs/card-trust';
import { RoomStore } from '../../../../state/room/room-store';
import type { AttachmentView } from '../../../../ui/attachments/attachments.model';
import type { MessageRowData } from '../message-row';
import { Card, type CardLabels } from './card';
import { isHtmlPreview, readCard, readerOperatesSender, type CardFrameMode } from './card-model';

/** One frame under a message: its card, or the Preview of an `.html` file. */
interface CardItem {
  readonly ref: AttachmentRef;
  readonly url: string | null;
  readonly frame: CardFrameMode;
  readonly height: number | undefined;
  readonly themed: boolean;
  readonly operated: boolean;
  readonly always: boolean;
  readonly stopped: CardStop | null;
  readonly labels: CardLabels;
}

@Component({
  selector: 'mr-message-cards',
  imports: [Card],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './message-cards.html',
  styleUrl: './message-cards.css',
})
export class MessageCards {
  readonly row = input.required<MessageRowData>();
  readonly roomId = input.required<string>();
  readonly authorLabel = input.required<string>();
  readonly attachmentItems = input.required<readonly AttachmentView[]>();
  readonly fetchFile = output<string>();

  private readonly copy = inject(Copy);
  private readonly text = this.copy.select('room');
  private readonly cardTrust = inject(CardTrust);
  private readonly cardRoom = inject(RoomStore, { optional: true });
  protected readonly cardAdmission = computed(() => this.cardRoom?.cardAdmission(this.roomId(), this.row().deviceId));
  protected readonly cardOperatorTrust = computed(() => this.cardRoom?.cardOperatorTrust(this.roomId()));

  /**
   * What the message shows in a sandboxed frame (#407): its card, if it has a valid one, and a Preview for every
   * other `.html` file. A card that fails its checks is simply absent; the text and the file are shown as always.
   */
  protected readonly cards = computed<readonly CardItem[]>(() => {
    const r = this.row();
    if (r.retracted || r.attachments.length === 0) return [];
    const card = readCard(r.card, r.attachments);
    const previews = r.attachments.filter(ref => ref.id !== card?.attachment.id && isHtmlPreview(ref));
    if (!card && previews.length === 0) return [];
    const rows = this.text().rows;
    const sender = r.ownDevice ? rows.youSubject : this.authorLabel();
    const urls = new Map(this.attachmentItems().map(item => [item.ref.id, item.url ?? null]));
    const shared = {
      hide: rows.cardHide,
      loading: rows.cardLoading,
      tooLarge: rows.cardTooLarge,
      notText: rows.cardNotText,
      tooHeavy: rows.cardTooHeavy,
      unavailable: rows.cardUnavailable,
      moved: rows.cardStoppedMoved,
      always: this.copy.format(rows.cardAlways, { sender }),
    };
    const items: CardItem[] = [];
    if (card) {
      const admission = this.cardAdmission();
      const operated =
        admission !== undefined &&
        readerOperatesSender({ memberId: r.memberId, deviceId: r.deviceId }, this.cardOperatorTrust());
      items.push({
        ref: card.attachment,
        url: urls.get(card.attachment.id) ?? null,
        frame: card.frame,
        height: card.height,
        themed: true,
        operated,
        stopped: this.cardTrust.stopped(this.roomId(), card.attachment.sha256),
        always: operated || this.cardTrust.always(this.roomId(), r.deviceId, admission),
        labels: {
          ...shared,
          heading: card.title,
          note: this.copy.format(rows.cardNote, { sender }),
          show: rows.cardShow,
          frameTitle: this.copy.format(rows.cardFrameTitle, { title: card.title, sender }),
        },
      });
    }
    for (const ref of previews) {
      items.push({
        ref,
        url: urls.get(ref.id) ?? null,
        frame: 'bleed',
        height: undefined,
        themed: false,
        operated: false,
        stopped: this.cardTrust.stopped(this.roomId(), ref.sha256),
        always: false,
        labels: {
          ...shared,
          heading: ref.name,
          note: this.copy.format(rows.previewNote, { sender }),
          show: rows.previewShow,
          frameTitle: this.copy.format(rows.previewFrameTitle, { name: ref.name, sender }),
        },
      });
    }
    return items;
  });

  protected onFetchCard(ref: AttachmentRef): void {
    this.fetchFile.emit(ref.sha256);
  }

  protected onCardStop(ref: AttachmentRef, why: CardStop): void {
    this.cardTrust.stop(this.roomId(), ref.sha256, why);
  }

  protected readonly beforeUnaskedCard = (): boolean =>
    this.cardTrust.shownUnasked(this.roomId(), this.row().deviceId, this.cardAdmission());

  protected onCardAlways(on: boolean): void {
    this.cardTrust.setAlways(this.roomId(), this.row().deviceId, this.cardAdmission(), on);
  }
}
