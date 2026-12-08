import { TestBed } from '@angular/core/testing';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { RoomViews, type RoomViewLabels } from './room-views';

const LABELS: RoomViewLabels = {
  viewChat: 'Chat',
  thisWork: 'This work',
  tasks: 'Tasks',
  decisions: 'Decisions',
  documents: 'Documents',
  canvas: 'Canvas',
  roomDetails: 'Room details',
  views: 'Room views',
};

describe('RoomViews', () => {
  let panel: SidePanelStore;

  beforeEach(() => {
    panel = TestBed.inject(SidePanelStore);
    panel.resetInMemory();
  });

  async function render(inputs: Record<string, unknown> = {}) {
    const fixture = TestBed.createComponent(RoomViews);
    fixture.componentRef.setInput('labels', LABELS);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const tabs = () => [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const names = () => tabs().map(t => t.querySelector('.mr-room-views__label')?.textContent);
    const selected = () => tabs().find(t => t.getAttribute('aria-selected') === 'true')?.dataset['view'];
    return { fixture, el, tabs, names, selected };
  }

  it('draws one tab per view, marks the one shown, and shows a count only where there is one', async () => {
    panel.openTasks();
    const { el, tabs, names, selected } = await render({ openTasks: 3 });
    expect(el.querySelector('[role="tablist"]')?.getAttribute('aria-label')).toBe('Room views');
    expect(names()).toEqual(['Chat', 'This work', 'Tasks', 'Decisions', 'Room details']);
    expect(selected()).toBe('tasks');
    expect(tabs().map(t => t.getAttribute('tabindex'))).toEqual(['-1', '-1', '0', '-1', '-1']);
    expect(el.querySelectorAll('.mr-room-views__count').length).toBe(1);
    expect(tabs()[2].querySelector('.mr-room-views__count')?.textContent).toBe('3');
  });

  it('lists Documents and Canvas only where the room offers them', async () => {
    const { names } = await render({ documents: true, canvas: true });
    expect(names()).toEqual(['Chat', 'This work', 'Tasks', 'Decisions', 'Documents', 'Canvas', 'Room details']);
  });

  it('opens the panel of the view pressed, and Chat closes it', async () => {
    const { fixture, tabs, selected } = await render();
    expect(selected()).toBe('chat');
    tabs()[3].click();
    await fixture.whenStable();
    expect(panel.kind()).toBe('decisions');
    expect(selected()).toBe('decisions');
    tabs()[0].click();
    await fixture.whenStable();
    expect(panel.kind()).toBe('none');
  });

  it('steps to the view beside the one shown and stops at the ends of the row', async () => {
    const { fixture } = await render();
    fixture.componentInstance.step(-1);
    expect(panel.kind()).toBe('none');
    fixture.componentInstance.step(1);
    expect(panel.kind()).toBe('work');
    panel.openDetails();
    fixture.componentInstance.step(1);
    expect(panel.kind()).toBe('details');
    fixture.componentInstance.step(-1);
    expect(panel.kind()).toBe('decisions');
  });

  it('walks the row with the arrow keys, Home and End', async () => {
    const { fixture, tabs } = await render();
    const key = async (name: string): Promise<KeyboardEvent> => {
      const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
      tabs()[0].dispatchEvent(event);
      await fixture.whenStable();
      return event;
    };
    expect((await key('ArrowLeft')).defaultPrevented).toBe(false);
    expect((await key('ArrowRight')).defaultPrevented).toBe(true);
    expect(panel.kind()).toBe('work');
    await key('End');
    expect(panel.kind()).toBe('details');
    await key('Home');
    expect(panel.kind()).toBe('none');
  });
});
