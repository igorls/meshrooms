import { Component, computed, inject, input, output } from '@angular/core';
import { InlineConfirm } from '../../../ui/inline-confirm/inline-confirm';
import { PaneCopy } from '../side-pane/pane-copy';

/**
 * The host shares the room's documents and canvas with a member, earlier ones included: it cannot be taken back. Loaded
 * only when the host picks the share action (`@defer`).
 */
@Component({
  selector: 'mr-workspace-share-confirm',
  imports: [InlineConfirm],
  templateUrl: './workspace-share-confirm.html',
})
export class WorkspaceShareConfirm {
  private readonly paneCopy = inject(PaneCopy);
  protected readonly t = this.paneCopy.text;
  readonly name = input.required<string>();
  readonly busy = input<boolean>(false);
  readonly confirmed = output();
  readonly cancelled = output();

  protected readonly message = computed(() =>
    this.paneCopy.format(this.t().roomSettings.members.confirmShareWorkspace, { name: this.name() })
  );
}
