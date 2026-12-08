import { Location } from '@angular/common';
import { Component, OnInit, computed, effect, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import type { CodexDelivery } from '@domain/browser/agent-app-listing';
import { errorCodeOf } from '@domain/browser/errors';
import { LoadFailure } from '../../boot/load-failure';
import { TabTitle } from '../../boot/tab-title';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { LocalAgentsStore } from '../../state/local/local-agents-store';
import { buildRoomsBySessionMap } from '../../state/local/session-rooms';
import { Button } from '../../ui/button/button';
import { Icon } from '../../ui/icon/icon';
import { Notice } from '../../ui/notice/notice';
import { AgentAppCard } from './agent-app-card';
import { AgentAppsCopy } from './agent-apps-copy';
import type { HarnessId } from './agent-apps.model';
import { DeliveryReview } from './delivery-review';
import { Skeleton } from '../../ui/skeleton/skeleton';
import { MobileRoomsBar } from '../shell/shell';

/**
 * The agent apps on this computer (the desktop app's page only): which ones new room bindings may use, how each
 * connects, and the deliveries that need a decision. A delivery waiting on the person comes first, since it is the one
 * thing here that cannot wait. The page sits over the rooms: Close (or Escape) goes back to the room it was opened from.
 */
@Component({
  selector: 'mr-agent-apps-page',
  imports: [AgentAppCard, Button, DeliveryReview, Icon, MobileRoomsBar, Notice, Skeleton],
  providers: [AgentAppsCopy],
  templateUrl: './agent-apps-page.html',
  styleUrl: './agent-apps-page.css',
  host: {
    '(document:keydown.escape)': 'onEscape($event)',
  },
})
export class AgentAppsPage implements OnInit {
  private readonly plane = inject(DATA_PLANE);
  private readonly store = inject(LocalAgentsStore);
  private readonly copy = inject(AgentAppsCopy);
  private readonly tabTitle = inject(TabTitle, { optional: true });
  protected readonly loadFailure = inject(LoadFailure, { optional: true });
  private readonly router = inject(Router);
  private readonly location = inject(Location);

  /**
   * The rooms page this page was opened over, read while the router is still activating it: Close steps back to it in
   * history, so the browser's own Back never lands here again. Null when the page was opened directly or from
   * somewhere else.
   */
  private readonly openedFrom = this.roomsPageBefore();

  protected readonly t = this.copy.text;
  protected readonly common = this.copy.common;

  protected readonly notice = signal<string | null>(null);
  protected readonly problem = signal<string | null>(null);
  protected readonly busy = signal(false);

  protected readonly available = computed(() => !!this.plane.agentApps);
  protected readonly listing = this.store.apps;
  protected readonly sessions = this.store.sessions;
  protected readonly roomsBySession = computed(() => buildRoomsBySessionMap(this.store.agents()));

  protected readonly stats = computed(() => {
    const listing = this.listing();
    const apps = listing?.apps ?? [];
    const availableCount = apps.filter(a =>
      a.id === 'codex' && a.codexDelivery === 'desktop'
        ? !!a.desktop?.available
        : !!a.scan?.detected && a.id !== 'exec'
    ).length;
    const dueCount = (listing?.deliveries ?? []).filter(d => d.state === 'uncertain').length;
    const stats = this.t().localMachine.stats;
    return {
      available: this.copy.plural(stats.available, availableCount),
      enabled: this.copy.plural(stats.enabled, apps.filter(a => a.enabled).length),
      due: dueCount > 0 ? this.copy.plural(stats.deliveriesToReview, dueCount) : null,
    };
  });

  constructor() {
    effect(() => {
      const title = this.t().localMachine.title;
      if (typeof title === 'string' && title) {
        this.tabTitle?.setBaseTitle(title);
      }
    });
  }

  ngOnInit(): void {
    void this.load();
  }

  /** Back to the room this page was opened from, or to the rooms list. */
  protected close(): void {
    if (this.openedFrom) this.location.back();
    else void this.router.navigateByUrl('/rooms');
  }

  /** Escape closes the page, unless a popup, dialog or field is using the key. */
  protected onEscape(event: Event): void {
    if (event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable], [role="combobox"], [role="listbox"], dialog')) return;
    if (document.querySelector('dialog[open], .cdk-overlay-pane:not(:empty)')) return;
    event.preventDefault();
    this.close();
  }

  protected reloadPage(): void {
    this.loadFailure?.reload();
  }

  protected async refresh(): Promise<void> {
    this.busy.set(true);
    try {
      await this.load();
    } finally {
      this.busy.set(false);
    }
  }

  protected async onSessionsWanted(harness: HarnessId): Promise<void> {
    await this.store.loadSessions(harness);
    this.reportStoreError();
  }

  protected async onConfigureApp(event: {
    readonly id: HarnessId;
    readonly enabled: boolean;
    readonly codexDelivery?: CodexDelivery;
  }): Promise<void> {
    await this.save(
      () =>
        this.store.configureApp(event.id, {
          enabled: event.enabled,
          ...(event.codexDelivery !== undefined ? { codexDelivery: event.codexDelivery } : {}),
        }),
      this.t().localMachine.savedNotice
    );
  }

  protected async onResolveDelivery(event: {
    readonly id: string;
    readonly action: 'received' | 'retry';
  }): Promise<void> {
    await this.save(
      () => this.store.resolveDelivery(event.id, event.action),
      this.t().localMachine.deliveryResolvedNotice
    );
  }

  private roomsPageBefore(): string | null {
    const from = this.router.currentNavigation()?.previousNavigation?.finalUrl;
    if (!from) return null;
    const url = this.router.serializeUrl(from);
    return /^\/(rooms|r\/[^/?#]+)([?#].*)?$/.test(url) ? url : null;
  }

  /** Reads the apps, the harness scan and the agents, then again every sessions list already on the page. */
  private async load(): Promise<void> {
    this.problem.set(null);
    const listed = Object.keys(this.sessions()) as HarnessId[];
    await Promise.all([
      this.store.refresh(true),
      this.store.refreshHarnesses(),
      this.store.refreshApps(),
      ...listed.map(harness => this.store.loadSessions(harness)),
    ]);
    this.reportStoreError();
  }

  private async save(change: () => Promise<void>, saved: string): Promise<void> {
    this.busy.set(true);
    this.notice.set(null);
    this.problem.set(null);
    try {
      await change();
      if (!this.reportStoreError()) this.notice.set(saved);
    } finally {
      this.busy.set(false);
    }
  }

  private reportStoreError(): boolean {
    const error = this.store.error();
    if (!error) return false;
    const fallback = this.t().localMachine.appsUnavailable;
    const code = errorCodeOf(error);
    const mapped = code ? this.copy.errorMessage(code, '') : '';
    this.problem.set(mapped || (error instanceof Error && error.message ? error.message : fallback));
    return true;
  }
}
