import { Component, input } from '@angular/core';

/** The room has no documents yet: a page writing itself, and what to do about it. */
@Component({
  selector: 'mr-documents-empty',
  templateUrl: './documents-empty.html',
  styleUrl: './documents-empty.css',
})
export class DocumentsEmpty {
  readonly heading = input.required<string>();
  readonly body = input.required<string>();
}
