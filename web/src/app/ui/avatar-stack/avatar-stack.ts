import { Component, computed, input } from '@angular/core';
import { Avatar, type AvatarSize, type MemberView } from '../avatar/avatar';
import { StatusDot } from '../status-dot/status-dot';

@Component({
  selector: 'mr-avatar-stack',
  imports: [Avatar, StatusDot],
  templateUrl: './avatar-stack.html',
  styleUrl: './avatar-stack.css',
  host: {
    class: 'mr-avatar-stack',
    '[class.mr-avatar-stack--overlap]': 'overlap()',
    '[class.mr-avatar-stack--xs]': "size() === 'xs'",
    'aria-hidden': 'true',
  },
})
export class AvatarStack {
  readonly members = input.required<readonly MemberView[]>();
  readonly max = input<number>(5);
  readonly overlap = input<boolean>(true);
  readonly size = input<AvatarSize>('sm');

  protected readonly visible = computed(() => this.members().slice(0, Math.max(0, this.max())));
  protected readonly overflow = computed(() =>
    Math.max(0, this.members().length - Math.max(0, this.max()))
  );
}
