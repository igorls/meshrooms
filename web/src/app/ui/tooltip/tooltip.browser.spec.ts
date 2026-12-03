import { Component, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { vi } from 'vitest';
import {
  TOOLTIP_CLOSE_GRACE_MS,
  TOOLTIP_OPEN_DELAY_MS,
  Tooltip,
  type TooltipAria,
  type TooltipPlacement,
} from './tooltip';

@Component({
  imports: [Tooltip],
  template: `
    <div>
      <button
        id="first"
        type="button"
        [mrTooltip]="text()"
        [mrTooltipPlacement]="placement()"
        [mrTooltipKeys]="keys()"
        [mrTooltipAria]="aria()"
      >
        First
      </button>
      <button id="second" type="button" mrTooltip="Second hint">Second</button>
    </div>
  `,
})
class TooltipHost {
  readonly text = signal<string | null>('87 unread messages');
  readonly placement = signal<TooltipPlacement>('top');
  readonly keys = signal<string | null>(null);
  readonly aria = signal<TooltipAria>('describe');
}

const bubble = (): HTMLElement | null => document.querySelector('mr-tooltip-bubble');
const bubbleText = (): string | undefined =>
  bubble()?.querySelector('.mr-tooltip__text')?.textContent?.trim();

function pointer(el: Element, type: string, pointerType = 'mouse'): void {
  el.dispatchEvent(
    new PointerEvent(type, {
      pointerType,
      bubbles: type !== 'pointerenter' && type !== 'pointerleave',
    }),
  );
}

/** The exit is a real CSS animation, so it is waited for on the real clock. */
async function gone(): Promise<void> {
  vi.useRealTimers();
  await expect.poll(() => bubble(), { timeout: 2000 }).toBeNull();
}

describe('mrTooltip', () => {
  let fixture: ComponentFixture<TooltipHost>;
  let first: HTMLButtonElement;
  let second: HTMLButtonElement;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fixture = TestBed.createComponent(TooltipHost);
    fixture.nativeElement.style.cssText = 'display: block; padding: 120px;';
    document.body.appendChild(fixture.nativeElement);
    await fixture.whenStable();
    first = fixture.nativeElement.querySelector('#first');
    second = fixture.nativeElement.querySelector('#second');
  });

  afterEach(() => {
    vi.useRealTimers();
    fixture.destroy();
    fixture.nativeElement.remove();
  });

  it('opens once the pointer has rested on the trigger, and closes after it leaves', async () => {
    pointer(first, 'pointerenter');
    vi.advanceTimersByTime(TOOLTIP_OPEN_DELAY_MS - 1);
    expect(bubble()).toBeNull();

    vi.advanceTimersByTime(1);
    await fixture.whenStable();
    expect(bubbleText()).toBe('87 unread messages');
    expect(bubble()?.closest('[popover]')).toBeTruthy();

    pointer(first, 'pointerleave');
    vi.advanceTimersByTime(TOOLTIP_CLOSE_GRACE_MS);
    await gone();
  });

  it('stays while the pointer is on the tooltip itself', async () => {
    pointer(first, 'pointerenter');
    vi.advanceTimersByTime(TOOLTIP_OPEN_DELAY_MS);
    await fixture.whenStable();

    pointer(first, 'pointerleave');
    pointer(bubble()!, 'pointerenter');
    vi.advanceTimersByTime(TOOLTIP_CLOSE_GRACE_MS * 4);
    expect(bubble()).toBeTruthy();

    pointer(bubble()!, 'pointerleave');
    vi.advanceTimersByTime(TOOLTIP_CLOSE_GRACE_MS);
    await gone();
  });

  it('opens at once for keyboard focus, and Escape closes it without reaching the page behind', async () => {
    const escapes: string[] = [];
    const listen = (event: KeyboardEvent): void => {
      escapes.push(event.key);
    };
    document.body.addEventListener('keydown', listen);

    first.focus({ focusVisible: true } as FocusOptions);
    await fixture.whenStable();
    expect(bubbleText()).toBe('87 unread messages');

    first.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await gone();
    expect(escapes).toEqual([]);

    // With no tooltip open, Escape goes where it always went.
    first.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(escapes).toEqual(['Escape']);
    document.body.removeEventListener('keydown', listen);
  });

  it('never opens for touch, and a press closes it until the pointer comes back', async () => {
    pointer(first, 'pointerenter', 'touch');
    vi.advanceTimersByTime(TOOLTIP_OPEN_DELAY_MS * 2);
    expect(bubble()).toBeNull();

    pointer(first, 'pointerenter');
    vi.advanceTimersByTime(TOOLTIP_OPEN_DELAY_MS);
    await fixture.whenStable();
    expect(bubble()).toBeTruthy();

    pointer(first, 'pointerdown');
    await gone();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    pointer(first, 'pointerenter');
    vi.advanceTimersByTime(TOOLTIP_OPEN_DELAY_MS * 2);
    expect(bubble()).toBeNull();
  });

  it('hands over to the next tooltip without the wait', async () => {
    pointer(first, 'pointerenter');
    vi.advanceTimersByTime(TOOLTIP_OPEN_DELAY_MS);
    await fixture.whenStable();

    pointer(first, 'pointerleave');
    pointer(second, 'pointerenter');
    await fixture.whenStable();

    expect(document.querySelectorAll('mr-tooltip-bubble').length).toBe(1);
    expect(bubbleText()).toBe('Second hint');
    expect(bubble()?.querySelector('.mr-tooltip')?.classList.contains('is-warm')).toBe(true);
  });

  it('shows a shortcut, follows its text, and closes when the text goes away', async () => {
    fixture.componentInstance.keys.set('Ctrl+K');
    pointer(first, 'pointerenter');
    vi.advanceTimersByTime(TOOLTIP_OPEN_DELAY_MS);
    await fixture.whenStable();
    expect(bubble()?.querySelector('.mr-tooltip__keys')?.textContent?.trim()).toBe('Ctrl+K');

    fixture.componentInstance.text.set('88 unread messages');
    await fixture.whenStable();
    expect(bubbleText()).toBe('88 unread messages');

    fixture.componentInstance.text.set(null);
    await fixture.whenStable();
    expect(bubble()).toBeNull();
  });

  it('opens on the asked-for side, and turns to the other when there is no room', async () => {
    fixture.componentInstance.placement.set('bottom');
    await fixture.whenStable();
    pointer(first, 'pointerenter');
    vi.advanceTimersByTime(TOOLTIP_OPEN_DELAY_MS);
    await fixture.whenStable();
    const below = bubble()!.getBoundingClientRect();
    expect(below.top).toBeGreaterThanOrEqual(first.getBoundingClientRect().bottom);
    expect(bubble()?.querySelector('.mr-tooltip')?.getAttribute('data-side')).toBe('bottom');

    pointer(first, 'pointerdown');
    await gone();
    pointer(first, 'pointerleave');

    // Flush against the top of the window: a tooltip asked for above has to go below.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fixture.componentInstance.placement.set('top');
    fixture.nativeElement.style.cssText =
      'position: fixed; inset-block-start: 0; inset-inline-start: 200px;';
    await fixture.whenStable();
    pointer(first, 'pointerenter');
    vi.advanceTimersByTime(TOOLTIP_OPEN_DELAY_MS + 400);
    await fixture.whenStable();
    expect(bubble()?.querySelector('.mr-tooltip')?.getAttribute('data-side')).toBe('bottom');
    expect(bubble()!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      first.getBoundingClientRect().bottom,
    );
  });

  it('describes its trigger, or names it, for assistive technology', async () => {
    const describedBy = first.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const description = document.getElementById(describedBy!.split(' ')[0]!);
    expect(description?.textContent).toBe('87 unread messages');
    expect(description?.getAttribute('role')).toBe('tooltip');

    fixture.componentInstance.aria.set('label');
    await fixture.whenStable();
    expect(first.getAttribute('aria-describedby')).toBeNull();
    expect(first.getAttribute('aria-label')).toBe('87 unread messages');

    fixture.componentInstance.aria.set('none');
    await fixture.whenStable();
    expect(first.getAttribute('aria-label')).toBeNull();
    expect(first.getAttribute('aria-describedby')).toBeNull();
  });
});
