import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { WordGrid } from './word-grid';
import { WordGridHarness } from './word-grid.harness';

@Component({
  imports: [WordGrid],
  template: `
    <mr-word-grid
      [words]="words"
      [columns]="columns()"
      ariaLabel="Words to compare with your phone"
    />
  `,
})
class WordGridHost {
  readonly words = ['amber', 'forest', 'harbor', 'river'];
  readonly columns = signal<2 | 4 | 5>(4);
}

describe('mr-word-grid', () => {
  it('renders group role, aria-label, words, and supports 2, 4, or 5 columns', async () => {
    const fixture = TestBed.createComponent(WordGridHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(WordGridHarness);

    expect(await harness.getAriaLabel()).toBe('Words to compare with your phone');
    expect(await harness.getWords()).toEqual(['amber', 'forest', 'harbor', 'river']);

    const hostEl = fixture.nativeElement.querySelector('mr-word-grid') as HTMLElement;
    expect(hostEl.getAttribute('role')).toBe('group');
    expect(hostEl.classList.contains('mr-word-grid--cols-2')).toBe(false);
    expect(hostEl.classList.contains('mr-word-grid--cols-5')).toBe(false);

    fixture.componentInstance.columns.set(2);
    await fixture.whenStable();
    expect(hostEl.classList.contains('mr-word-grid--cols-2')).toBe(true);

    fixture.componentInstance.columns.set(5);
    await fixture.whenStable();
    expect(hostEl.classList.contains('mr-word-grid--cols-5')).toBe(true);
  });
});
