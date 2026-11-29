import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Skeleton, type SkeletonKind } from './skeleton';
import { SkeletonHarness } from './skeleton.harness';

@Component({
  imports: [Skeleton],
  template: `<mr-skeleton [rows]="rows()" [estimate]="estimate()" [kind]="kind()" />`,
})
class SkeletonHost {
  readonly rows = signal(4);
  readonly estimate = signal(48);
  readonly kind = signal<SkeletonKind>('transcript');
}

describe('mr-skeleton', () => {
  it('sets aria-busy and reserves estimated height for requested row count', async () => {
    const fixture = TestBed.createComponent(SkeletonHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(SkeletonHarness);

    expect(await harness.isBusy()).toBe(true);
    expect(await harness.getRowCount()).toBe(4);
    expect(await harness.getMinHeight()).toBe('192px');

    fixture.componentInstance.rows.set(2);
    fixture.componentInstance.kind.set('list');
    await fixture.whenStable();
    expect(await harness.getRowCount()).toBe(2);
    expect(await harness.getMinHeight()).toBe('96px');
  });
});
