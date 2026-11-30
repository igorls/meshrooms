import { ElementRef, Component, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { TranslationService } from '@angular-translation-service/core';
import { parsePhoneFragment, type PhoneLink } from '@domain/browser/phone-pairing';
import { DeferError } from '../../boot/defer-error';
import { ENTRY_CONTEXT } from '../../boot/entry-context';
import { LoadFailure } from '../../boot/load-failure';
import { TabTitle } from '../../boot/tab-title';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { DialogService } from '../../ui/dialog/dialog';
import { Disclosure } from '../../ui/disclosure/disclosure';
import { RichText } from '../../ui/rich-text/rich-text';
import { openDesktopPairingDialog } from '../desktop-pairing/desktop-pairing-dialog';
import { PhoneCodeEntry, PhoneLanding } from '../phone/phone';
import { LocalePicker, RoomsShell, ThemePicker } from '../shell/shell';
import { CreateRoom } from './create-room';
import { RecentRooms } from './recent-rooms';

export { RecentRooms } from './recent-rooms';

function parseIncomingPhone(raw: string | null | undefined): PhoneLink | 'invalid' | null {
  if (raw === null || raw === undefined) return null;
  const fragment = raw.startsWith('pair=') || raw.startsWith('#pair=') ? raw : `pair=${raw}`;
  return parsePhoneFragment(fragment) ?? 'invalid';
}

@Component({
  selector: 'mr-rooms-home',
  imports: [
    Button,
    DeferError,
    Disclosure,
    RichText,
    RoomsShell,
    LocalePicker,
    ThemePicker,
    CreateRoom,
    RecentRooms,
    PhoneCodeEntry,
    PhoneLanding,
  ],
  templateUrl: './rooms-home.html',
  styleUrl: './rooms-home.css',
})
export class RoomsHome {
  private readonly plane = inject(DATA_PLANE);
  private readonly entry = inject(ENTRY_CONTEXT, { optional: true });
  private readonly i18n = inject(TranslationService);
  private readonly tabTitle = inject(TabTitle);
  private readonly loadFailure = inject(LoadFailure);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  protected readonly rooms = inject(RoomsStore);
  protected readonly prefs = inject(PrefsStore);
  private readonly dialogs = inject(DialogService);

  protected readonly text = this.copy.select('home');
  protected readonly common = this.copy.select('common');
  protected readonly isLocal = this.plane.isLocal;
  protected readonly pairingReady = signal(false);

  private readonly desktopSection = viewChild<ElementRef<HTMLElement>>('desktopSection');

  protected readonly inviteRequired = signal(false);
  protected readonly roomService = signal<string | undefined>(undefined);
  protected readonly typedPhone = signal<PhoneLink | undefined>(undefined);
  protected readonly phoneDismissed = signal(false);

  private readonly incomingPhone = signal<PhoneLink | 'invalid' | null>(
    parseIncomingPhone(this.entry?.pairLink)
  );

  protected readonly activePhoneLink = computed<PhoneLink | 'invalid' | null>(() => {
    if (this.isLocal || this.phoneDismissed()) return null;
    return this.typedPhone() ?? this.incomingPhone();
  });

  protected readonly usingTypedCode = computed(() => Boolean(this.typedPhone()));

  protected readonly hasStartError = computed(
    () => Boolean(this.rooms.startError()) && !this.rooms.started()
  );

  protected readonly startUpgradeRequired = computed(() => {
    const err = this.rooms.startError();
    if (!err || typeof err !== 'object') return false;
    const rec = err as { code?: unknown; status?: unknown };
    return rec.code === 'upgrade-required' || rec.status === 426;
  });

  protected readonly startSignInRequired = computed(() => {
    const err = this.rooms.startError();
    if (!err || typeof err !== 'object') return false;
    const rec = err as { code?: unknown };
    return rec.code === 'local-session-expired' || rec.code === 'local-sign-in-link-failed';
  });

  protected readonly startErrorMessage = computed(() => {
    const err = this.rooms.startError();
    return err ? this.errorCopy.messageFor(err) : '';
  });

  protected readonly recoveryHeading = computed(() => {
    const t = this.text();
    if (this.startUpgradeRequired()) return this.common().notices.updateAvailable;
    if (this.startSignInRequired()) return t.unavailableSignIn;
    return this.isLocal ? t.unavailableLocal : t.unavailableHosted;
  });

  constructor() {
    this.tabTitle.setBaseTitle(null);
    this.rooms.setOpenRoom(null, false);

    if (!this.isLocal) {
      void this.i18n.ensureNamespaces(['pairing']).then(
        () => {
          this.pairingReady.set(true);
        },
        (err: unknown) => {
          this.loadFailure.fromChunk(err);
        }
      );
    }

    void this.boot();

    afterNextRender(() => {
      if (this.entry?.desktopAppHash) {
        this.desktopSection()?.nativeElement.scrollIntoView({ block: 'start' });
      }
    });
  }

  protected async boot(): Promise<void> {
    try {
      await this.rooms.ensureStarted();
      void this.rooms
        .refreshHealth()
        .then(health => {
          if (health.inviteRequired === true) {
            this.inviteRequired.set(true);
          }
          if (health.roomService) {
            this.roomService.set(health.roomService);
          }
        })
        .catch(() => undefined);
    } catch {
      // Captured in RoomsStore.startError and rendered in the recovery view.
    }
  }

  protected reload(): void {
    this.loadFailure.reload();
  }

  protected onTypedPhone(link: PhoneLink): void {
    this.phoneDismissed.set(false);
    this.typedPhone.set(link);
  }

  protected leavePhone(): void {
    this.phoneDismissed.set(true);
    this.typedPhone.set(undefined);
    this.incomingPhone.set(null);
  }

  protected markInviteNeeded(): void {
    this.inviteRequired.set(true);
  }

  /** The desktop app's dialog: why to use it, its installer, and pairing this browser with it. */
  protected openDesktopApp(): void {
    void this.i18n.ensureNamespaces(['pairing']).then(() => {
      openDesktopPairingDialog(this.dialogs);
    });
  }
}
