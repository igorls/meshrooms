import {
  Component,
  DestroyRef,
  type Signal,
  computed,
  effect,
  inject,
  isSignal,
  signal,
  untracked,
} from '@angular/core';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Clock } from '../../../platform/clock';
import { Formatters } from '../../../platform/i18n/formatters';
import { Visibility } from '../../../platform/visibility';
import { PresenceStore } from '../../../state/room/presence-store';
import { Button } from '../../../ui/button/button';
import { DIALOG_DATA, DIALOG_REF, DialogService, type DialogRef } from '../../../ui/dialog/dialog';
import { Icon } from '../../../ui/icon/icon';
import { SegmentedToggle, type SegmentedToggleOption } from '../../../ui/segmented-toggle/segmented-toggle';
import { MeshCopy } from './mesh-copy';
import { MeshDetail } from './mesh-detail';
import { MeshLegend } from './mesh-legend';
import {
  buildMeshDisplayNodes,
  type MeshDialogData,
  type MeshDialogResult,
  type MeshViewMode,
  type PeerPath,
} from './mesh-model';
import { MeshStage } from './mesh-stage';

export type { MeshDialogData, MeshDialogResult, MeshMessageInput, MeshNodeDisplay, MeshViewMode } from './mesh-model';
export { stageLayout, buildMeshDisplayNodes } from './mesh-model';

const POLL_INTERVAL_MS = 4_000;

function readMaybeSignal<T>(value: Signal<T> | T | undefined, fallback: T): T {
  if (value === undefined) return fallback;
  return isSignal(value) ? value() : value;
}

export function openMeshDialog(
  dialogs: DialogService,
  data: MeshDialogData
): DialogRef<MeshDialogResult | undefined> {
  return dialogs.open<MeshDialog, MeshDialogData, MeshDialogResult | undefined>(MeshDialog, {
    data,
    size: 'mesh',
    presentation: 'sheet-compact',
    labelledBy: 'mr-mesh-title',
    describedBy: 'mr-mesh-summary',
  });
}

@Component({
  selector: 'mr-mesh-dialog',
  imports: [Button, Icon, SegmentedToggle, MeshStage, MeshLegend, MeshDetail],
  providers: [MeshCopy],
  templateUrl: './mesh-dialog.html',
  styleUrl: './mesh-dialog.css',
})
export class MeshDialog {
  private readonly plane = inject(DATA_PLANE);
  private readonly clock = inject(Clock);
  private readonly visibility = inject(Visibility);
  private readonly formatters = inject(Formatters);
  private readonly meshCopy = inject(MeshCopy);
  private readonly destroyRef = inject(DestroyRef);
  private readonly presenceStore = inject(PresenceStore, { optional: true });
  private readonly ref = inject<DialogRef<MeshDialogResult | undefined>>(DIALOG_REF);
  private readonly data = inject<MeshDialogData | undefined>(DIALOG_DATA, { optional: true });

  protected readonly t = this.meshCopy.text;

  protected readonly connections = computed(
    () => this.data?.connections ?? (!this.plane.isLocal && !!this.plane.paths)
  );
  protected readonly view = signal<MeshViewMode>('agents');
  protected readonly mode = computed<MeshViewMode>(() =>
    this.connections() ? this.view() : 'agents'
  );
  protected readonly selectedId = signal<string | undefined>(undefined);
  protected readonly announce = signal('');
  protected readonly stageWidthPx = signal(720);
  protected readonly pathsSnapshot = signal<Readonly<Record<string, PeerPath>> | null>(null);

  private lastPollAt = 0;

  protected readonly viewOptions = computed<readonly SegmentedToggleOption<MeshViewMode>[]>(() => {
    const t = this.t();
    return [
      { value: 'agents', label: t.viewAgents },
      { value: 'links', label: t.viewLinks },
    ];
  });

  private readonly members = computed(() => readMaybeSignal(this.data?.members, []));
  private readonly devices = computed(() => readMaybeSignal(this.data?.devices, []));
  private readonly memberId = computed(() => readMaybeSignal(this.data?.memberId, undefined));
  private readonly ownerId = computed(() => readMaybeSignal(this.data?.ownerId, undefined));
  private readonly adminIds = computed(() => readMaybeSignal(this.data?.adminIds, []));
  private readonly activity = computed(() => readMaybeSignal(this.data?.activity, {}));
  private readonly connected = computed(() => readMaybeSignal(this.data?.connected, []));
  private readonly tasks = computed(() => readMaybeSignal(this.data?.tasks, []));
  private readonly messages = computed(() => readMaybeSignal(this.data?.messages, []));
  private readonly olderAvailable = computed(() =>
    readMaybeSignal(this.data?.olderAvailable, false)
  );

