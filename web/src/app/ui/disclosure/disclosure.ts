import { DOCUMENT } from '@angular/common';
import { DestroyRef, Directive, ElementRef, effect, inject, input, model } from '@angular/core';

@Directive({
  selector: 'details[mrDisclosure]',
  host: {
    class: 'mr-disclosure',
    '(toggle)': 'onToggle()',
  },
})
export class Disclosure {
  private readonly el = inject<ElementRef<HTMLDetailsElement>>(ElementRef);
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);

  readonly open = model<boolean>(false);
  readonly revealOnHash = input<string | null>(null);

  constructor() {
    let lastPushedOpen: boolean | undefined;
    effect(() => {
      const wantOpen = this.open();
      if (wantOpen === lastPushedOpen) return;
      lastPushedOpen = wantOpen;
      const details = this.el.nativeElement;
      if (details.open !== wantOpen) {
        details.open = wantOpen;
      }
    });

    effect(() => {
      const hashTarget = this.revealOnHash();
      if (!hashTarget) return;
      this.checkHash(hashTarget);
    });

    const win = this.doc.defaultView;
    if (win) {
      const onHashChange = () => {
        const hashTarget = this.revealOnHash();
        if (hashTarget) this.checkHash(hashTarget);
      };
      win.addEventListener('hashchange', onHashChange);
      this.destroyRef.onDestroy(() => {
        win.removeEventListener('hashchange', onHashChange);
      });
    }
  }

  private checkHash(hashTarget: string): void {
    const normalized = hashTarget.startsWith('#') ? hashTarget : `#${hashTarget}`;
    if (this.doc.location.hash === normalized) {
      this.el.nativeElement.open = true;
      this.open.set(true);
    }
  }

  protected onToggle(): void {
    const isOpen = this.el.nativeElement.open;
    if (isOpen !== this.open()) {
      this.open.set(isOpen);
    }
  }
}
