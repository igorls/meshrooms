import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, computed, inject, signal } from '@angular/core';

@Service()
export class Visibility {
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _visible = signal<boolean>(this.doc.visibilityState !== 'hidden');
  readonly visible = this._visible.asReadonly();
  readonly hidden = computed(() => !this._visible());

  constructor() {
    const onChange = () => {
      this._visible.set(this.doc.visibilityState !== 'hidden');
    };
    this.doc.addEventListener('visibilitychange', onChange);
    this.destroyRef.onDestroy(() => {
      this.doc.removeEventListener('visibilitychange', onChange);
    });
  }
}
