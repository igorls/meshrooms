import { Component, inject, input } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';

@Component({
  selector: 'mr-visibility-note',
  templateUrl: './visibility-note.html',
  styleUrl: './visibility-note.css',
})
export class VisibilityNote {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly visible = input<boolean>(false);
}
