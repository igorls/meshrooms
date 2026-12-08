import { attachViewSwipe } from './view-swipe';

function touch(type: string, x: number, y: number, target: Element): void {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }] });
  target.dispatchEvent(event);
}

describe('attachViewSwipe', () => {
  let surface: HTMLElement;
  let steps: number[];
  let detach: () => void;

  beforeEach(() => {
    surface = document.createElement('div');
    surface.innerHTML = '<p>Conversation</p><textarea></textarea><div data-view-swipe="off"><span>Canvas</span></div>';
    document.body.append(surface);
    steps = [];
    detach = attachViewSwipe(surface, by => steps.push(by));
  });

  afterEach(() => {
    detach();
    surface.remove();
  });

  function flick(from: number, to: number, target: Element = surface.querySelector('p')!, dy = 4): void {
    touch('touchstart', from, 300, target);
    touch('touchmove', (from + to) / 2, 300 + dy / 2, target);
    touch('touchmove', to, 300 + dy, target);
    touch('touchend', 0, 0, target);
  }

  it('shows the next view for a flick toward the start of the line, and the one before for the other way', () => {
    flick(300, 180);
    flick(100, 220);
    expect(steps).toEqual([1, -1]);
  });

  it('turns the same flick around in a right-to-left script', () => {
    surface.style.direction = 'rtl';
    flick(300, 180);
    expect(steps).toEqual([-1]);
  });

  it('ignores a short drag, and one that runs up or down', () => {
    flick(300, 260);
    flick(300, 180, surface.querySelector('p')!, 120);
    expect(steps).toEqual([]);
  });

  it('never starts in a field or in a part that asks to be left alone', () => {
    flick(300, 180, surface.querySelector('textarea')!);
    flick(300, 180, surface.querySelector('span')!);
    expect(steps).toEqual([]);
  });
});
