import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DataBridge } from '../../../data-plane/data-bridge';
import type { TopicTreeNodeView } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { LayoutState } from '../../../platform/layout-state';
import { ROOM_ID } from '../../../state/room/room-context';
import { TopicStore } from '../../../state/room/topic-store';
import { TopicBar } from './topic-bar';
import { TopicTree } from './topic-tree';

/* The open room's topics as the rail holds them: a narrow column that clips what overflows its width. */
@Component({
  imports: [TopicTree],
  template: `<div class="rail"><mr-topic-tree roomTitle="Core" /></div>`,
  styles: `.rail { inline-size: 200px; overflow-x: clip; }`,
})
class RailHost {}

/* A phone's room: the topic bar above the conversation, as wide as a small phone less its gutters. */
@Component({
  imports: [TopicBar],
  template: `<div class="phone"><mr-topic-bar /></div>`,
  styles: `.phone { inline-size: 343px; overflow-x: clip; --focus-ring-width: 3px; --focus-ring-offset: 3px; --space-1: 4px; --space-3: 12px; --room-gutter: 16px; }`,
})
class PhoneHost {}

function node(path: string): TopicTreeNodeView {
  return {
    path,
    slug: path,
    parentPath: null,
    depth: 1,
    directCount: 1,
    totalCount: 1,
    unreadCount: 0,
    openWorkCount: 0,
    lastActivityAt: 1_700_000_000_000,
    children: [],
  };
}

async function setup(phone: boolean, topics = phone) {
  TestBed.configureTestingModule({
    providers: [
      TopicStore,
      { provide: ROOM_ID, useValue: 'room-1' },
      { provide: DataBridge, useValue: { registerSink: () => () => undefined } },
      { provide: LayoutState, useValue: { compact: signal(phone), coarse: signal(phone), paneBeside: signal(!phone) } },
      provideTranslation({ defaultLang: 'en', supportedLangs: ['en', 'pt-BR'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
    ],
  });
  await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room']);
  const store = TestBed.inject(TopicStore);
  if (topics) {
    const flat = [node('brand'), node('release')];
    store.applyTopics(1, {
      roots: flat,
      flat,
      counts: { totalTopics: 2, taggedItems: 2, untaggedItems: 0, activeFilter: null, activeMatchCount: 0 },
    });
  }
  const fixture = TestBed.createComponent(phone ? PhoneHost : RailHost);
  await fixture.whenStable();
  return { fixture, store, el: fixture.nativeElement as HTMLElement };
}

const rect = (el: HTMLElement, selector: string) => (el.querySelector(selector) as HTMLElement).getBoundingClientRect();

describe('naming a topic', () => {
  it('in the rail, keeps the whole field, its border and its button inside the rail', async () => {
    const { fixture, el } = await setup(false);
    (el.querySelector('.mr-topic-tree__empty') as HTMLButtonElement).click();
    await fixture.whenStable();

    expect(rect(el, '.mr-topic-add__field').right).toBeLessThanOrEqual(rect(el, '.rail').right);
    expect(rect(el, '.mr-topic-add__submit').right).toBeLessThan(rect(el, '.mr-topic-add__field').right);
  });

  it('on a phone, from the + at the end of the topic chips, and shows the room in that topic', async () => {
    const { fixture, store, el } = await setup(true);
    const chips = () => [...el.querySelectorAll('.mr-topic-bar__chip')].map(c => c.textContent?.trim() || c.getAttribute('aria-label'));
    expect(chips()).toEqual(['All', '#brand', '#release', 'Add a topic']);

    (el.querySelector('.mr-topic-bar__add') as HTMLButtonElement).click();
    await fixture.whenStable();
    const input = el.querySelector('.mr-topic-add__input') as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(el.querySelector('mr-chip-strip')).toBeNull();
    expect(rect(el, '.mr-topic-add__field').right).toBeLessThanOrEqual(rect(el, '.phone').right);

    input.value = 'Design/Onboarding';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    (el.querySelector('.mr-topic-add__submit') as HTMLButtonElement).click();
    await fixture.whenStable();

    expect(store.activeTopic()).toBe('design/onboarding');
    expect(el.querySelector('mr-topic-add')).toBeNull();
    expect(el.querySelector('.mr-topic-bar__chip.is-active')?.textContent?.trim()).toContain('onboarding');
    expect(document.activeElement).toBe(el.querySelector('.mr-topic-bar__add'));
  });

  it('on a phone, lets go of an empty field without adding anything', async () => {
    const { fixture, store, el } = await setup(true);
    (el.querySelector('.mr-topic-bar__add') as HTMLButtonElement).click();
    await fixture.whenStable();
    (el.querySelector('.mr-topic-add__input') as HTMLInputElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await fixture.whenStable();

    expect(el.querySelector('mr-topic-add')).toBeNull();
    expect(store.activeTopic()).toBeNull();
    expect(store.flat().map(n => n.path)).toEqual(['brand', 'release']);
  });

  it('on a phone, in a room with no topics yet, offers only the way to name one', async () => {
    const { el } = await setup(true, false);
    const chips = [...el.querySelectorAll('.mr-topic-bar__chip')];
    expect(chips.map(c => c.textContent?.trim())).toEqual(['Add a topic']);
    expect(chips.at(0)?.getAttribute('aria-label')).toBeNull();
  });

  it('on a phone, leaves room in the chip row for the focus ring of the + at its end', async () => {
    const { el } = await setup(true);
    const add = el.querySelector('.mr-topic-bar__add') as HTMLButtonElement;
    add.focus();
    const ring = 6;
    const track = rect(el, '.mr-chip-strip__track');
    const chip = add.getBoundingClientRect();
    expect(chip.top - ring).toBeGreaterThanOrEqual(track.top);
    expect(chip.bottom + ring).toBeLessThanOrEqual(track.bottom);
    expect(chip.right + ring).toBeLessThanOrEqual(track.right);
    const first = (el.querySelector('.mr-topic-bar__chip') as HTMLElement).getBoundingClientRect();
    expect(first.left - ring).toBeGreaterThanOrEqual(track.left);
  });

  it('on a phone, centres the chips in a full-width band', async () => {
    const { el } = await setup(true);
    const band = rect(el, '.mr-topic-bar__chips');
    const chip = rect(el, '.mr-topic-bar__add');
    expect(band.width).toBe(rect(el, 'mr-topic-bar').width);
    const edge = getComputedStyle(el.querySelector('.mr-topic-bar__chips') as HTMLElement);
    const above = chip.top - band.top - parseFloat(edge.borderTopWidth);
    const below = band.bottom - parseFloat(edge.borderBottomWidth) - chip.bottom;
    expect(Math.round(above)).toBe(Math.round(below));
  });
});
