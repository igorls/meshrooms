import { Component, computed, inject, output, signal } from '@angular/core';
import { TranslationService, type TranslationNamespaces } from '@angular-translation-service/core';
import {
  NOTIFY_CATALOG,
  NOTIFY_SOUNDS,
  NOTIFY_TIERS,
  clockToMinutes,
  minutesToClock,
  notifyKindOn,
  notifyKindsFor,
  pauseUntil,
  type NotifyKind,
  type NotifyLevel,
  type NotifySound,
  type NotifyTier,
} from '@domain/browser/notify-catalog';
import { Copy } from '../../platform/i18n/copy';
import { Formatters } from '../../platform/i18n/formatters';
import { Notifier } from '../../platform/notifier';
import { PwaService } from '../../platform/pwa.service';
import { NotifySettingsStore } from '../../state/notify/notify-settings-store';
import { NotifyWatch } from '../../state/notify/notify-watch';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { CheckboxRow } from '../../ui/checkbox-row/checkbox-row';
import { Field } from '../../ui/field/field';
import { Icon } from '../../ui/icon/icon';
import { Notice } from '../../ui/notice/notice';
import { Select } from '../../ui/select/select';
import type { SelectOption } from '../../ui/select/select.model';
import { SettingsHeader } from './settings-header';

type KindCopy = TranslationNamespaces['notify']['kinds'];
/** Where each kind's words are in the catalogue; a kind decided per room has no switch, and no words here. */
const KIND_COPY: Record<NotifyKind, keyof KindCopy | null> = {
  'agent-request': 'agentRequest',
  'join-request': 'joinRequest',
  approval: 'approval',
  'agent-stopped': 'agentStopped',
  'agent-security': 'agentSecurity',
  mention: 'mention',
  reply: 'reply',
  'needs-person': 'needsPerson',
  decision: 'decision',
  task: 'task',
  'agent-unreachable': 'agentUnreachable',
  admitted: 'admitted',
  message: null,
  'agents-live': 'agentsLive',
  'room-closed': 'roomClosed',
  'remote-control': 'remoteControl',
  update: 'update',
  service: 'service',
  'decision-closed': 'decisionClosed',
  'member-joined': 'memberJoined',
};

interface KindRow {
  readonly kind: NotifyKind;
  readonly title: string;
  readonly detail: string;
  readonly on: boolean;
  readonly locked: boolean;
}

interface TierGroup {
  readonly tier: NotifyTier;
  readonly title: string;
  readonly hint: string;
  readonly rows: readonly KindRow[];
}

interface RoomRow {
  readonly id: string;
  readonly title: string;
  readonly level: NotifyLevel;
  readonly label: string;
}

/** What the page says about whether notifications can reach the person at all. */
type Reach = 'on' | 'ask' | 'blocked' | 'unsupported' | 'app-missing';

/**
 * Settings, Notifications: what Meshrooms may tell the person outside the page, here. "Here" is the desktop app on
 * its own page and this browser on the hosted site, and the page says which. Every kind the catalogue offers that
 * surface has a switch, on unless turned off; kinds that guard the computer are shown on and can't be changed.
 */
