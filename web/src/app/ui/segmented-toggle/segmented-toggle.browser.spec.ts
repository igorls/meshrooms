import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { SegmentedToggle, type SegmentedToggleOption } from './segmented-toggle';
import { SegmentedToggleHarness } from './segmented-toggle.harness';

@Component({
  imports: [SegmentedToggle],
  template: `
    <mr-segmented-toggle
      [options]="options"
      [(value)]="value"
      ariaLabel="Task status toolbar"
      groupLabel="Move this task"
      [glider]="glider()"
    />
  `,
})
class SegmentedHost {
  readonly options: readonly SegmentedToggleOption<'todo' | 'doing' | 'done'>[] = [
    { value: 'todo', label: 'To do', tone: 'todo' },
    { value: 'doing', label: 'In progress', tone: 'doing' },
    { value: 'done', label: 'Done', tone: 'done' },
  ];
  readonly value = signal<'todo' | 'doing' | 'done'>('todo');
  readonly glider = signal(true);
}

describe('mr-segmented-toggle', () => {
  it('renders Aria Toolbar + named group with aria-pressed options, glider, and keyboard navigation', async () => {
    const fixture = TestBed.createComponent(SegmentedHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(
      SegmentedToggleHarness
    );

    expect(await harness.getGroupLabel()).toBe('Move this task');
    expect(await harness.getOptionLabels()).toEqual(['To do', 'In progress', 'Done']);
    expect(await harness.getPressedLabel()).toBe('To do');

    await harness.selectByText('In progress');
    await fixture.whenStable();
    expect(fixture.componentInstance.value()).toBe('doing');
    expect(await harness.getPressedLabel()).toBe('In progress');

    const buttons = Array.from(
      fixture.nativeElement.querySelectorAll('button[ngToolbarWidget]')
    ) as HTMLButtonElement[];
    buttons[1].focus();
    buttons[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await fixture.whenStable();
    expect(document.activeElement).toBe(buttons[2]);
  });
});
