import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Facts } from './facts';
import { FactsHarness } from './facts.harness';

@Component({
  imports: [Facts],
  template: `
    <dl mrFacts>
      <div><dt>Assignee</dt><dd>Codex</dd></div>
      <div><dt>Created</dt><dd>just now</dd></div>
    </dl>
  `,
})
class FactsHost {}

describe('dl[mrFacts]', () => {
  it('applies mr-facts class and exposes dt/dd entries', async () => {
    const fixture = TestBed.createComponent(FactsHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(FactsHarness);

    expect(await harness.getTerms()).toEqual(['Assignee', 'Created']);
    expect(await harness.getValues()).toEqual(['Codex', 'just now']);
  });
});
