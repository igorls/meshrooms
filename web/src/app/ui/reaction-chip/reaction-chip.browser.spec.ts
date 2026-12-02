import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ReactionEmoji } from '@domain/browser/reactions';
import { ReactionChip, type ReactionOwed } from './reaction-chip';

@Component({
  imports: [ReactionChip],
  template: `<div class="chip-pad" [class.is-far]="far()">
    <button
      mrReactionChip
      type="button"
      aria-label="Party"
      [emoji]="emoji"
      [count]="count()"
      [owed]="owed()"
      (landed)="landed.push($event)"
    ></button>
  </div>`,
  styles: '.chip-pad { padding: 60px; } .is-far { margin-block-start: 300vh; } button { padding: 4px 10px; }',
})
class ChipHost {
  readonly emoji: ReactionEmoji = '🎉';
  readonly far = signal(false);
  readonly count = signal(1);
  readonly owed = signal<readonly ReactionOwed[]>([]);
  readonly landed: (readonly ReactionOwed[])[] = [];
}

/** Waits on an empty animation, as timers are kept to platform/. */
const wait = (ms: number) => document.body.animate([], { duration: ms }).finished;
const claude: ReactionOwed = { token: 'claude', memberId: 'claude', name: 'Claude', agent: true, self: false };

describe('button[mrReactionChip] in a browser', () => {
  async function setup(far: boolean, count: number, owed: readonly ReactionOwed[]) {
    const fixture = TestBed.createComponent(ChipHost);
    document.body.append(fixture.nativeElement);
    fixture.componentInstance.far.set(far);
    fixture.componentInstance.count.set(count);
    fixture.componentInstance.owed.set(owed);
    await fixture.whenStable();
    const chip = (fixture.nativeElement as HTMLElement).querySelector('button') as HTMLElement;
    const count$ = () => (chip.querySelector('.mr-reaction-chip__count') as HTMLElement).textContent.trim();
    return { fixture, chip, count: count$ };
  }

  afterEach(() => {
    window.scrollTo(0, 0);
  });

  it('plays the landing of a chip in view, with the name of who reacted, and settles', async () => {
    const { fixture, chip, count } = await setup(false, 1, [claude]);
    expect(getComputedStyle(chip).opacity).toBe('0');

    await wait(700);
    await fixture.whenStable();
    const layer = chip.querySelector('div[aria-hidden="true"]');
    expect(layer).not.toBeNull();
    expect(layer?.textContent).toContain('Claude');
    expect(chip.classList.contains('is-unseen')).toBe(false);
    expect(fixture.componentInstance.landed.length).toBe(1);

    await wait(2600);
    expect(chip.querySelector('div[aria-hidden="true"]')).toBeNull();
    expect(getComputedStyle(chip).opacity).toBe('1');
    expect(count()).toBe('1');
  });

  it('holds a landing off screen until the chip is scrolled into view', async () => {
    const { fixture, chip, count } = await setup(true, 3, [claude]);
    await wait(700);
    expect(count()).toBe('2');
    expect(fixture.componentInstance.landed.length).toBe(0);

    chip.scrollIntoView({ block: 'center' });
    await wait(800);
    await fixture.whenStable();
    expect(fixture.componentInstance.landed.length).toBe(1);
    expect(count()).toBe('3');
  });
});
