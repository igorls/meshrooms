import { TestBed } from '@angular/core/testing';
import type { AttachmentRef } from '@domain/browser/files';
import { delay } from '../../../../platform/timers';
import { HTML_ARTIFACT_BRIDGE_CHANNEL } from '../../documents/html-artifact/html-artifact-csp';
import { Card, type CardLabels } from './card';
import { trackLiveCard } from './card-live';
import type { CardFetch } from './card-source';

const REF: AttachmentRef = { id: 'a1', name: 'status.html', type: 'text/plain', size: 20, sha256: 'e'.repeat(64) };
const LABELS: CardLabels = {
  heading: 'Build status',
  note: 'Card from Ana.',
  show: 'Show',
  hide: 'Hide',
  always: 'Always show cards from Ana',
  loading: 'Getting the card…',
  tooLarge: 'Too large.',
  notText: 'Not text.',
  tooHeavy: 'Too heavy.',
  unavailable: 'Could not be shown.',
  moved: 'Stopped when the page moved.',
  frameTitle: 'Build status, card from Ana',
};
const serving = (html: string): CardFetch => () =>
  Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob([html])) });
const settle = async (fixture: { whenStable(): Promise<unknown>; detectChanges(): void }) => {
  for (let i = 0; i < 4; i++) {
    await delay(0);
    await fixture.whenStable();
    fixture.detectChanges();
  }
};

function make(inputs: Record<string, unknown> = {}) {
  const fixture = TestBed.createComponent(Card);
  fixture.componentRef.setInput('attachment', REF);
  fixture.componentRef.setInput('beforeUnasked', () => true);
  fixture.componentRef.setInput('labels', LABELS);
  fixture.componentRef.setInput('fetcher', serving('<p class="ui-card">ok</p>'));
  for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const button = (label: string) => [...el.querySelectorAll('button')].find(b => b.textContent.trim() === label);
  return { fixture, el, button };
}

