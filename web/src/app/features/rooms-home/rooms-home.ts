import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { ElementRef, Component, afterNextRender, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { TranslationService } from '@angular-translation-service/core';
import { parsePhoneFragment, type PhoneLink } from '@domain/browser/phone-pairing';
import { DeferError } from '../../boot/defer-error';
import { ENTRY_CONTEXT } from '../../boot/entry-context';
import { LoadFailure } from '../../boot/load-failure';
import { TabTitle } from '../../boot/tab-title';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Frames } from '../../platform/frames';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { PwaService } from '../../platform/pwa.service';
import { AccountSignInStore } from '../../state/prefs/account-sign-in-store';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomTones } from '../../state/prefs/room-tones';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { DialogService } from '../../ui/dialog/dialog';
import { Disclosure } from '../../ui/disclosure/disclosure';
import { Icon } from '../../ui/icon/icon';
import { RichText } from '../../ui/rich-text/rich-text';
import { CreateRoom } from '../create-room/create-room';
import { GetRoom } from '../get-room/get-room';
import { openDesktopPairingDialog } from '../desktop-pairing/desktop-pairing-dialog';
import { PhoneCodeEntry, PhoneLanding } from '../phone/phone';
import { Inbox, RoomsShell } from '../shell/shell';
import { HomeMesh, type HomeMeshGate } from './home-mesh';
import { RecentRooms } from './recent-rooms';

export { RecentRooms } from './recent-rooms';

const NUDGE_DISMISSED_PREF = 'desktop-nudge-dismissed';

function parseIncomingPhone(raw: string | null | undefined): PhoneLink | 'invalid' | null {
  if (raw === null || raw === undefined) return null;
  const fragment = raw.startsWith('pair=') || raw.startsWith('#pair=') ? raw : `pair=${raw}`;
  return parsePhoneFragment(fragment) ?? 'invalid';
}

@Component({
  selector: 'mr-rooms-home',
  imports: [
    NgTemplateOutlet,
    Button,
    Icon,
    HomeMesh,
    Inbox,
    DeferError,
    Disclosure,
    RichText,
    RoomsShell,
    CreateRoom,
    GetRoom,
    RecentRooms,
    PhoneCodeEntry,
    PhoneLanding,
  ],
  templateUrl: './rooms-home.html',
  styleUrl: './rooms-home.css',
})
export class RoomsHome {
  private readonly doc = inject(DOCUMENT);
  private readonly plane = inject(DATA_PLANE);
  private readonly entry = inject(ENTRY_CONTEXT, { optional: true });
  private readonly i18n = inject(TranslationService);
  private readonly tabTitle = inject(TabTitle);
  private readonly loadFailure = inject(LoadFailure);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly pendingAccount = inject(AccountSignInStore);
  protected readonly rooms = inject(RoomsStore);
  protected readonly prefs = inject(PrefsStore);
  protected readonly pwa = inject(PwaService);
  private readonly tones = inject(RoomTones);
  private readonly dialogs = inject(DialogService);
  private readonly frames = inject(Frames);
  private readonly route = inject(ActivatedRoute);

  protected readonly text = this.copy.select('home');
  protected readonly common = this.copy.select('common');
  protected readonly isLocal = this.plane.isLocal;
  protected readonly pairingReady = signal(false);

  private readonly createDetails = viewChild<ElementRef<HTMLDetailsElement>>('createDetails');
  /** The questions that start the first room: the masthead draws their steps. */
  protected readonly flowForm = viewChild<CreateRoom>('flowForm');
  /** The create form on the page, as steps or in the dashed row: the map follows what it is doing. */
  protected readonly createForm = viewChild(CreateRoom);
  /** The rail tone the room being created will keep. */
  protected readonly seatTone = computed(() => {
    const form = this.createForm();
    return form ? this.tones.tone(form.draftId()) : null;
  });
  /** The invite as a gate on the map, while its question is the one on screen. */
  protected readonly gate = computed<HomeMeshGate>(() => {
    const form = this.flowForm();
    if (form?.current() !== 'invite') return 'none';
    return form.inviteRefused() ? 'refused' : 'shut';
  });

  /** The room under the pointer or the keyboard focus in the list: the map lights it, and the masthead takes its tone. */
  protected readonly hotRoom = signal<string | null>(null);
  /** With no room under the pointer, the masthead takes the tone of the room being named. */
  protected readonly hotTone = computed(() => {
    const id = this.hotRoom();
    if (id !== null) return this.tones.tone(id);
    return this.seatShown() && this.draftTitle().trim() ? this.seatTone() : null;
  });

  /** Arrived from the site's "Get a room" (/rooms?new): the room is made at once, and this page stands aside for it. */
  protected readonly getRoom = this.route.snapshot.queryParamMap.has('new');

