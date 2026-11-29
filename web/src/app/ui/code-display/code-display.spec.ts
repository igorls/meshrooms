import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { CodeDisplay, type CodeKind } from './code-display';
import { CodeDisplayHarness } from './code-display.harness';

@Component({
  imports: [CodeDisplay],
  template: `<output mrCode [kind]="kind()">ABCD-EFGH</output>`,
})
class CodeHost {
  readonly kind = signal<CodeKind>('offer');
}

describe('code[mrCode] / output[mrCode]', () => {
  it('applies kind class and displays code value', async () => {
    const fixture = TestBed.createComponent(CodeHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(CodeDisplayHarness);

    expect(await harness.getText()).toBe('ABCD-EFGH');
    expect(await harness.hasKind('offer')).toBe(true);

    fixture.componentInstance.kind.set('fingerprint');
    await fixture.whenStable();
    expect(await harness.hasKind('fingerprint')).toBe(true);
  });
});
