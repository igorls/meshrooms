import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';

@Service()
export class FocusReturn {
  private readonly doc = inject(DOCUMENT);

  capture(): () => void {
    const active = this.doc.activeElement;
    const opener = active instanceof HTMLElement ? active : null;
    return () => {
      if (opener && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }
}
