import { Directive, TemplateRef, inject, input } from '@angular/core';

@Directive({
  selector: 'ng-template[mrRichSlot]',
})
export class RichSlot {
  readonly name = input.required<string>({ alias: 'mrRichSlot' });
  readonly template = inject(TemplateRef<unknown>);
}
