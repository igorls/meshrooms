import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Avatar, type AvatarSize, type MemberView } from './avatar';
import { AvatarHarness } from './avatar.harness';

@Component({
  imports: [Avatar],
  template: `<mr-avatar [member]="member()" [size]="size()" />`,
})
class AvatarHost {
  readonly member = signal<MemberView>({ id: 'u1', name: 'Alice', role: 'human' });
  readonly size = signal<AvatarSize>('md');
}

describe('mr-avatar', () => {
  it('renders initials for humans and agents and acquires/releases blob URLs', async () => {
    const fixture = TestBed.createComponent(AvatarHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(AvatarHarness);

    expect(await harness.hasImage()).toBe(false);
    expect(await harness.getInitial()).toBe('A');
    expect(await harness.isAgent()).toBe(false);

    const blob = new Blob(['x'], { type: 'image/png' });
    fixture.componentInstance.member.set({
      id: 'a1',
      name: 'Codex',
      role: 'agent',
      avatarBlob: blob,
    });
    fixture.componentInstance.size.set('sm');
    await fixture.whenStable();

    expect(await harness.isAgent()).toBe(true);
    expect(await harness.hasImage()).toBe(true);
    const src = await harness.getImageSrc();
    expect(src).toMatch(/^blob:/);
  });
});