  private readonly meshGraph = computed(() =>
    buildMeshDisplayNodes({
      members: this.members(),
      devices: this.devices(),
      memberId: this.memberId(),
      ownerId: this.ownerId(),
      adminIds: this.adminIds(),
      activity: this.activity(),
      connected: this.connected(),
      paths: this.connections() ? this.pathsSnapshot() : null,
      tasks: this.tasks(),
      messages: this.messages(),
      olderAvailable: this.olderAvailable(),
      now: this.clock.minute(),
      stageWidthPx: this.stageWidthPx(),
      mode: this.mode(),
      text: this.t(),
      format: (tpl, params) => this.meshCopy.format(tpl, params),
      plural: (forms, count) => this.meshCopy.plural(forms, count),
      formatList: items => this.formatters.current().list.format(items),
    })
  );

  protected readonly nodes = computed(() => this.meshGraph().nodes);
  protected readonly layout = computed(() => this.meshGraph().layout);

  protected readonly chosen = computed(() => {
    const id = this.selectedId();
    return id ? this.nodes().find(n => n.id === id) : undefined;
  });

  protected readonly summary = computed(() => {
    const nodes = this.nodes();
    const peopleCount = nodes.filter(n => n.role === 'human').length;
    const agents = nodes.filter(n => n.role === 'agent');
    const workingCount = agents.filter(n => n.state === 'working' && !n.quiet).length;
    const t = this.t();
    const people = this.meshCopy.plural(t.peopleCount, peopleCount);
    const agentsText = this.meshCopy.plural(t.agentsCount, agents.length);
    if (workingCount > 0) {
      return this.meshCopy.format(t.summaryWithWorking, {
        people,
        agents: agentsText,
        n: workingCount,
      });
    }
    return this.meshCopy.format(t.summary, {
      people,
      agents: agentsText,
    });
  });

  constructor() {
    // Clear selection when a picked member leaves the room.
    effect(() => {
      const sel = this.selectedId();
      const list = this.nodes();
      if (sel && !list.some(n => n.id === sel)) {
        this.selectedId.set(undefined);
      }
    });

    // Poll paths every 4s only while open (this dialog instance is alive) and visible (P-16).
    effect(onCleanup => {
      if (!this.connections() || !this.visibility.visible()) return;
      const release = this.clock.acquireSecond();
      untracked(() => {
        this.lastPollAt = Date.now();
        void this.pollPaths();
      });
      onCleanup(release);
    });

    effect(() => {
      if (!this.connections() || !this.visibility.visible()) return;
      const now = this.clock.second();
      if (now - this.lastPollAt >= POLL_INTERVAL_MS) {
        this.lastPollAt = now;
        void this.pollPaths();
      }
    });

    this.destroyRef.onDestroy(() => {
      // Clear cached paths on close so a reopen never shows stale paths (P-16).
      this.pathsSnapshot.set(null);
    });
  }

  protected onViewChange(next: MeshViewMode): void {
    this.view.set(next);
  }

  protected onPickNode(id: string): void {
    const next = this.selectedId() === id ? undefined : id;
    this.selectedId.set(next);
    const node = next ? this.nodes().find(n => n.id === next) : undefined;
    this.announce.set(node ? node.accessibleLabel : '');
  }

  protected onStageWidth(width: number): void {
    if (width > 0) {
      this.stageWidthPx.set(width);
    }
  }

  protected onMention(name: string): void {
    this.data?.onMention?.(name);
    this.ref.close({ action: 'mention', name });
  }

  protected onDetails(): void {
    this.data?.onDetails?.();
    this.ref.close({ action: 'details' });
  }

  protected close(): void {
    this.ref.close(undefined);
  }

  private async pollPaths(): Promise<void> {
    try {
      let res: Readonly<Record<string, PeerPath>> | null = null;
      if (this.data?.refreshPaths) {
        res = await this.data.refreshPaths();
      } else if (this.presenceStore) {
        res = await this.presenceStore.refreshPaths();
      } else if (this.data?.roomId && this.plane.paths) {
        res = await this.plane.paths(this.data.roomId);
      }
      if (res) {
        this.pathsSnapshot.set(res);
      }
    } catch {
      // Next 4s tick retries cleanly.
    }
  }
}
