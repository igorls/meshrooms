import { Component, computed, inject, input, output } from '@angular/core';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Button } from '../../../ui/button/button';
import { MeshCopy } from './mesh-copy';
import type { MeshNodeDisplay, MeshViewMode } from './mesh-model';

@Component({
  selector: 'mr-mesh-detail',
  imports: [Avatar, Button],
  templateUrl: './mesh-detail.html',
  styleUrl: './mesh-detail.css',
})
export class MeshDetail {
  private readonly meshCopy = inject(MeshCopy);

  protected readonly t = this.meshCopy.text;

  readonly chosen = input<MeshNodeDisplay | undefined>(undefined);
  readonly mode = input.required<MeshViewMode>();

  readonly mention = output<string>();
  readonly details = output();

  protected readonly chosenMemberView = computed<MemberView | null>(() => {
    const c = this.chosen();
    if (!c) return null;
    return {
      id: c.id,
      name: c.name,
      role: c.role,
      avatarHash: c.avatarHash,
      ...(c.state ? { status: c.state } : {}),
      ...(c.quiet ? { quiet: c.quiet } : {}),
    };
  });

  protected readonly chosenDisplayName = computed(() => {
    const c = this.chosen();
    if (!c) return '';
    return c.you ? this.meshCopy.format(this.t().youSuffix, { name: c.name }) : c.name;
  });
}
