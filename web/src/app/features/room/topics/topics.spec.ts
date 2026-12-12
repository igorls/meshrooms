import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DataBridge } from '../../../data-plane/data-bridge';
import type { SinceYouWereAwaySummary, TopicTreeNodeView, TopicsSnapshot } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { ROOM_ID } from '../../../state/room/room-context';
import { TopicStore } from '../../../state/room/topic-store';
import { AwayStrip } from './away-strip';
import { TopicPicker } from './topic-picker';
import { TopicTree } from './topic-tree';

function node(path: string, children: readonly TopicTreeNodeView[] = [], unread = 0): TopicTreeNodeView {
  const parts = path.split('/');
  return {
    path,
    slug: parts[parts.length - 1] ?? path,
    parentPath: parts.length > 1 ? parts.slice(0, -1).join('/') : null,
    depth: parts.length,
    directCount: 1,
    totalCount: 1 + children.length,
    unreadCount: unread,
    openWorkCount: 0,
    lastActivityAt: 1_700_000_000_000,
    children,
  };
}

function snapshot(roots: readonly TopicTreeNodeView[]): TopicsSnapshot {
  const flat: TopicTreeNodeView[] = [];
  const walk = (list: readonly TopicTreeNodeView[]) => {
    for (const n of list) {
      flat.push(n);
      walk(n.children);
    }
  };
  walk(roots);
  return {
    roots,
    flat,
    counts: { totalTopics: flat.length, taggedItems: flat.length, untaggedItems: 0, activeFilter: null, activeMatchCount: 0 },
  };
}

@Component({
  imports: [TopicTree, TopicPicker, AwayStrip],
  template: `
    <mr-topic-tree roomTitle="Core" />
    <mr-topic-picker [(value)]="picked" />
    <mr-away-strip
      (openDecision)="opened.push('decision:' + $event)"
      (openMessage)="opened.push('message:' + $event)"
    />
  `,
})
class TopicsHost {
  readonly picked = signal<string | null>(null);
  readonly opened: string[] = [];
}

