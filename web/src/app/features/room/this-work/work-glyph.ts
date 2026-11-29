import { Component, computed, input } from '@angular/core';
import type { TaskStatus } from '@domain/collab';

export type WorkGlyphKind = TaskStatus | 'decision' | 'back' | 'board' | 'chat';

@Component({
  selector: 'mr-work-glyph',
  templateUrl: './work-glyph.html',
  styleUrl: './work-glyph.css',
  host: {
    class: 'mr-work-glyph',
    '[class]': 'toneClass()',
    'aria-hidden': 'true',
  },
})
export class WorkGlyph {
  readonly kind = input.required<WorkGlyphKind>();
  readonly size = input<number>(16);

  protected readonly toneClass = computed(() => `mr-work-glyph is-${this.kind()}`);
}