  protected readonly createOpen = signal(false);
  /** The room name as it is typed, so the map can seat the room before it exists. */
  protected readonly draftTitle = signal('');
  /** The map draws a seat for the room being created whenever its form is on the page. */
  protected readonly seatShown = computed(
    () => this.createOpen() || this.rooms.recent().length === 0
  );

  protected readonly inviteRequired = signal(false);
  protected readonly roomService = signal<string | undefined>(undefined);
  /** The room service takes a BentoKit sign-in where it asks for an invite (the hosted site only). */
  protected readonly accountSignIn = computed(
    () => !this.isLocal && this.rooms.health()?.accountSignIn === true && Boolean(this.plane.account)
  );
  protected readonly signingInAccount = signal(false);
  protected readonly accountSignInError = signal('');
  /** The desktop app's row under the rooms, until the person closes it on this browser. */
  protected readonly nudgeDismissed = signal(this.prefs.readLocalPref(NUDGE_DISMISSED_PREF) === true);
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

    // Opening the form puts the caret in its first empty field.
    let wasOpen = false;
    effect(() => {
      const open = this.createOpen();
      const details = this.createDetails()?.nativeElement;
      if (open && !wasOpen && details) {
        untracked(() => {
          // The form only takes focus once it has started to show, which is a frame or two after it opens.
          let tries = 0;
          const focusField = (): void => {
            const fields = Array.from(details.querySelectorAll<HTMLInputElement>('input'));
            const field = fields.find(candidate => !candidate.value) ?? fields.at(0);
            if (!field || !details.open) return;
            field.focus({ preventScroll: true });
            if (details.ownerDocument.activeElement !== field && ++tries < 12) this.frames.next(focusField);
          };
          this.frames.next(focusField);
        });
      }
      wasOpen = open;
    });

    // What the room service asks for, each time it is asked: Settings asks again after a sign-in brought access back.
    effect(() => {
      const health = this.rooms.health();
      if (!health) return;
      this.inviteRequired.set(health.inviteRequired === true);
      if (health.roomService) this.roomService.set(health.roomService);
    });

    afterNextRender(() => {
      if (this.isLocal) return;
      // A return from the identity service is finished in Settings, where the account is.
      if (this.entry?.accountCallback) {
        this.openSettings();
      } else if (this.entry?.desktopAppHash || this.route.snapshot.fragment === 'desktop-app') {
        this.openDesktopApp();
      }
    });
  }

  protected async boot(): Promise<void> {
    try {
      await this.rooms.ensureStarted();
      void this.rooms.refreshHealth().catch(() => undefined);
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

  protected dismissNudge(): void {
    this.prefs.writeLocalPref(NUDGE_DISMISSED_PREF, true);
    this.nudgeDismissed.set(true);
  }

  protected installApp(): void {
    void this.pwa.promptInstall();
  }

  protected dismissInstall(): void {
    this.pwa.dismissInstall();
  }

  /** Starts BentoKit Account sign-in directly from the fresh-device home screen. */
  protected async signInWithAccount(): Promise<void> {
    const account = this.plane.account;
    if (!account || this.signingInAccount()) return;
    this.signingInAccount.set(true);
    this.accountSignInError.set('');
    try {
      const url = await account.login();
      const state = new URL(url).searchParams.get('state');
      if (state) this.pendingAccount.remember(state);
      this.doc.defaultView?.location.assign(url);
    } catch (err) {
      this.accountSignInError.set(this.errorCopy.messageFor(err));
      this.signingInAccount.set(false);
    }
  }

  /** Settings, for a phone, which has no rail to open them from. */
  protected openSettings(): void {
    void Promise.all([this.i18n.ensureNamespaces(['home', 'pairing']), import('../settings/settings-dialog')]).then(
      ([, { openSettingsDialog }]) => {
        openSettingsDialog(this.dialogs);
      },
      (err: unknown) => {
        this.loadFailure.fromChunk(err);
      }
    );
  }

  /** The desktop app's dialog: why to use it, its installer, and pairing this browser with it. */
  protected openDesktopApp(): void {
    void this.i18n.ensureNamespaces(['pairing']).then(() => {
      openDesktopPairingDialog(this.dialogs);
    });
  }

  /** Connects a phone to the user's recent rooms from /rooms without opening a room first. */
  protected openConnectPhone(): void {
    const recent = this.rooms.recent();
    const device = this.rooms.pairingDevice();
    if (recent.length === 0 || !device) return;
    void Promise.all([this.i18n.ensureNamespaces(['pairing']), import('../phone/phone-dialog')]).then(
      ([, { openPhoneDialog }]) => {
        openPhoneDialog(this.dialogs, {
          rooms: recent,
          name: this.rooms.name(),
          device,
        });
      },
      (err: unknown) => {
        this.loadFailure.fromChunk(err);
      }
    );
  }
}