@Component({
  selector: 'mr-notifications-page',
  imports: [Button, CheckboxRow, Field, Icon, Notice, Select, SettingsHeader],
  templateUrl: './notifications-page.html',
  styleUrl: './notifications-page.css',
})
export class NotificationsPage {
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);
  private readonly notifier = inject(Notifier);
  private readonly watch = inject(NotifyWatch);
  private readonly rooms = inject(RoomsStore);
  private readonly prefs = inject(PrefsStore);
  private readonly pwa = inject(PwaService);
  protected readonly store = inject(NotifySettingsStore);

  readonly closeRequested = output();
  protected readonly home = this.copy.select('home');
  protected readonly text = this.copy.select('notify');
  protected readonly common = this.copy.select('common');
  protected readonly isDesktop = this.store.surface === 'desktop';
  /** The page's own copy arrives with its first opening. */
  protected readonly ready = signal(false);
  protected readonly testState = signal<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  protected readonly settings = this.store.settings;

  protected readonly reach = computed<Reach>(() => {
    if (this.isDesktop) return this.store.appPosts() ? 'on' : 'app-missing';
    const permission = this.notifier.permission();
    return permission === 'granted' ? 'on' : permission === 'denied' ? 'blocked' : permission === 'default' ? 'ask' : 'unsupported';
  });
  /** An iPhone or iPad browser shows notifications only for the app on the Home Screen. */
  protected readonly needsHomeScreen = computed(() => !this.isDesktop && this.reach() === 'unsupported' && this.pwa.isIosInstallHint());
  /** This browser is paired with the desktop app, which tells the person about the rooms it is online in. */
  protected readonly appQuiet = computed(() => !this.isDesktop && this.prefs.paired());

  protected readonly groups = computed<readonly TierGroup[]>(() => {
    const t = this.text(), settings = this.settings(), offered = notifyKindsFor(this.store.surface);
    const heads: Record<NotifyTier, readonly [string, string]> = {
      urgent: [t.tiers.urgent, t.tiers.urgentHint],
      'for-you': [t.tiers.forYou, t.tiers.forYouHint],
      info: [t.tiers.info, t.tiers.infoHint],
    };
    return NOTIFY_TIERS.flatMap(tier => {
      const rows = offered[tier].flatMap((kind): KindRow[] => {
        const key = KIND_COPY[kind];
        if (!key) return [];
        const words = t.kinds[key];
        return [{ kind, title: words.title, detail: words.detail, on: notifyKindOn(settings, kind), locked: NOTIFY_CATALOG[kind].locked === true }];
      });
      return rows.length ? [{ tier, title: heads[tier][0], hint: heads[tier][1], rows }] : [];
    });
  });

  protected readonly roomRows = computed<readonly RoomRow[]>(() => {
    const label = this.text().rooms.levelLabel;
    this.store.levels();
    return this.rooms.recent().map(room => ({
      id: room.id,
      title: room.title,
      level: this.store.levelOf(room.id),
      label: this.copy.format(label, { room: room.title }),
    }));
  });

  protected readonly levelOptions = computed<readonly SelectOption<NotifyLevel>[]>(() => {
    const levels = this.text().rooms.levels;
    return [
      { value: 'mentions', label: levels.mentions },
      { value: 'all', label: levels.all },
      { value: 'off', label: levels.off },
    ];
  });

  protected readonly soundOptions = computed<readonly SelectOption<NotifySound>[]>(() => {
    const sounds = this.text().options.sounds;
    return NOTIFY_SOUNDS.map(value => ({ value, label: sounds[value] }));
  });

  protected readonly quietFrom = computed(() => minutesToClock(this.settings().quiet.from));
  protected readonly quietTo = computed(() => minutesToClock(this.settings().quiet.to));

  protected readonly pausedText = computed(() => {
    const until = this.store.pausedUntil();
    if (!until) return '';
    const f = this.formatters.current(), at = new Date(until);
    // Until tomorrow says which day; within the day the hour is enough.
    const time = until - Date.now() > 12 * 60 * 60_000 ? `${f.shortDate.format(at)}, ${f.time.format(at)}` : f.time.format(at);
    return this.copy.format(this.text().pause.until, { time });
  });

  protected readonly statusText = computed(() => {
    const t = this.text().state;
    if (this.store.saveFailed()) return '';
    return this.store.saved() ? t.saved : '';
  });

  constructor() {
    void inject(TranslationService)
      .ensureNamespaces(['notify'])
      .then(() => {
        this.ready.set(true);
      });
    this.notifier.refresh();
    // The tray may have paused them, or another window changed them, since the page was loaded.
    if (this.isDesktop) void this.store.load();
  }

  protected retry(): void {
    void this.store.load();
  }

  protected turnOn(): void {
    void this.watch.turnOn();
  }

  protected async sendTest(): Promise<void> {
    if (this.testState() === 'sending') return;
    this.testState.set('sending');
    try {
      this.testState.set((await this.watch.test()) ? 'sent' : 'failed');
    } catch {
      this.testState.set('failed');
    }
  }

  protected setEnabled(enabled: boolean): void {
    this.store.update({ enabled });
  }

  protected setKind(kind: NotifyKind, on: boolean): void {
    this.store.setKind(kind, on);
  }

  protected setLevel(roomId: string, level: NotifyLevel | null): void {
    if (!level || level === this.store.levelOf(roomId)) return;
    void this.store.setLevel(roomId, level).catch(() => undefined);
  }

  protected setSound(sound: NotifySound | null): void {
    if (sound && sound !== this.settings().sound) this.store.update({ sound });
  }

  protected setPreviews(previews: boolean): void {
    this.store.update({ previews });
  }

  protected setBadge(badge: boolean): void {
    this.store.update({ badge });
  }

  protected setQuiet(enabled: boolean): void {
    this.store.update({ quiet: { ...this.settings().quiet, enabled } });
  }

  protected setQuietTime(edge: 'from' | 'to', event: Event): void {
    const minutes = clockToMinutes((event.target as HTMLInputElement).value);
    if (minutes === undefined || minutes === this.settings().quiet[edge]) return;
    this.store.update({ quiet: { ...this.settings().quiet, [edge]: minutes } });
  }

  protected pause(choice: 'hour' | 'tomorrow'): void {
    this.store.update({ pausedUntil: pauseUntil(choice, Date.now()) });
  }

  protected resume(): void {
    this.store.update({ pausedUntil: 0 });
  }
}
