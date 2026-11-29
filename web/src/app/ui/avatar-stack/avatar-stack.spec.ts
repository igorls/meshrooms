import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import type { MemberView } from '../avatar/avatar';
import { AvatarStack } from './avatar-stack';
import { AvatarStackHarness } from './avatar-stack.harness';

@Component({
  imports: [AvatarStack],
  template: `<mr-avatar-stack [members]="members()" [max]="5" />`,
})
class StackHost {
  readonly members = signal<readonly MemberView[]>([
    { id: '1', name: 'One', role: 'agent', status: 'working' },
    { id: '2', name: 'Two', role: 'agent', status: 'idle' },
    { id: '3', name: 'Three', role: 'agent', status: 'online' },
    { id: '4', name: 'Four', role: 'agent', status: 'offline' },
    { id: '5', name: 'Five', role: 'human', status: 'online' },
    { id: '6', name: 'Six', role: 'agent', status: 'idle' },
    { id: '7', name: 'Seven', role: 'agent', status: 'offline' },
  ]);
}

describe('mr-avatar-stack', () => {
  it('shows up to 5 faces with descending z-order, offline styling, and +N overflow pill', async () => {
    const fixture = TestBed.createComponent(StackHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(AvatarStackHarness);

    const faces = await harness.getFaces();
    expect(faces.length).toBe(5);
    expect(await harness.getOverflowText()).toBe('+2');

    const faceEls = Array.from(
      fixture.nativeElement.querySelectorAll('.mr-avatar-stack__face')
    ) as HTMLElement[];
    const zOrders = faceEls.map(el => Number(getComputedStyle(el).zIndex));
    for (let i = 0; i < zOrders.length - 1; i++) {
      expect(zOrders[i]).toBeGreaterThan(zOrders[i + 1]);
    }
    expect(faceEls[3].classList.contains('is-offline')).toBe(true);
  });
});
