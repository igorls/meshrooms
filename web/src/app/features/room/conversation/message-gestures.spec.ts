import { attachMessageGestures, type MessageGestureHandlers } from './message-gestures';

function touch(row: HTMLElement, type: string, x: number, y: number, target: Element = row): void {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }] });
  target.dispatchEvent(event);
}

describe('attachMessageGestures', () => {
  let row: HTMLElement;
  let swipes: Array<{ offset: number; armed: boolean }>;
  let ended: boolean[];
  let pressed: number;
  let detach: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    row = document.createElement('article');
    row.innerHTML = '<p>Hello</p><button type="button">Reply</button>';
    document.body.append(row);
    swipes = [];
    ended = [];
    pressed = 0;
    const handlers: MessageGestureHandlers = {
      swipe: (offset, armed) => swipes.push({ offset, armed }),
      swipeEnd: commit => ended.push(commit),
      longPress: () => {
        pressed += 1;
      },
    };
    detach = attachMessageGestures(row, handlers);
  });

  afterEach(() => {
    detach();
    row.remove();
    vi.useRealTimers();
  });

  it('follows a sideways drag and answers once it is let go past the commit distance', () => {
    touch(row, 'touchstart', 100, 300);
    touch(row, 'touchmove', 130, 302);
    expect(swipes.at(-1)).toEqual({ offset: 14, armed: false });
    touch(row, 'touchmove', 220, 304);
    expect(swipes.at(-1)?.armed).toBe(true);
    touch(row, 'touchend', 0, 0);
    expect(ended).toEqual([true]);
    expect(pressed).toBe(0);
  });

  it('lets a short drag go without answering', () => {
    touch(row, 'touchstart', 100, 300);
    touch(row, 'touchmove', 140, 301);
    touch(row, 'touchend', 0, 0);
    expect(ended).toEqual([false]);
  });

  it('leaves an up-and-down scroll and a drag toward the start of the line alone', () => {
    touch(row, 'touchstart', 100, 300);
    touch(row, 'touchmove', 104, 360);
    touch(row, 'touchmove', 200, 362);
    touch(row, 'touchend', 0, 0);
    touch(row, 'touchstart', 200, 300);
    touch(row, 'touchmove', 80, 302);
    touch(row, 'touchend', 0, 0);
    expect(swipes).toEqual([]);
    expect(ended).toEqual([]);
  });

  it('opens the actions for a press held still, and not once the finger has moved or lifted', () => {
    touch(row, 'touchstart', 100, 300);
    vi.advanceTimersByTime(460);
    expect(pressed).toBe(1);

    touch(row, 'touchstart', 100, 300);
    touch(row, 'touchmove', 100, 340);
    vi.advanceTimersByTime(460);
    touch(row, 'touchstart', 100, 300);
    touch(row, 'touchend', 0, 0);
    vi.advanceTimersByTime(460);
    expect(pressed).toBe(1);
  });

  it('starts nothing on a control inside the message', () => {
    const button = row.querySelector('button')!;
    touch(row, 'touchstart', 100, 300, button);
    touch(row, 'touchmove', 220, 300, button);
    vi.advanceTimersByTime(460);
    expect(swipes).toEqual([]);
    expect(pressed).toBe(0);
  });

  it('stops listening once detached', () => {
    detach();
    touch(row, 'touchstart', 100, 300);
    vi.advanceTimersByTime(460);
    expect(pressed).toBe(0);
  });
});
