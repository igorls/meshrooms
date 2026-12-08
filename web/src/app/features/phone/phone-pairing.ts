import { Clipboard } from '@angular/cdk/clipboard';
import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { OFFER_MAX_ROOMS, showOfferCode } from '@domain/browser/pairing';
import {
  PHONE_MAX_ROOMS,
  PHONE_TTL_MS,
  type LinkState,
  type PairCommander,
  type PairLinker,
} from '@domain/browser/phone-pairing';
import { deviceFingerprint } from '@domain/browser/protocol';
import type { RecentRoom } from './phone.model';
import { Clock } from '../../platform/clock';
import { admittedListing, confirmDeviceLabel, deviceListing, waitingFor, type DeviceListing, type OpenRoomTrust } from '../../state/room/device-listing';
import { Button } from '../../ui/button/button';
import { Chip } from '../../ui/chip/chip';
import { CodeDisplay } from '../../ui/code-display/code-display';
import { Countdown } from '../../ui/countdown/countdown';
import { Icon } from '../../ui/icon/icon';
import { Notice } from '../../ui/notice/notice';
import { QrCode } from '../../ui/qr-code/qr-code';
import { RichText } from '../../ui/rich-text/rich-text';
import { WordGrid } from '../../ui/word-grid/word-grid';
import { PhoneCopy } from './phone-copy';
import { PhonePairingRun } from './phone-pairing-run';
import type { PhoneAsking, PhonePairingRoomResult } from './phone.model';

interface RoomChipItem {
  readonly id: string;
  readonly title: string;
  readonly selected: boolean;
}

interface RoomResultItem {
  readonly id: string;
  readonly title: string;
  /** `joined` only once the room's roster lists the phone; linked and not listed yet, what it waits for. */
  readonly state: LinkState | Exclude<DeviceListing, 'listed'>;
  readonly statusText: string;
}

@Component({
  selector: 'mr-phone-pairing',
  imports: [
    Button,
    Chip,
    CodeDisplay,
    Countdown,
    Icon,
    Notice,
    QrCode,
    RichText,
    WordGrid,
  ],
  providers: [PhoneCopy, PhonePairingRun],
  templateUrl: './phone-pairing.html',
  styleUrl: './phone-pairing.css',
})
export class PhonePairing {
  private readonly doc = inject(DOCUMENT);
  private readonly clipboard = inject(Clipboard);
  private readonly clock = inject(Clock);
  private readonly phoneCopy = inject(PhoneCopy);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly pairingRun = inject(PhonePairingRun);

  protected readonly t = this.phoneCopy.text;
  protected readonly common = this.phoneCopy.common;

  readonly active = input<boolean>(false);
  readonly rooms = input.required<readonly RecentRoom[]>();
  readonly name = input.required<string>();
  readonly device = input<string | undefined>(undefined);
  readonly asking = input<PhoneAsking | undefined>(undefined);
  readonly link = input<PairLinker | undefined>(undefined);
  readonly command = input<PairCommander | undefined>(undefined);
  readonly showLongCode = input<boolean>(true);
  /** The room open on this device, if the pairing started from one: it shows when the phone is listed there. */
  readonly openRoom = input<OpenRoomTrust | undefined>(undefined);

  readonly pendingChange = output<boolean>();
  readonly useCode = output();
  readonly notice = output<string>();
  readonly closeDialog = output();

  private readonly bodyEl = viewChild<ElementRef<HTMLElement>>('bodyEl');

  protected readonly run = this.pairingRun.run;
  protected readonly qrUrl = this.pairingRun.qrUrl;
  protected readonly pending = this.pairingRun.pending;

  private readonly confirmLabel = confirmDeviceLabel();
  protected readonly maxQrRooms = PHONE_MAX_ROOMS;
  protected readonly maxOfferRooms = OFFER_MAX_ROOMS;
  protected readonly placeholderDeadline = computed(() => Date.now() + PHONE_TTL_MS);
  protected readonly hostName = computed(() => this.doc.location.host);

  protected readonly previewRooms = computed(() => this.rooms().slice(0, PHONE_MAX_ROOMS));
  protected readonly previewCountLabel = computed(() =>
    this.phoneCopy.format(this.t().phone.roomsToConnectLabel, {
      n: Math.min(this.rooms().length, PHONE_MAX_ROOMS),
    })
  );

  protected readonly chosenCountLabel = computed(() => {
    const r = this.run();
    const count = r ? r.chosen.length : Math.min(this.rooms().length, PHONE_MAX_ROOMS);
    return this.phoneCopy.format(this.t().phone.roomsToConnectLabel, { n: count });
  });

  protected readonly roomChips = computed<readonly RoomChipItem[]>(() => {
    const r = this.run();
    if (!r) return [];
    return r.shown
      .filter(room => r.mode === 'qr' || r.chosen.includes(room.id))
      .map(room => ({
        id: room.id,
        title: room.title,
        selected: r.chosen.includes(room.id),
      }));
  });

