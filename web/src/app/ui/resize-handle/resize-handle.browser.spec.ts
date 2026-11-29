import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { ResizeHandle } from './resize-handle';
import { ResizeHandleHarness } from './resize-handle.harness';

@Component({
  imports: [ResizeHandle],
  template: `
    <div id="workspace">
      <div
        mrResizeHandle
        [(value)]="width"
        [min]="300"
        [max]="600"
        [step]="24"
        [defaultValue]="380"
        controls="task-board"
        ariaLabel="Resize tasks panel"
        cssVar="--board-width"
        (committed)="lastCommitted = $event"
      ></div>
      <div id="task-board"></div>
    </div>
  `,
})
class ResizeHost {
  readonly width = signal(380);
  lastCommitted: number | undefined;
}

describe('div[mrResizeHandle]', () => {
  it('writes CSS var during drag, commits on pointercancel/blur, and supports keyboard + reset', async () => {
    const fixture = TestBed.createComponent(ResizeHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(ResizeHandleHarness);

    expect(await harness.getControls()).toBe('task-board');
    expect(await harness.getValueNow()).toBe(380);

    const workspace = fixture.nativeElement.querySelector('#workspace') as HTMLElement;
    const handle = fixture.nativeElement.querySelector('div[mrResizeHandle]') as HTMLElement;

    // Drag left by 50px -> widens to 430px without updating model until end
    handle.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 1, button: 0, clientX: 500, bubbles: true })
    );
    handle.dispatchEvent(
      new PointerEvent('pointermove', { pointerId: 1, clientX: 450, bubbles: true })
    );
    // Second concurrent pointer must be ignored
    handle.dispatchEvent(
      new PointerEvent('pointermove', { pointerId: 2, clientX: 200, bubbles: true })
    );
    expect(workspace.style.getPropertyValue('--board-width')).toBe('430px');
    expect(handle.getAttribute('aria-valuenow')).toBe('430');
    expect(fixture.componentInstance.width()).toBe(380);

    // Interrupted gesture via pointercancel still commits cleanly and clears resizing class
    handle.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }));
    await fixture.whenStable();
    expect(fixture.componentInstance.width()).toBe(430);
    expect(fixture.componentInstance.lastCommitted).toBe(430);
    expect(document.documentElement.classList.contains('mr-resizing')).toBe(false);

    // Interrupted gesture via window blur
    handle.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 3, button: 0, clientX: 500, bubbles: true })
    );
    handle.dispatchEvent(
      new PointerEvent('pointermove', { pointerId: 3, clientX: 480, bubbles: true })
    );
    window.dispatchEvent(new Event('blur'));
    await fixture.whenStable();
    expect(fixture.componentInstance.width()).toBe(450);

    // Keyboard ArrowRight narrows by step (24)
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await fixture.whenStable();
    expect(fixture.componentInstance.width()).toBe(426);

    // Double-click resets to defaultValue
    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await fixture.whenStable();
    expect(fixture.componentInstance.width()).toBe(380);
  });
});
