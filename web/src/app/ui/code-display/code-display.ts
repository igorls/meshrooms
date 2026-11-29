import { Directive, computed, input } from '@angular/core';

export type CodeKind = 'link-code' | 'offer' | 'fingerprint' | 'phrase';

@Directive({
  selector: 'code[mrCode], output[mrCode]',
  host: {
    '[class]': 'hostClass()',
  },
})
export class CodeDisplay {
  readonly kind = input<CodeKind>('link-code');

  protected readonly hostClass = computed(() => `mr-code mr-code--${this.kind()}`);
}