describe('topics', () => {
  async function setup() {
    TestBed.configureTestingModule({
      providers: [
        TopicStore,
        { provide: ROOM_ID, useValue: 'room-1' },
        { provide: DataBridge, useValue: { registerSink: () => () => undefined } },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room']);
    const store = TestBed.inject(TopicStore);
    store.applyTopics(1, snapshot([node('room-ui', [node('room-ui/spec'), node('room-ui/details')], 2), node('brand')]));
    const fixture = TestBed.createComponent(TopicsHost);
    await fixture.whenStable();
    return { fixture, store, el: fixture.nativeElement as HTMLElement };
  }

  const names = (el: HTMLElement) =>
    [...el.querySelectorAll('.mr-topic-tree__name')].map(n => n.textContent?.trim());

  it('collapses all topics without losing the selected topic or a folded branch', async () => {
    const { fixture, store, el } = await setup();
    const toggle = el.querySelector<HTMLButtonElement>('.mr-topic-tree__toggle')!;
    store.setActiveTopic('brand');
    el.querySelector<HTMLButtonElement>('.mr-topic-tree__fold')!.click();
    toggle.click();
    await fixture.whenStable();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(names(el)).toEqual([]);
    toggle.click();
    await fixture.whenStable();
    expect(names(el)).toEqual(['room-ui', 'brand']);
    expect(el.querySelector('.mr-topic-tree__item[aria-pressed=true]')?.textContent).toContain('brand');
  });

  it('shows the tree, folds a branch, and pressing a topic shows it, pressing again shows the room', async () => {
    const { fixture, store, el } = await setup();
    expect(names(el)).toEqual(['room-ui', 'spec', 'details', 'brand']);
    expect(el.querySelector('.mr-topic-tree__count.is-unread')?.textContent?.trim()).toBe('2');

    (el.querySelector('.mr-topic-tree__fold') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(names(el)).toEqual(['room-ui', 'brand']);

    const brand = [...el.querySelectorAll<HTMLButtonElement>('.mr-topic-tree__item')].find(b => b.textContent?.includes('brand'));
    brand?.click();
    await fixture.whenStable();
    expect(store.activeTopic()).toBe('brand');
    expect(brand?.getAttribute('aria-pressed')).toBe('true');
    brand?.click();
    await fixture.whenStable();
    expect(store.activeTopic()).toBeNull();
  });

  it('names a new topic from the rail, normalized, and shows it', async () => {
    const { fixture, store, el } = await setup();
    (el.querySelector('.mr-topic-tree__add') as HTMLButtonElement).click();
    await fixture.whenStable();
    const input = el.querySelector<HTMLInputElement>('mr-topic-add input');
    expect(input).not.toBeNull();
    if (!input) return;
    input.value = '#Design / Onboarding Flow';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(el.querySelector('.mr-topic-add__hint')?.textContent).toContain('#design › onboarding-flow');
    input.form?.requestSubmit();
    await fixture.whenStable();
    expect(store.activeTopic()).toBe('design/onboarding-flow');
    expect(names(el)).toContain('onboarding-flow');
  });

  it('picks a topic with the keyboard, and creates one that does not exist yet', async () => {
    const { fixture, store } = await setup();
    const trigger = document.querySelector<HTMLButtonElement>('[data-topic-picker]');
    trigger?.click();
    await fixture.whenStable();
    const search = document.querySelector<HTMLInputElement>('.mr-topic-picker__input');
    expect(search).not.toBeNull();
    if (!search) return;
    // No topic, then room-ui: ArrowDown once lands on room-ui.
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await fixture.whenStable();
    expect(fixture.componentInstance.picked()).toBe('room-ui');

    trigger?.click();
    await fixture.whenStable();
    const again = document.querySelector<HTMLInputElement>('.mr-topic-picker__input');
    if (!again) return;
    again.value = 'launch/press';
    again.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(document.querySelector('.mr-topic-picker__option.is-create')?.textContent).toContain('#launch › press');
    // The only match is the new one.
    again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await fixture.whenStable();
    expect(fixture.componentInstance.picked()).toBe('launch/press');
    expect(store.flat().some(n => n.path === 'launch/press')).toBe(true);
  });

  it('finds an existing topic typed as a name, not only as its path', async () => {
    const { fixture } = await setup();
    document.querySelector<HTMLButtonElement>('[data-topic-picker]')?.click();
    await fixture.whenStable();
    const search = document.querySelector<HTMLInputElement>('.mr-topic-picker__input');
    expect(search).not.toBeNull();
    if (!search) return;
    for (const typed of ['Room UI', 'room_ui / Spec']) {
      search.value = typed;
      search.dispatchEvent(new Event('input'));
      await fixture.whenStable();
      // It exists already, so it is offered as itself and never as a new topic.
      expect(document.querySelectorAll('.mr-topic-picker__option').length).toBeGreaterThan(0);
      expect(document.querySelector('.mr-topic-picker__option.is-create')).toBeNull();
    }
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await fixture.whenStable();
    expect(fixture.componentInstance.picked()).toBe('room-ui/spec');
  });

  it('sums up what happened while you were away and opens a highlight', async () => {
    const { fixture, store, el } = await setup();
    const away: SinceYouWereAwaySummary = {
      visible: true,
      sinceAt: 1_700_000_000_000,
      awayDurationMs: 95 * 60_000,
      unreadMessages: 12,
      directMentions: 1,
      newOutcomes: 0,
      pendingDecisions: 2,
      taskUpdates: 0,
      activeTopics: ['room-ui'],
      highlights: [
        { kind: 'decision', id: 'm-1:d-1', label: 'Ship phase 1?', authorName: 'Igor', at: 1_700_000_100_000, topicTag: 'room-ui' },
      ],
    };
    store.applyAway(1, away);
    await fixture.whenStable();
    const facts = [...el.querySelectorAll('.mr-away__fact')].map(f => f.textContent?.trim());
    expect(facts).toEqual(['2 decisions waiting', '1 mention of you', '12 new messages']);
    expect(el.querySelector('.mr-away__duration')?.textContent?.trim()).toBe('2 h');

    (el.querySelector('.mr-away__toggle') as HTMLButtonElement).click();
    await fixture.whenStable();
    (el.querySelector('.mr-away__open') as HTMLButtonElement).click();
    expect(fixture.componentInstance.opened).toEqual(['decision:m-1:d-1']);

    (el.querySelector('.mr-away button[aria-label="Dismiss"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(el.querySelector('.mr-away')).toBeNull();
  });
});
