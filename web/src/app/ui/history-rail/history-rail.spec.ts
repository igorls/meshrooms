import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { HistoryRail } from './history-rail';
import { HistoryRailHarness } from './history-rail.harness';

@Component({
  imports: [HistoryRail],
  template: `
    <ol mrHistoryRail>
      <li><span>A</span><div>Created</div><time>just now</time></li>
      <li><span>B</span><div>Moved to doing</div><time>1 min ago</time></li>
    </ol>
  `,
})
class HistoryRailHost {}

describe('ol[mrHistoryRail]', () => {
  it('applies mr-history-rail class and renders list entries', async () => {
    const fixture = TestBed.createComponent(HistoryRailHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(HistoryRailHarness);

    expect(await harness.getEntryCount()).toBe(2);
    const ol = fixture.nativeElement.querySelector('ol[mrHistoryRail]') as HTMLElement;
    expect(ol.classList.contains('mr-history-rail')).toBe(true);
  });
});
