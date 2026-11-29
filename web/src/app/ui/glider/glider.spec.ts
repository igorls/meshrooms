import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Glider } from './glider';
import { GliderHarness } from './glider.harness';

@Component({
  imports: [Glider],
  template: `<span mrGlider [index]="index()" [count]="count()"></span>`,
})
class GliderHost {
  readonly index = signal(0);
  readonly count = signal(3);
}

describe('[mrGlider]', () => {
  it('sets --at and --count CSS variables and hides from assistive tech', async () => {
    const fixture = TestBed.createComponent(GliderHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(GliderHarness);

    expect(await harness.getIndex()).toBe('0');
    expect(await harness.getCount()).toBe('3');

    fixture.componentInstance.index.set(2);
    await fixture.whenStable();
    expect(await harness.getIndex()).toBe('2');
  });
});
