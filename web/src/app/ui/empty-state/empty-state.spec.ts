import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { EmptyState } from './empty-state';
import { EmptyStateHarness } from './empty-state.harness';

@Component({
  imports: [EmptyState],
  template: `
    <mr-empty-state icon="info">
      <h2 title>Nothing queued</h2>
      <p>Tasks and decisions will appear here.</p>
      <button actions type="button">Create task</button>
    </mr-empty-state>
  `,
})
class EmptyStateHost {}

describe('mr-empty-state', () => {
  it('renders icon, title, body, and actions slots', async () => {
    const fixture = TestBed.createComponent(EmptyStateHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(EmptyStateHarness);

    expect(await harness.hasIcon()).toBe(true);
    expect(await harness.getTitleText()).toBe('Nothing queued');
    expect(await harness.getBodyText()).toBe('Tasks and decisions will appear here.');
  });
});
