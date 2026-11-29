import { Component, computed, input } from '@angular/core';
import { ICONS, type IconName } from './icons';

@Component({
  selector: 'svg[mrIcon]',
  template: `@for (d of paths(); track $index) {<svg:path [attr.d]="d" />}`,
  styleUrl: './icon.css',
  host: {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    '[attr.width]': 'size()',
    '[attr.height]': 'size()',
    '[attr.stroke-width]': 'stroke()',
    '[attr.data-icon]': 'name()',
    '[class.mr-icon--mirrored]': 'mirrored()',
  },
})
export class Icon {
  readonly name = input.required<IconName>();
  readonly size = input<number>(18);
  readonly stroke = input<number>(1.7);

  protected readonly paths = computed(() => ICONS[this.name()].paths);
  protected readonly mirrored = computed(() => Boolean((ICONS[this.name()] as { mirrored?: boolean }).mirrored));
}
