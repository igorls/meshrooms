import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor } from '../../../ui/agent-mark/agent-marks';
import { Component, computed, inject, input, output } from '@angular/core';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { StatusDot } from '../../../ui/status-dot/status-dot';
import { MeshCopy } from './mesh-copy';
import { MESH_HEIGHT, MESH_WIDTH, type MeshNodeDisplay, type MeshViewMode } from './mesh-model';

@Component({
  selector: 'button[mrMeshNode]',
  imports: [Avatar, StatusDot, AgentMark],
  templateUrl: './mesh-node.html',
  styleUrl: './mesh-node.css',
  host: {
    type: 'button',
    class: 'mr-mesh-node',
    '[class.is-person]': 'node().role === "human"',
    '[class.is-agent]': 'node().role === "agent"',
    '[class.is-working]': 'node().state === "working"',
    '[class.is-quiet]': '!!node().quiet',
    '[class.is-offline]': 'node().state === "offline"',
    '[class.is-you]': '!!node().you',
    '[class.is-dim]': 'dimmed()',
    '[style.left.%]': 'leftPct()',
    '[style.top.%]': 'topPct()',
    '[style.--node-delay]': 'delayCss()',
    '[attr.aria-pressed]': 'selected()',
    '(click)': 'picked.emit()',
    '(mouseenter)': 'hoverChange.emit(true)',
    '(mouseleave)': 'hoverChange.emit(false)',
    '(focus)': 'onFocus($event)',
    '(blur)': 'hoverChange.emit(false)',
  },
})
export class MeshNodeButton {
  private readonly meshCopy = inject(MeshCopy);

  protected readonly t = this.meshCopy.text;

  readonly node = input.required<MeshNodeDisplay>();
  readonly mode = input.required<MeshViewMode>();
  readonly selected = input<boolean>(false);
  readonly dimmed = input<boolean>(false);

  readonly picked = output();
  readonly hoverChange = output<boolean>();

  protected readonly leftPct = computed(() => (this.node().point.x / MESH_WIDTH) * 100);
  protected readonly topPct = computed(() => (this.node().point.y / MESH_HEIGHT) * 100);
  protected readonly delayCss = computed(() => `${String(Math.min(this.node().index * 22, 150))}ms`);

  protected readonly mark = computed(() => agentMarkFor(this.node().harness));
  protected readonly showsTag = computed(() => {
    const n = this.node();
    return this.mode() === 'links' && !!n.pathTag && !!n.path && n.path !== 'none';
  });

  protected readonly memberView = computed<MemberView>(() => {
    const n = this.node();
    return {
      id: n.id,
      name: n.name,
      role: n.role,
      avatarHash: n.avatarHash,
      ...(n.state ? { status: n.state } : {}),
      ...(n.quiet ? { quiet: n.quiet } : {}),
    };
  });

  protected onFocus(event: FocusEvent): void {
    const el = event.currentTarget as HTMLElement | null;
    if (el?.matches(':focus-visible')) {
      this.hoverChange.emit(true);
    }
  }
}
