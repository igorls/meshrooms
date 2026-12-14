import { CdkOverlayOrigin } from '@angular/cdk/overlay';
import {
  Component,
  ElementRef,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { TranslationService } from '@angular-translation-service/core';
import { Copy } from '../../platform/i18n/copy';
import { Formatters } from '../../platform/i18n/formatters';
import { AttentionStore } from '../../state/room/attention-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Icon } from '../../ui/icon/icon';
import { Popover } from '../../ui/popover/popover';
import { Tooltip } from '../../ui/tooltip/tooltip';
import { InboxPanel } from './inbox-panel';

export type { InboxItem, InboxItemKind, InboxRoom, InboxSection } from './inbox.model';

/** The badge stops counting here: past it the exact number tells nobody anything. */
const BADGE_MAX = 99;

/**
 * The bell: how much waits for the person across their rooms, and the way to the list of it (`mr-inbox-panel`).
 *
 * It reads the open room's store when there is one and the rooms' store always, so the same button serves the room
 * header, the rooms page and the phone's rooms bar. Only the button is part of the first load; the panel arrives
 * with the first opening.
 */
@Component({
  selector: 'mr-inbox',
  imports: [CdkOverlayOrigin, Icon, InboxPanel, Popover, Tooltip],
  templateUrl: './inbox.html',
  styleUrl: './inbox.css',
  host: {
    class: 'mr-inbox',
    '[class.mr-inbox--workspace]': "surface() === 'workspace'",
    '[class.mr-inbox--rail]': "surface() === 'rail'",
    '[class.mr-inbox--tab]': "surface() === 'tab'",
  },
})
export class Inbox {
  private readonly copy = inject(Copy);
  private readonly i18n = inject(TranslationService);
  private readonly formatters = inject(Formatters);
  private readonly rooms = inject(RoomsStore);
  private readonly attention = inject(AttentionStore, { optional: true });
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly text = this.copy.select('common');
  /** The bell's own copy, fetched as it is created: until it arrives the bell is named by the rail's "Needs you". */
  protected readonly own = this.copy.select('inbox');

  /**
   * What the button is drawn on: the page's surface, the navy of the rail and the rooms page's masthead, or the
   * phone's tab bar, where it is a tab like the others (the bell over its name).
   */
  readonly surface = input<'page' | 'rail' | 'tab' | 'workspace' | 'launcher'>('page');
  /** The room on the page, when there is one: its rows come from its own stores. */
  readonly roomId = input<string | null>(null);
  readonly roomTitle = input<string>('');

  readonly active = input(false);
  readonly workspaceRequested = output();
  readonly openMessage = output<string>();
  readonly openThread = output<string>();
  /** A decision's key. */
  readonly openDecision = output<string>();
  /** A task's id. */
  readonly openTask = output<string>();

  private readonly trigger = viewChild<ElementRef<HTMLButtonElement>>('trigger');

  protected readonly open = signal(false);
  protected readonly loaded = signal(false);

  constructor() {
    void this.i18n.ensureNamespaces(['inbox']).then(() => {
      this.loaded.set(true);
    });
  }
  private asked = 0;

  /**
   * The open room's own count, then for every other room what is for the person there (its digest's count, as the
   * rooms' store merges it into the room's badge) and who waits at its door: the panel's rows, counted without it.
   */
  protected readonly total = computed(() => {
    const openId = this.roomId();
    const counts = this.rooms.counts();
    let total = openId ? (this.attention?.count() ?? 0) : 0;
    for (const room of this.rooms.recent()) {
      if (room.id === openId || !Object.hasOwn(counts, room.id)) continue;
      const count = counts[room.id];
      total += count.mentions + (count.waiting?.length ?? 0);
    }
    return total;
  });

  protected readonly badge = computed(() => {
    const total = this.total();
    const shown = Math.min(total, BADGE_MAX);
    const formatted = this.formatters.current().number.format(shown);
    return total > BADGE_MAX ? `${formatted}+` : formatted;
  });

  protected readonly label = computed(() => {
    const total = this.total();
    const counted = this.loaded() && total > 0;
    return counted ? this.copy.plural(this.own().openCount, total) : this.text().shell.needsYou;
  });

  /** Opening waits for the panel's own copy, so the panel never shows without its words. */
  protected toggle(): void {
    if (this.open()) {
      this.open.set(false);
      return;
    }
    const asked = ++this.asked;
    void this.i18n.ensureNamespaces(['inbox']).then(() => {
      if (asked === this.asked) this.open.set(true);
    });
  }

  /** Close; the focus goes back to the bell when it was inside the panel and nothing else is about to take it. */
  protected close(returnFocus = true): void {
    if (!this.open()) return;
    const active = this.host.nativeElement.ownerDocument.activeElement;
    const within = !!active?.closest('mr-inbox-panel');
    this.open.set(false);
    if (returnFocus && within) this.trigger()?.nativeElement.focus({ preventScroll: true });
  }
}