describe('Card', () => {
  it('has no frame, and reads no file, before the reader chooses Show', async () => {
    let reads = 0;
    const counting: CardFetch = url => {
      reads++;
      return serving('<p>x</p>')(url);
    };
    const t = make({ url: 'blob:app/1', fetcher: counting });
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).toBeNull();
    expect(reads).toBe(0);
    expect(t.el.textContent).toContain('Build status');
    expect(t.el.textContent).toContain('Card from Ana.');
    expect(t.button('Show')).toBeTruthy();
  });

  it('shows a sandboxed frame after Show, and removes it on Hide', async () => {
    const t = make({ url: 'blob:app/1' });
    t.button('Show')?.click();
    await settle(t.fixture);
    const frame = t.el.querySelector('iframe');
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame?.getAttribute('src')).toBe('/artifact-frame');
    expect(frame?.hasAttribute('srcdoc')).toBe(false);
    expect(frame?.title).toBe('Build status, card from Ana');
    t.button('Hide')?.click();
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).toBeNull();
  });

  it('asks the room for the file when this device does not have it, then shows it when it arrives', async () => {
    const t = make();
    const asked: AttachmentRef[] = [];
    t.fixture.componentInstance.fetchFile.subscribe(ref => asked.push(ref));
    t.button('Show')?.click();
    await settle(t.fixture);
    expect(asked).toEqual([REF]);
    expect(t.el.querySelector('iframe')).toBeNull();
    expect(t.el.textContent).toContain('Getting the card…');
    t.button('Hide')?.click();
    await settle(t.fixture);
    t.button('Show')?.click();
    await settle(t.fixture);
    expect(asked).toEqual([REF, REF]);
    t.fixture.componentRef.setInput('url', 'blob:app/1');
    await settle(t.fixture);
    expect(asked).toHaveLength(2);
    expect(t.el.querySelector('iframe')).not.toBeNull();
  });

  it('retries a temporarily unavailable file when the reader chooses Show again', async () => {
    let available = false;
    const fetcher: CardFetch = url => available ? serving('<p>Ready</p>')(url) : Promise.reject(new Error('Offline'));
    const t = make({ url: 'blob:app/1', fetcher });
    t.button('Show')?.click();
    await settle(t.fixture);
    expect(t.el.textContent).toContain(LABELS.unavailable);
    available = true;
    t.button('Hide')?.click();
    await settle(t.fixture);
    t.button('Show')?.click();
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).not.toBeNull();
  });

  it('recovers a failed card when a new local URL for the same file arrives', async () => {
    const fetcher: CardFetch = url => url.endsWith('/2') ? serving('<p>Ready</p>')(url) : Promise.reject(new Error('Expired'));
    const t = make({ url: 'blob:app/1', fetcher });
    t.button('Show')?.click();
    await settle(t.fixture);
    expect(t.el.textContent).toContain(LABELS.unavailable);
    t.fixture.componentRef.setInput('url', 'blob:app/2');
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).not.toBeNull();
  });

  it('preserves manual Show when the page cannot record an automatic display', async () => {
    const t = make({ url: 'blob:app/1', always: true, beforeUnasked: () => false });
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).toBeNull();
    expect(t.button('Show')).toBeTruthy();
    t.button('Show')?.click();
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).not.toBeNull();
  });

  it('shows without asking when the reader chose to always show this sender', async () => {
    const t = make({ url: 'blob:app/1', always: true });
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).not.toBeNull();
    t.button('Hide')?.click();
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).toBeNull();
  });

  it('reports the always choice and offers none on a plain Preview', async () => {
    const t = make({ url: 'blob:app/1' });
    const choices: boolean[] = [];
    t.fixture.componentInstance.chooseAlways.subscribe(on => choices.push(on));
    const box = t.el.querySelector<HTMLInputElement>('input[type="checkbox"]');
    box?.click();
    await settle(t.fixture);
    expect(choices).toEqual([true]);

    const preview = make({ url: 'blob:app/1', offerAlways: false, themed: false });
    expect(preview.el.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it('says why and shows no frame when the file is too large or not text', async () => {
    const large = make({ url: 'blob:app/1', attachment: { ...REF, size: 600 * 1024 } });
    large.button('Show')?.click();
    await settle(large.fixture);
    expect(large.el.querySelector('iframe')).toBeNull();
    expect(large.el.textContent).toContain('Too large.');

    const binary: CardFetch = () =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob([new Uint8Array([0xff, 0xfe])])) });
    const bad = make({ url: 'blob:app/1', fetcher: binary });
    bad.button('Show')?.click();
    await settle(bad.fixture);
    expect(bad.el.querySelector('iframe')).toBeNull();
    expect(bad.el.textContent).toContain('Not text.');
  });

  it('binds Show to the file: a different file under the same message is not shown without a new Show', async () => {
    const t = make({ url: 'blob:app/1' });
    t.button('Show')?.click();
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).not.toBeNull();
    t.fixture.componentRef.setInput('attachment', { ...REF, sha256: 'c'.repeat(64) });
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).toBeNull();
    expect(t.button('Show')).toBeTruthy();
  });

  it('takes a running card down for good when the page is moved, and drops the always choice', async () => {
    const t = make({ url: 'blob:app/1', always: true });
    const choices: boolean[] = [];
    t.fixture.componentInstance.chooseAlways.subscribe(on => choices.push(on));
    const stops: string[] = [];
    t.fixture.componentInstance.stop.subscribe(why => stops.push(why));
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).not.toBeNull();
    window.dispatchEvent(new PopStateEvent('popstate'));
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).toBeNull();
    expect(choices).toEqual([false]);
    expect(stops).toEqual(['moved']);
    expect(t.el.textContent).toContain('Stopped when the page moved.');
    expect(t.el.textContent).not.toContain('Could not be shown.');
    expect(t.button('Show')).toBeUndefined();
    expect(t.button('Hide')).toBeUndefined();
    expect(t.el.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it('takes down one card when the page is moved: the one with focus, else the one shown last', async () => {
    const first = make({ url: 'blob:app/1', always: true });
    const second = make({ url: 'blob:app/2', always: true, attachment: { ...REF, id: 'a2', sha256: 'c'.repeat(64) } });
    const third = make({ url: 'blob:app/3', always: true, attachment: { ...REF, id: 'a3', sha256: 'd'.repeat(64) } });
    for (const t of [first, second, third]) document.body.appendChild(t.el);
    for (const t of [first, second, third]) await settle(t.fixture);
    const shown = () => [first, second, third].map(t => t.el.querySelector('iframe') !== null);
    expect(shown()).toEqual([true, true, true]);

    window.dispatchEvent(new PopStateEvent('popstate'));
    for (const t of [first, second, third]) await settle(t.fixture);
    expect(shown()).toEqual([true, true, false]);

    first.el.querySelector('iframe')?.focus();
    expect(document.activeElement).toBe(first.el.querySelector('iframe'));
    window.dispatchEvent(new PopStateEvent('popstate'));
    for (const t of [first, second, third]) await settle(t.fixture);
    expect(shown()).toEqual([false, true, false]);
    expect(second.el.querySelector('input[type="checkbox"]')).not.toBeNull();
    for (const t of [first, second, third]) t.el.remove();
  });

  it('says so before a card runs without the reader asking for it, and not when the reader chose Show', async () => {
    const unasked = make({ url: 'blob:app/1', always: true });
    let said = 0;
    unasked.fixture.componentRef.setInput('beforeUnasked', () => { said++; return true; });
    await settle(unasked.fixture);
    expect(unasked.el.querySelector('iframe')).not.toBeNull();
    expect(said).toBe(1);

    const asked = make({ url: 'blob:app/1' });
    let saidAsked = 0;
    asked.fixture.componentRef.setInput('beforeUnasked', () => { saidAsked++; return true; });
    asked.button('Show')?.click();
    await settle(asked.fixture);
    expect(asked.el.querySelector('iframe')).not.toBeNull();
    expect(saidAsked).toBe(0);
  });

  it('says why and shows no frame when the markup is past what a card may have', async () => {
    const t = make({ url: 'blob:app/1', fetcher: serving('<div>'.repeat(5000)) });
    t.button('Show')?.click();
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).toBeNull();
    expect(t.el.textContent).toContain('Too heavy.');
  });

  it('stays down, with no Show and no file read, when the room already took this file\'s card down', async () => {
    let reads = 0;
    const counting: CardFetch = url => {
      reads++;
      return serving('<p>x</p>')(url);
    };
    const t = make({ url: 'blob:app/1', always: true, stopped: 'misbehaved', fetcher: counting });
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).toBeNull();
    expect(reads).toBe(0);
    expect(t.button('Show')).toBeUndefined();
    expect(t.el.textContent).toContain('Could not be shown.');
  });

  it('keeps the height the card asked for, clamped, and a default when it asked for none', async () => {
    const tall = make({ url: 'blob:app/1', height: 5000 });
    tall.button('Show')?.click();
    await settle(tall.fixture);
    expect(tall.el.querySelector('iframe')?.style.height).toBe('900px');

    const plain = make({ url: 'blob:app/1' });
    plain.button('Show')?.click();
    await settle(plain.fixture);
    expect(plain.el.querySelector('iframe')?.style.height).toBe('240px');
  });

  it('takes a running card down when its frame fires error after delivery (#436)', async () => {
    const t = make({ url: 'blob:app/1', always: true });
    const choices: boolean[] = [];
    const stops: string[] = [];
    t.fixture.componentInstance.chooseAlways.subscribe(on => choices.push(on));
    t.fixture.componentInstance.stop.subscribe(why => stops.push(why));
    await settle(t.fixture);
    const frame = t.el.querySelector('iframe') as HTMLIFrameElement;
    expect(frame).not.toBeNull();
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' },
        source: frame.contentWindow,
        origin: 'null',
        ports: [new MessageChannel().port2],
      })
    );
    frame.dispatchEvent(new Event('error'));
    await settle(t.fixture);
    expect(t.el.querySelector('iframe')).toBeNull();
    expect(stops).toEqual(['misbehaved']);
    expect(choices).toEqual([false]);
    expect(t.el.textContent).toContain('Could not be shown.');
  });

  it('rewinds history entries added by a misbehaving card without tripping sibling cards (#436)', () => {
    const goCalls: number[] = [];
    let historyLength = 2;
    let href = 'https://app.example/room';
    const listeners = new Map<string, Set<() => void>>();
    const fakeWin = {
      location: { get href() { return href; } },
      history: {
        get length() { return historyLength; },
        go: (delta: number) => {
          goCalls.push(delta);
          for (const fn of listeners.get('popstate') ?? []) fn();
        },
      },
      document: { activeElement: null },
      addEventListener: (type: string, fn: () => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    } as unknown as Window;

    const frameA = document.createElement('iframe');
    const frameB = document.createElement('iframe');
    document.body.append(frameA, frameB);
    let movedA = 0;
    let movedB = 0;
    const stopA = trackLiveCard(fakeWin, { frame: frameA, moved: () => movedA++ });
    const stopB = trackLiveCard(fakeWin, { frame: frameB, moved: () => movedB++ });

    // Card A pushes 5 entries and misbehaves: its iframe is detached, history rewinds by -5, and Card B is untouched.
    historyLength = 7;
    stopA(true);
    expect(frameA.isConnected).toBe(false);
    expect(goCalls).toEqual([-5]);
    expect(movedA).toBe(0);
    expect(movedB).toBe(0);

    // Normal Hide (rewind=false) does not call history.go even if historyLength differs.
    stopB(false);
    expect(goCalls).toEqual([-5]);
    frameB.remove();

    // If the page URL changed, rewind is skipped so app navigation is never undone.
    const frameC = document.createElement('iframe');
    document.body.append(frameC);
    const stopC = trackLiveCard(fakeWin, { frame: frameC, moved: () => undefined });
    historyLength = 10;
    href = 'https://app.example/other';
    stopC(true);
    expect(goCalls).toEqual([-5]);
    frameC.remove();
  });
});
