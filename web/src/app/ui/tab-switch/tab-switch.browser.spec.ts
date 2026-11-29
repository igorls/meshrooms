import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { TabSwitch, type TabSwitchOption } from './tab-switch';
import { TabSwitchHarness } from './tab-switch.harness';

@Component({
  imports: [TabSwitch],
  template: `
    <mr-tab-switch
      [options]="options"
      [(value)]="value"
      ariaLabel="Invite type"
      variant="cards"
    />
  `,
})
class TabSwitchHost {
  readonly options: readonly TabSwitchOption<'person' | 'agent' | 'phone'>[] = [
    { value: 'person', label: 'Person', tone: 'person' },
    { value: 'agent', label: 'Agent', tone: 'agent' },
    { value: 'phone', label: 'My phone', tone: 'phone' },
  ];
  readonly value = signal<'person' | 'agent' | 'phone'>('person');
}

describe('mr-tab-switch', () => {
  it('switches tabs with Aria Tabs follow selection, glider index, and tone attribute', async () => {
    const fixture = TestBed.createComponent(TabSwitchHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(TabSwitchHarness);

    expect(await harness.getTabLabels()).toEqual(['Person', 'Agent', 'My phone']);
    expect(await harness.getSelectedLabel()).toBe('Person');

    await harness.selectTab('Agent');
    await fixture.whenStable();

    expect(fixture.componentInstance.value()).toBe('agent');
    expect(await harness.getSelectedLabel()).toBe('Agent');

    const tabList = fixture.nativeElement.querySelector('[ngTabList]') as HTMLElement;
    expect(tabList.getAttribute('data-tone')).toBe('agent');

    // Keyboard ArrowRight in selectionMode="follow" selects next tab
    const agentTab = fixture.nativeElement.querySelectorAll('[role="tab"]')[1] as HTMLElement;
    agentTab.focus();
    agentTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await fixture.whenStable();

    expect(fixture.componentInstance.value()).toBe('phone');
    expect(tabList.getAttribute('data-tone')).toBe('phone');
  });
});
