import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ReactionEmoji } from '@domain/browser/reactions';
import { ReactionChip, type ReactionOwed } from './reaction-chip';
import { Sight } from '../../platform/sight';

@Component({
  imports: [ReactionChip],
  template: `<button
    mrReactionChip
    type="button"
    aria-label="Party"
    [emoji]="emoji"
    [count]="count()"
    [owed]="owed()"
    (landed)="landed.push($event)"
  ></button>`,
})
class ChipHost {
  readonly emoji: ReactionEmoji = '🎉';
  readonly count = signal(2);
  readonly owed = signal<readonly ReactionOwed[]>([]);
  readonly landed: (readonly ReactionOwed[])[] = [];
}

/** Hands each watched chip's callback to the test, in place of the viewport. */
class SightStub {
  readonly seen: ((animate: boolean) => void)[] = [];
  watch(_el: Element, seen: (animate: boolean) => void): () => void {
    this.seen.push(seen);
    return () => undefined;
  }
}

const owedBy = (memberId: string, self = false): ReactionOwed => ({ token: memberId, memberId, name: memberId, agent: !self, self });

describe('button[mrReactionChip]', () => {
  let sight: SightStub;

  beforeEach(() => {
    sight = new SightStub();
    TestBed.configureTestingModule({ providers: [{ provide: Sight, useValue: sight }] });
  });

  async function setup(count: number, owed: readonly ReactionOwed[]) {
    const fixture = TestBed.createComponent(ChipHost);
    fixture.componentInstance.count.set(count);
    fixture.componentInstance.owed.set(owed);
    await fixture.whenStable();
    await import('./reaction-landing-fx');
    await fixture.whenStable();
    const chip = fixture.nativeElement.querySelector('button') as HTMLElement;
    const count$ = () => (chip.querySelector('.mr-reaction-chip__count') as HTMLElement).textContent.trim();
    return { fixture, chip, count: count$ };
  }

  it('shows a chip with nothing owed as it is, and watches for nothing', async () => {
    const { chip, count } = await setup(2, []);
    expect(chip.querySelector('.mr-reaction-chip__emoji')?.textContent.trim()).toBe('🎉');
    expect(count()).toBe('2');
    expect(chip.classList.contains('is-unseen')).toBe(false);
    expect(sight.seen.length).toBe(0);
  });

  it('holds a joined reaction back as the earlier count until the reader sees it land', async () => {
    const { fixture, chip, count } = await setup(3, [owedBy('claude')]);
    expect(count()).toBe('2');
    expect(chip.classList.contains('is-unseen')).toBe(false);

    sight.seen[0](true);
    await fixture.whenStable();
    expect(count()).toBe('3');
    expect(fixture.componentInstance.landed).toEqual([[owedBy('claude')]]);
  });

  it('keeps a chip nobody has seen out of sight, and lands it once', async () => {
    const { fixture, chip, count } = await setup(1, [owedBy('claude')]);
    expect(chip.classList.contains('is-unseen')).toBe(true);

    sight.seen[0](false);
    await fixture.whenStable();
    expect(chip.classList.contains('is-unseen')).toBe(false);
    expect(count()).toBe('1');

    fixture.componentInstance.owed.set([owedBy('claude')]);
    await fixture.whenStable();
    expect(sight.seen.length).toBe(1);
    expect(fixture.componentInstance.landed.length).toBe(1);
  });

  it('watches again when someone new joins a chip that already landed', async () => {
    const { fixture, count } = await setup(1, [owedBy('claude')]);
    sight.seen[0](true);
    await fixture.whenStable();

    fixture.componentInstance.count.set(2);
    fixture.componentInstance.owed.set([owedBy('claude'), owedBy('codex')]);
    await fixture.whenStable();
    await Promise.resolve();
    expect(count()).toBe('1');
    expect(sight.seen.length).toBe(2);
  });
});
