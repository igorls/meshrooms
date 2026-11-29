import { Clipboard } from '@angular/cdk/clipboard';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { vi } from 'vitest';
import { CopyField } from './copy-field';
import { CopyFieldHarness } from './copy-field.harness';

@Component({
  imports: [CopyField],
  template: `
    <mr-copy-field
      value="https://meshrooms.example/r/123"
      label="Invite link"
      copyLabel="Copy link"
      copiedLabel="Copied"
      [masked]="masked()"
      (copied)="copiedCount = copiedCount + 1"
    />
  `,
})
class CopyFieldHost {
  readonly masked = signal(false);
  copiedCount = 0;
}

describe('mr-copy-field', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('copies via CDK Clipboard, swaps label for 4 seconds, and falls back to selecting input on failure', async () => {
    vi.useFakeTimers();
    const base = new Date('2026-11-28T12:00:00.000Z').getTime();
    vi.setSystemTime(base);

    const fixture = TestBed.createComponent(CopyFieldHost);
    TestBed.tick();
    const clipboard = TestBed.inject(Clipboard);
    const copySpy = vi.spyOn(clipboard, 'copy').mockReturnValue(true);

    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(CopyFieldHarness);
    expect(await harness.getValue()).toBe('https://meshrooms.example/r/123');
    expect(await harness.getButtonText()).toBe('Copy link');

    const btn = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    btn.click();
    TestBed.tick();

    expect(copySpy).toHaveBeenCalledWith('https://meshrooms.example/r/123');
    expect(fixture.componentInstance.copiedCount).toBe(1);
    expect(await harness.getButtonText()).toBe('Copied');

    vi.advanceTimersByTime(4_100);
    TestBed.tick();
    expect(await harness.getButtonText()).toBe('Copy link');

    copySpy.mockReturnValue(false);
    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    const selectSpy = vi.spyOn(input, 'select');
    btn.click();
    TestBed.tick();
    expect(selectSpy).toHaveBeenCalled();
  });
});
