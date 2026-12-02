import { TestBed } from '@angular/core/testing';
import { Sight } from './sight';

const wait = (ms: number) =>
  new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });

function block(top: number): HTMLElement {
  const el = document.createElement('div');
  el.style.cssText = `position:absolute;top:${String(top)}px;left:0;width:40px;height:20px`;
  document.body.append(el);
  return el;
}

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('Sight', () => {
  let made: HTMLElement[];
  const place = (top: number) => {
    const el = block(top);
    made.push(el);
    return el;
  };

  beforeEach(() => {
    made = [];
    window.scrollTo(0, 0);
  });

  afterEach(() => {
    for (const el of made) el.remove();
    Reflect.deleteProperty(document, 'hidden');
    window.scrollTo(0, 0);
  });

  it('tells an element on screen after it has stayed a moment, and an eager one at once', async () => {
    const sight = TestBed.inject(Sight);
    const seen: string[] = [];
    sight.watch(place(0), () => seen.push('dwelt'));
    sight.watch(place(30), () => seen.push('eager'), true);

    await wait(120);
    expect(seen).toEqual(['eager']);
    await wait(400);
    expect(seen).toEqual(['eager', 'dwelt']);
  });

  it('waits for an element off screen until it is scrolled into view, and tells it once', async () => {
    const sight = TestBed.inject(Sight);
    let seen = 0;
    const el = place(window.innerHeight * 3);
    sight.watch(el, () => seen++);

    await wait(500);
    expect(seen).toBe(0);

    el.scrollIntoView();
    await wait(600);
    expect(seen).toBe(1);

    window.scrollTo(0, 0);
    await wait(100);
    el.scrollIntoView();
    await wait(600);
    expect(seen).toBe(1);
  });

  it('does not count an element that was only scrolled past', async () => {
    const sight = TestBed.inject(Sight);
    let seen = 0;
    const el = place(window.innerHeight * 3);
    sight.watch(el, () => seen++);

    el.scrollIntoView();
    await wait(90);
    window.scrollTo(0, 0);
    await wait(500);
    expect(seen).toBe(0);
  });

  it('holds what arrives while the page is hidden until the reader is back', async () => {
    const sight = TestBed.inject(Sight);
    let seen = 0;
    setHidden(true);
    sight.watch(place(0), () => seen++, true);

    await wait(500);
    expect(seen).toBe(0);

    setHidden(false);
    await wait(200);
    expect(seen).toBe(0);
    await wait(500);
    expect(seen).toBe(1);
  });

  it('tells many at once in reading order, animating only the last few', async () => {
    const sight = TestBed.inject(Sight);
    const told: [number, boolean][] = [];
    const blocks = Array.from({ length: 8 }, (_, i) => place(i * 24));
    for (let i = 7; i >= 0; i--) {
      sight.watch(blocks[i], animate => told.push([i, animate]), true);
    }

    await wait(1200);
    expect(told.map(([i]) => i)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(told.map(([, animate]) => animate)).toEqual([false, false, true, true, true, true, true, true]);
  });

  it('stops watching when asked', async () => {
    const sight = TestBed.inject(Sight);
    let seen = 0;
    const stop = sight.watch(place(0), () => seen++);
    stop();
    await wait(500);
    expect(seen).toBe(0);
  });
});
