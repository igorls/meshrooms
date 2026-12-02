import { Component, input } from '@angular/core';
import type { VfsDiffResult } from '../../../data-plane/protocol.model';

/** What changed from an earlier version of a document to now, line by line, each change marked at its edge. */
@Component({
  selector: 'mr-document-diff',
  templateUrl: './document-diff.html',
  styleUrl: './document-diff.css',
})
export class DocumentDiff {
  readonly diff = input.required<VfsDiffResult>();
  readonly heading = input.required<string>();
  /** The counts of lines added and removed, or that the texts are the same. */
  readonly summary = input.required<string>();
}
