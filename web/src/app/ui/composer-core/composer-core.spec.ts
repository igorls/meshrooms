import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ComposerCore } from './composer-core';

@Component({
  imports: [ComposerCore],
  template: `
    <mr-composer-core
      [(text)]="text"
      inputLabel="Message"
      sendLabel="Send"
    />
  `,
})
class ComposerUnitHost {
  readonly text = signal('');
}

function withFieldSizingSupport(supported: boolean, run: () => void): void {
  const globalCss = globalThis.CSS;
  const originalSupports = globalCss?.supports;
  if (globalCss) {
    Object.defineProperty(globalCss, 'supports', {
      configurable: true,
      writable: true,
      value: (prop: string, val?: string) => (prop === 'field-sizing' && val === 'content' ? supported : false),
    });
  } else {
    Object.defineProperty(globalThis, 'CSS', {
      configurable: true,
      writable: true,
      value: {
        supports: (prop: string, val?: string) => (prop === 'field-sizing' && val === 'content' ? supported : false),
      },
    });
  }
  try {
    run();
  } finally {
    if (globalCss) {
      Object.defineProperty(globalCss, 'supports', {
        configurable: true,
        writable: true,
        value: originalSupports,
      });
    } else {
      Reflect.deleteProperty(globalThis, 'CSS');
    }
  }
}

describe('ComposerCore auto-grow optimization', () => {
  it('skips JS layout reads on keystrokes when CSS field-sizing: content is supported', () => {
    withFieldSizingSupport(true, () => {
      const fixture = TestBed.createComponent(ComposerUnitHost);
      fixture.detectChanges();

      const ta = fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;
      const form = fixture.nativeElement.querySelector('form') as HTMLFormElement;

      let scrollHeightReads = 0;
      Object.defineProperty(ta, 'scrollHeight', {
        configurable: true,
        get: () => {
          scrollHeightReads += 1;
          return 48;
        },
      });

      expect(form.classList.contains('is-filled')).toBe(false);

      fixture.componentInstance.text.set('Hello');
      fixture.detectChanges();
      fixture.componentInstance.text.set('Hello world');
      fixture.detectChanges();

      expect(scrollHeightReads).toBe(0);
      expect(ta.style.blockSize).toBe('');
      expect(form.classList.contains('is-filled')).toBe(true);
    });
  });

  it('reads scrollHeight only once per update in the JS fallback and toggles overflowY against maxBlockSize', () => {
    withFieldSizingSupport(false, () => {
      const fixture = TestBed.createComponent(ComposerUnitHost);
      fixture.detectChanges();

      const ta = fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;
      const form = fixture.nativeElement.querySelector('form') as HTMLFormElement;

      let scrollHeightValue = 60;
      let scrollHeightReads = 0;
      Object.defineProperty(ta, 'scrollHeight', {
        configurable: true,
        get: () => {
          scrollHeightReads += 1;
          return scrollHeightValue;
        },
      });
      Object.defineProperty(ta, 'offsetHeight', { configurable: true, get: () => 40 });
      Object.defineProperty(ta, 'clientHeight', { configurable: true, get: () => 40 });
      ta.style.maxBlockSize = '120px';

      fixture.componentInstance.text.set('Line 1\nLine 2');
      fixture.detectChanges();

      expect(scrollHeightReads).toBe(1);
      expect(ta.style.blockSize).toBe('60px');
      expect(ta.style.overflowY).toBe('hidden');
      expect(form.classList.contains('is-filled')).toBe(true);

      scrollHeightValue = 180;
      fixture.componentInstance.text.set('Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7');
      fixture.detectChanges();

      expect(scrollHeightReads).toBe(2);
      expect(ta.style.blockSize).toBe('180px');
      expect(ta.style.overflowY).toBe('auto');
    });
  });
});
