import { Component, ElementRef, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import { formatBytes } from '@domain/browser/attachments-view';
import type { DirectOffer } from '@domain/browser/direct';
import type { DirectView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { RoomStore } from '../../../state/room/room-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import type { IconName } from '../../../ui/icon/icons';
import { DirectFiles } from './direct-files';

type Act = 'download' | 'pause' | 'resume' | 'cancel' | 'remove' | 'save' | 'stop' | 'share';
interface CardAction {
  readonly act: Act;
  readonly label: string;
  readonly icon: IconName;
  readonly primary: boolean;
}
type Tone = 'idle' | 'moving' | 'paused' | 'blocked' | 'done' | 'sharing';
interface OfferCard {
  readonly offer: DirectOffer;
  readonly kind: string;
  readonly size: string;
  readonly label: string;
  readonly status: string;
  readonly tone: Tone;
  /** Percent downloaded while a download is under way; null otherwise. */
  readonly progress: number | null;
  readonly actions: readonly CardAction[];
}

/**
 * The files offered directly in one message: each a card to download (piece by piece, device to device), follow,
 * pause, save, or, on the device that offered it, keep sharing.
 */
@Component({
  selector: 'mr-direct-offers',
  imports: [Button, Icon],
  templateUrl: './direct-offers.html',
  styleUrl: './direct-offers.css',
})
export class DirectOffers {
  private readonly files = inject(DirectFiles);
  protected readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly roomStore = inject(RoomStore, { optional: true });
  protected readonly text = this.copy.select('room');

  readonly roomId = input.required<string>();
  readonly offers = input.required<readonly DirectOffer[]>();
  /** This device offered them: it shares them, it doesn't download them. */
  readonly ownDevice = input<boolean>(false);
  readonly author = input<string>('');

  private readonly sharePicker = viewChild.required<ElementRef<HTMLInputElement>>('sharePicker');
  /** Bumped on every change the engine reports, so the cards read their state again. */
  private readonly rev = signal(0);
  /** Offers being checked before they're shared again, with the fraction done. */
  private readonly checking = signal<ReadonlyMap<string, number>>(new Map());
  private sharing: DirectOffer | null = null;

  protected readonly cards = computed<readonly OfferCard[]>(() => {
    this.rev();
    const roomId = this.roomId();
    return this.offers().map(offer => this.card(offer, this.files.state(roomId, offer.manifest)));
  });

  constructor() {
    effect(onCleanup => {
      const roomId = this.roomId();
      onCleanup(this.files.watch(roomId, () => { this.rev.update(n => n + 1); }));
    });
  }

  protected act(card: OfferCard, act: Act): void {
    const roomId = this.roomId(), offer = card.offer;
    switch (act) {
      case 'download': this.run(this.files.download(roomId, offer)); break;
      case 'resume': this.run(this.files.resume(roomId, offer)); break;
      case 'pause': this.files.pause(roomId, offer.manifest); break;
      case 'cancel':
      case 'remove': this.run(this.files.cancel(roomId, offer.manifest)); break;
      case 'save': this.run(this.files.save(roomId, offer)); break;
      case 'stop': this.files.stop(roomId, offer.manifest); break;
      case 'share':
        this.sharing = offer;
        this.sharePicker().nativeElement.click();
        break;
    }
  }

  protected onSharePicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    const offer = this.sharing;
    this.sharing = null;
    if (!file || !offer) return;
    if (file.size !== offer.size) {
      this.roomStore?.setError(this.text().direct.notThisFile);
      return;
    }
    const setDone = (done: number) => { this.checking.update(map => new Map(map).set(offer.manifest, done)); };
    setDone(0);
    this.run(
      this.files.shareAgain(this.roomId(), offer, file, setDone).finally(() => {
        this.checking.update(map => {
          const next = new Map(map);
          next.delete(offer.manifest);
          return next;
        });
      })
    );
  }

  private run(work: Promise<unknown>): void {
    work.catch((error: unknown) => {
      this.roomStore?.setError(this.errorCopy.messageFor(error, this.text().direct.actionFailed));
    });
  }

  private card(offer: DirectOffer, view: DirectView): OfferCard {
    const d = this.text().direct;
    const f = (template: string, params: Record<string, string | number>) => this.copy.format(template, params);
    const size = formatBytes(offer.size);
    const author = this.author();
    const a = (act: Act, label: string, icon: IconName, primary = false): CardAction => ({ act, label, icon, primary });
    const base = { offer, kind: kindOf(offer.name), size, label: f(d.cardLabel, { name: offer.name, size }) };
    const sharing = view.sharing;
    const dl = view.download;

    if (!this.files.available) {
      return { ...base, status: d.unavailable, tone: 'idle', progress: null, actions: [] };
    }
    if (this.ownDevice()) {
      const checking = this.checking().get(offer.manifest);
      if (checking !== undefined) {
        return { ...base, status: f(d.checking, { percent: Math.floor(checking * 100) }), tone: 'moving', progress: Math.floor(checking * 100), actions: [] };
      }
      if (sharing) {
        return {
          ...base,
          status: sharing.uploads ? f(d.ownSharingNow, { n: sharing.uploads }) : d.ownSharing,
          tone: 'sharing',
          progress: null,
          actions: [a('stop', d.stopSharing, 'stop')],
        };
      }
      return { ...base, status: d.ownNotSharing, tone: 'idle', progress: null, actions: [a('share', d.shareAgain, 'share')] };
    }
    if (!dl) {
      return {
        ...base,
        status: f(d.fromAuthor, { name: author }),
        tone: 'idle',
        progress: null,
        actions: [a('download', this.files.picksFile ? d.downloadAs : d.download, 'download', true)],
      };
    }
    const shown = f(d.progress, { received: formatBytes(dl.received), size: formatBytes(dl.size) });
    const pct = dl.size ? Math.min(100, Math.floor((dl.received / dl.size) * 100)) : 0;
    switch (dl.state) {
      case 'fetching': {
        const parts = [
          shown,
          dl.speed ? f(d.speed, { speed: formatBytes(dl.speed) }) : '',
          this.eta((dl.size - dl.received) / dl.speed),
          dl.sources > 1 ? f(d.fromDevices, { n: dl.sources }) : d.directPath,
        ];
        return {
          ...base,
          status: parts.filter(Boolean).join(' · '),
          tone: 'moving',
          progress: pct,
          actions: [a('pause', d.pause, 'pause'), a('cancel', d.cancel, 'close')],
        };
      }
      case 'paused':
      case 'resumable':
        return {
          ...base,
          status: f(d.paused, { progress: shown }),
          tone: 'paused',
          progress: pct,
          actions: [a('resume', d.resume, 'play', true), a('cancel', d.cancel, 'close')],
        };
      case 'waiting':
        return { ...base, status: f(d.waiting, { name: author }), tone: 'paused', progress: pct, actions: [a('cancel', d.cancel, 'close')] };
      case 'no-direct':
        return { ...base, status: f(d.noDirect, { name: author }), tone: 'blocked', progress: pct, actions: [a('cancel', d.cancel, 'close')] };
      case 'failed':
        return { ...base, status: dl.reason || d.failed, tone: 'blocked', progress: null, actions: [a('remove', d.remove, 'close')] };
      case 'done': {
        let status = view.place?.kind === 'picked' ? f(d.savedAs, { name: view.place.handle.name }) : d.downloaded;
        if (sharing) status += ` · ${sharing.uploads ? f(d.sharingWith, { n: sharing.uploads }) : d.sharingOpen}`;
        const actions =
          view.place?.kind === 'private'
            ? [a('save', d.save, 'download', true), a('remove', d.remove, 'close')]
            : sharing
              ? [a('stop', d.stopSharing, 'stop')]
              : [];
        return { ...base, status, tone: 'done', progress: null, actions };
      }
    }
  }

  private eta(seconds: number): string {
    const d = this.text().direct;
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds < 60) return this.copy.format(d.etaSeconds, { n: Math.ceil(seconds) });
    if (seconds < 3600) return this.copy.format(d.etaMinutes, { n: Math.ceil(seconds / 60) });
    return this.copy.format(d.etaHours, { n: (seconds / 3600).toFixed(1) });
  }
}

/** The file's kind for its tile: its extension, at most four letters. */
function kindOf(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  return /^[\p{L}\p{N}]{1,4}$/u.test(ext) ? ext.toUpperCase() : '';
}
