import { Component, computed, input } from '@angular/core';

export type NoticeTone = 'error' | 'success' | 'warn' | 'info' | 'upgrade' | 'recovery';
export type NoticeLive = 'alert' | 'status' | null;

@Component({
  selector: '[mrNotice]',
  templateUrl: './notice.html',
  styleUrl: './notice.css',
  host: {
    '[class]': 'hostClass()',
    '[attr.role]': 'live()',
  },
})
export class Notice {
  readonly tone = input<NoticeTone>('info');
  readonly live = input<NoticeLive>('status');

  protected readonly hostClass = computed(() => `mr-notice mr-notice--${this.tone()}`);
}
