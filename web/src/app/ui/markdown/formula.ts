import { Directive, ElementRef, effect, inject, input } from '@angular/core';

/** Load the typesetter only for visible math. KaTeX creates DOM nodes, never peer-authored HTML. */
@Directive({
  selector: 'span[mrFormula]',
  host: { class: 'mr-formula', '[class.is-display]': 'display()' },
})
export class Formula {
  readonly mrFormula = input.required<string>();
  readonly display = input.required<boolean>();
  private readonly host = inject<ElementRef<HTMLSpanElement>>(ElementRef);

  constructor() {
    effect((cleanup) => {
      const raw = this.mrFormula();
      const displayMode = this.display();
      const delimiter = raw.startsWith('$') && !displayMode ? 1 : 2;
      const host = this.host.nativeElement;
      host.textContent = raw;
      if (raw.length > 2052) return;
      let active = true;
      cleanup(() => {
        active = false;
      });
      void import('katex')
        .then(({ render }) => {
          if (!active) return;
          render(raw.slice(delimiter, -delimiter), host, {
            displayMode,
            output: 'mathml',
            throwOnError: true,
            strict: 'error',
            trust: false,
            maxSize: 12,
            maxExpand: 250,
          });
        })
        .catch(() => {
          // A malformed expression or missing offline chunk must leave the original source readable.
          if (active) host.textContent = raw;
        });
    });
  }
}