  protected readonly words = computed<readonly string[]>(() => {
    const w = this.run()?.seen?.words ?? '';
    return w.split(' ').filter(Boolean);
  });

  protected readonly seenFingerprint = computed(() => {
    const id = this.run()?.seen?.deviceId;
    if (!id) return '';
    return this.phoneCopy.format(this.t().phone.keyLabel, {
      fingerprint: deviceFingerprint(id),
    });
  });

  protected readonly formattedOfferCode = computed(() => {
    const code = this.run()?.code;
    return code ? showOfferCode(code) : '';
  });

  protected readonly isLowTime = computed(() => {
    const r = this.run();
    if (!r) return false;
    return r.expiresAt - this.clock.second() < 30_000;
  });

  protected readonly resultRows = computed<readonly RoomResultItem[]>(() => {
    const r = this.run();
    if (!r) return [];
    const t = this.t().phone;
    const roomList = this.rooms();
    return Object.entries(r.results).map(([id, res]: [string, PhonePairingRoomResult]) => {
      const title =
        r.shown.find(item => item.id === id)?.title ??
        roomList.find(item => item.id === id)?.title ??
        t.defaultRoomTitle;
      // Waiting for the host to admit it: once the host did, what it waits for now, and `joined` once listed.
      const listing = res.state === 'host' ? admittedListing(this.openRoom(), id, res.device)
        : res.state !== 'joined' ? undefined : res.byHand ? 'confirm' : deviceListing(this.openRoom(), id, res.device);
      const state = !listing ? res.state : listing === 'listed' ? 'joined' : listing;
      const statusText =
        res.problem && res.state === 'failed' ? res.problem : t.linkState[state];
      return { id, title, state, statusText };
    });
  });

  /** Every room the phone was linked in lists it: only then is it connected. */
  protected readonly allListed = computed(() => this.resultRows().every(row => row.state !== 'signing' && row.state !== 'confirm' && row.state !== 'pending' && row.state !== 'host'));

  /** What the phone waits for where it is linked and not listed yet, naming the host's action as the members list does. */
  protected readonly waitingText = computed(() => {
    const waits = waitingFor(this.resultRows().map(row => row.state));
    return waits ? this.phoneCopy.format(this.t().listing[waits], { action: this.confirmLabel() }) : '';
  });

  protected readonly expiredMessage = computed(() => {
    const r = this.run();
    const p = this.t().phone;
    if (!r?.failure) return p.expiredError;
    return this.phoneCopy.format(p.unusableError, { reason: r.failure });
  });

  protected readonly typedStep1 = computed(() =>
    this.phoneCopy.format(this.t().phone.typedStep1, { host: this.hostName() })
  );

  protected readonly qrMaxRoomsNote = computed(() =>
    this.phoneCopy.format(this.t().phone.qrMaxRoomsNote, { max: PHONE_MAX_ROOMS })
  );

  protected readonly typedMaxRoomsNote = computed(() =>
    this.phoneCopy.format(this.t().phone.typedMaxRoomsNote, { max: OFFER_MAX_ROOMS })
  );

  constructor() {
    effect(() => {
      this.pairingRun.configure({
        active: this.active(),
        rooms: this.rooms(),
        name: this.name(),
        device: this.device(),
        asking: this.asking(),
        link: this.link(),
        command: this.command(),
        onNotice: msg => {
          this.notice.emit(msg);
        },
        listing: (roomId, device) => deviceListing(this.openRoom(), roomId, device),
      });
    });

    let destroyed = false;
    this.destroyRef.onDestroy(() => {
      destroyed = true;
    });

    effect(onCleanup => {
      const isPending = this.pending();
      if (!destroyed) {
        this.pendingChange.emit(isPending);
      }
      onCleanup(() => {
        if (!destroyed) {
          this.pendingChange.emit(false);
        }
      });
    });
  }

  protected startQr(): void {
    const r = this.run();
    this.scrollTop();
    void this.pairingRun.start('qr', r?.chosen);
  }

  protected startCode(): void {
    const r = this.run();
    this.scrollTop();
    void this.pairingRun.start('code', r?.chosen);
  }

  protected restart(): void {
    const r = this.run();
    this.scrollTop();
    void this.pairingRun.start(r?.mode ?? 'qr', r?.chosen);
  }

  protected checkWords(): void {
    void this.pairingRun.showWords(false);
  }

  protected confirmConnect(): void {
    void this.pairingRun.confirm();
  }

  protected toggleRoom(roomId: string): void {
    this.pairingRun.toggleRoom(roomId);
  }

  protected copyOneTimeLink(): void {
    const url = this.qrUrl();
    if (!url) return;
    if (this.clipboard.copy(url)) {
      this.pairingRun.markCopied();
    } else {
      this.pairingRun.setProblem(this.t().phone.copyLinkError);
    }
  }

  private scrollTop(): void {
    const el = this.bodyEl()?.nativeElement;
    if (el && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: 0 });
    }
  }
}
