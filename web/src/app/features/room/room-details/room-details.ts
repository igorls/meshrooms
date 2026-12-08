import { Tab, TabContent, TabList, TabPanel, Tabs } from '@angular/aria/tabs';
import {
  Component,
  DestroyRef,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import type { BrowserMember } from '@domain/browser/protocol';
import type { DetailsTab } from '@domain/browser/work-stream';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { PaneCopy } from '../side-pane/shared/shared';
import type { ReplyAuthorLink } from './agent-row';
import { MembersTab } from './members-tab';
import { RulesTab } from './rules-tab';
import { SharedTab, type SharedMessageSource } from './shared-tab';
import { YouTab } from './you-tab';

export { AgentRow, type AgentWorkDetail, type ReplyAuthorLink } from './agent-row';
export { FloorControl } from './floor-control';
export { MembersTab } from './members-tab';
export { NotificationLevel } from './notification-level';
export { PersonRow } from './person-row';
export { RulesTab } from './rules-tab';
export { SharedTab, type SharedFileItem, type SharedMessageSource } from './shared-tab';
export { YouTab } from './you-tab';

const TAB_ORDER: readonly DetailsTab[] = ['members', 'shared', 'rules', 'you'];

/** A CSS time in milliseconds: the built stylesheet writes `280ms` as `.28s`. */
function toMs(time: string): number {
  const value = parseFloat(time);
  if (!Number.isFinite(value)) return 0;
  return time.trim().endsWith('ms') ? value : value * 1000;
}

interface DetailsTabItem {
  readonly id: DetailsTab;
  readonly label: string;
}

@Component({
  selector: 'mr-room-details',
  imports: [Tabs, TabList, Tab, TabPanel, TabContent, MembersTab, SharedTab, RulesTab, YouTab],
  templateUrl: './room-details.html',
  styleUrl: './room-details.css',
})
export class RoomDetails {
  private readonly paneCopy = inject(PaneCopy);
  private readonly sidePanel = inject(SidePanelStore, { optional: true });
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly tabList = viewChild<ElementRef<HTMLElement>>('tabList');

  protected readonly t = this.paneCopy.text;

  readonly roomIdInput = input<string | undefined>(undefined);
  readonly tabOverride = input<DetailsTab | undefined>(undefined);
  readonly active = input<boolean>(true);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly replyAuthorsByMember = input<Readonly<Record<string, readonly ReplyAuthorLink[]>>>({});
  readonly sharedMessagesOverride = input<readonly SharedMessageSource[] | null>(null);

  readonly tabChanged = output<DetailsTab>();
  readonly connectAgent = output();
  readonly replaceAgent = output<BrowserMember>();
  readonly connectPhone = output();
  readonly desktopPairingActiveChange = output<boolean>();
  readonly openTask = output<string>();
  readonly showMessage = output<string>();
  readonly openSessions = output<string>();
  readonly openAudit = output();
  readonly notice = output<string>();

  protected readonly activeTab = computed<DetailsTab>(
    () => this.tabOverride() ?? this.sidePanel?.panel().tab ?? 'members'
  );

  protected readonly tabs = computed<readonly DetailsTabItem[]>(() => {
    const labels = this.t().roomDetails.tabs;
    return [
      { id: 'members', label: labels.members },
      { id: 'shared', label: labels.shared },
      { id: 'rules', label: labels.rules },
      { id: 'you', label: labels.you },
    ];
  });

  /** The tab the underline and content were last shown for, to tell which way the person moved. */
  private shownTab: DetailsTab | undefined;
  /** The underline couldn't be measured (the panel was closed): it is put back in place without sliding. */
  private indicatorStale = true;

  constructor() {
    afterRenderEffect(() => {
      const tab = this.activeTab();
      this.tabs();
      const list = this.tabList()?.nativeElement;
      if (!list) return;
      const from = this.shownTab;
      const moved = from !== undefined && from !== tab && list.clientWidth > 0;
      this.shownTab = tab;
      this.placeIndicator(list, tab, moved);
      if (moved) this.bringInPanel(list, tab, TAB_ORDER.indexOf(tab) > TAB_ORDER.indexOf(from));
    });

    // The window, the panel's width or the labels' font change where the tabs are: the underline follows at once.
    const ResizeObserverImpl = this.host.nativeElement.ownerDocument.defaultView?.ResizeObserver;
    if (ResizeObserverImpl) {
      const observer = new ResizeObserverImpl(() => {
        const list = this.tabList()?.nativeElement;
        if (list) this.placeIndicator(list, this.activeTab(), false);
      });
      afterRenderEffect(() => {
        const list = this.tabList()?.nativeElement;
        if (list) observer.observe(list);
      });
      inject(DestroyRef).onDestroy(() => {
        observer.disconnect();
      });
    }
  }

  // The tab list can tell of a change while this view is still drawing the last one, so its tab and panel are found by
  // their place in the order rather than by which one is marked open yet.
  private placeIndicator(list: HTMLElement, tab: DetailsTab, slide: boolean): void {
    const active = list.querySelectorAll<HTMLElement>('.mr-room-details__tab').item(TAB_ORDER.indexOf(tab)) as
      | HTMLElement
      | null;
    if (!active || list.clientWidth === 0) {
      this.indicatorStale = true;
      return;
    }
    const rtl = getComputedStyle(list).direction === 'rtl';
    // Placed from the list's inline start: the left edge, or the right one right to left.
    const x = rtl ? active.offsetLeft + active.offsetWidth - list.clientWidth : active.offsetLeft;
    list.classList.toggle('is-indicator-moving', slide && !this.indicatorStale);
    list.style.setProperty('--tab-x', `${String(x)}px`);
    list.style.setProperty('--tab-w', `${String(active.offsetWidth)}px`);
    list.classList.add('has-indicator');
    this.indicatorStale = false;
  }

  /** The chosen tab's content arrives from the side the person moved towards. */
  private bringInPanel(list: HTMLElement, tab: DetailsTab, forward: boolean): void {
    const panel = this.host.nativeElement
      .querySelectorAll<HTMLElement>('.mr-room-details__panel')
      .item(TAB_ORDER.indexOf(tab)) as HTMLElement | null;
    if (!panel || typeof panel.animate !== 'function') return;
    const style = getComputedStyle(list);
    const duration = toMs(style.getPropertyValue('--dur-tab-content'));
    if (duration <= 0) return;
    const shift = parseFloat(style.getPropertyValue('--tab-shift')) || 0;
    const towardsEnd = forward !== (style.direction === 'rtl');
    panel.animate(
      [
        { opacity: 0, translate: `${String(towardsEnd ? shift : -shift)}px 0` },
        { opacity: 1, translate: '0 0' },
      ],
      { duration, easing: style.getPropertyValue('--ease-arrive').trim() || 'ease-out' }
    );
  }

  protected onTabChange(next: string | undefined): void {
    if (next === 'members' || next === 'shared' || next === 'rules' || next === 'you') {
      this.tabChanged.emit(next);
      if (this.tabOverride() === undefined) {
        this.sidePanel?.setDetailsTab(next);
      }
    }
  }
}
