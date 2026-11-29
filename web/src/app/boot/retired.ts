import { Component, inject } from '@angular/core';
import { Copy } from '../platform/i18n/copy';
import { Wordmark } from '../ui/wordmark/wordmark';

@Component({
  selector: 'mr-retired',
  imports: [Wordmark],
  templateUrl: './retired.html',
  styleUrl: './retired.css',
})
export class Retired {
  protected readonly text = inject(Copy).select('common');
}
