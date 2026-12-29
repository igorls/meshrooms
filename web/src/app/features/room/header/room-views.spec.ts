import { TestBed } from '@angular/core/testing';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { RoomViews, type RoomViewLabels } from './room-views';

const LABELS: RoomViewLabels = {
  viewChat: 'Chat',
  work: 'Activity',
  decisions: 'Decisions',
  tasks: 'Tasks',
  files: 'Files',
  canvas: 'Canvas',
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
    expect(names()).toEqual(['Chat', 'Activity', 'Decisions', 'Tasks', 'Files']);
    expect(selected()).toBe('tasks');
    expect(tabs().map(t => t.getAttribute('tabindex'))).toEqual(['-1', '-1', '-1', '0', '-1']);
    expect(el.querySelectorAll('.mr-room-views__count').length).toBe(1);
    expect(tabs()[3].querySelector('.mr-room-views__count')?.textContent).toBe('3');
  });

  it('lists Canvas only where the room offers it', async () => {
    const { names } = await render({ canvas: true });
    expect(names()).toEqual(['Chat', 'Activity', 'Decisions', 'Tasks', 'Files', 'Canvas']);
  });

  it('opens the panel of the view pressed, and Chat closes it', async () => {
    const { fixture, tabs, selected } = await render();
    expect(selected()).toBe('chat');
    tabs()[2].click();
    await fixture.whenStable();
    expect(panel.kind()).toBe('decisions');
    expect(selected()).toBe('decisions');
    tabs()[0].click();
    await fixture.whenStable();
    expect(panel.kind()).toBe('none');
  });

  it('keeps Work marked while one task is shown, and pressing it again returns to the first page', async () => {
    panel.openWork({ kind: 'task', key: 't-1' });
    const { fixture, tabs, selected } = await render();
    expect(selected()).toBe('home');
    tabs()[1].click();
    await fixture.whenStable();
    expect(panel.kind()).toBe('home');
  });

  it('steps to the view beside the one shown and stops at the ends of the row', async () => {
    const { fixture } = await render();
    fixture.componentInstance.step(-1);
    expect(panel.kind()).toBe('none');
    fixture.componentInstance.step(1);
    expect(panel.kind()).toBe('home');
    panel.openDocuments();
    fixture.componentInstance.step(1);
    expect(panel.kind()).toBe('documents');
    fixture.componentInstance.step(-1);
    expect(panel.kind()).toBe('tasks');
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
    expect(panel.kind()).toBe('home');
    await key('End');
    expect(panel.kind()).toBe('documents');
    await key('Home');
    expect(panel.kind()).toBe('none');
  });
});
