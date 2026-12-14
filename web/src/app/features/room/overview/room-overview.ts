import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import type { AgentActivity } from '@domain/browser/activity';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import type { VfsDocSummary } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { Formatters } from '../../../platform/i18n/formatters';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { BoardStore } from '../../../state/room/board-store';
import { RoomStore } from '../../../state/room/room-store';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor } from '../../../ui/agent-mark/agent-marks';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Icon } from '../../../ui/icon/icon';
import { StatusDot } from '../../../ui/status-dot/status-dot';
import type { ReplyAuthorLink } from '../room-details/agent-row';

@Component({
  selector: 'mr-room-overview',
  imports: [AgentMark, Avatar, Icon, StatusDot],
  templateUrl: './room-overview.html',
  styleUrl: './room-overview.css',
})
export class RoomOverview {
  readonly roomId = input.required<string>();
  readonly activity = input.required<ReadonlyMap<string, AgentActivity>>();
  readonly replyAuthorsByMember = input.required<Readonly<Record<string, readonly ReplyAuthorLink[]>>>();
  readonly avatars = input.required<Readonly<Record<string, string>>>();
  readonly closed = output();
  readonly openTask = output<string>();
  readonly openDocument = output<string>();
  readonly showAgent = output<string>();
  readonly openMesh = output();

  private readonly room = inject(RoomStore);
  private readonly board = inject(BoardStore);
  protected readonly panel = inject(SidePanelStore);
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);
  protected readonly text = this.copy.select('room');
  protected readonly vfs = inject(DATA_PLANE).vfs;
  protected readonly docs = signal<readonly VfsDocSummary[]>([]);
  protected readonly shared = computed(() => !!this.vfs && !this.room.trust().noWorkspace);
  private readonly people = computed(
    () =>
      new Map(
        this.room.members().map((m) => {
          const member: MemberView = {
            id: m.id,
            name: m.name,
            role: m.role ?? 'human',
            avatarUrl: this.avatars()[m.id],
          };
          return [m.id, member];
        }),
      ),
  );
  /** Only show current, reported work. Connected by itself says nothing about what an agent is doing. */
  private activityDetail(id: string, activity?: AgentActivity): string | undefined {
    if (!activity || !('since' in activity) || activity.quiet !== undefined) return;
    if (activity.note) return activity.note;
    if (activity.state !== 'working') return;
    for (const taskId of activity.on.tasks ?? []) {
      const task = this.board.tasks().find(t => t.id === taskId);
      if (task) return `${this.text().away.kinds.task} · ${task.title}`;
    }
    const links = this.replyAuthorsByMember();
    if (!Object.hasOwn(links, id) || !links[id].length) return;
    const replies = links[id];
    const names = [...new Set(replies.map(reply => reply.name))];
    return this.copy.format(this.text().composer.replyDraftLabel, {
      target: this.formatters.current().list.format(names),
    });
  }

  protected readonly agents = computed(() =>
    this.room
      .members()
      .filter((m) => m.role === 'agent')
      .map((m) => {
        const activity = this.activity().get(m.id);
        return {
          member: this.people().get(m.id),
          id: m.id,
          name: m.name,
          detail: this.activityDetail(m.id, activity),
          mark: agentMarkFor(m.harness),
          harness: m.harness,
          state: activity?.state ?? 'offline',
          quiet: activity && 'quiet' in activity && activity.quiet !== undefined,
        };
      }),
  );
  protected readonly tasks = computed(() =>
    this.board
      .tasks()
      .map((task) => ({
        task,
        done: task.status === 'done',
        assignee: task.assigneeId ? this.people().get(task.assigneeId) : undefined,
      }))
      .sort((a, b) => Number(a.done) - Number(b.done)),
  );
  protected readonly done = computed(() => this.tasks().filter((row) => row.done).length);

  constructor() {
    effect((cleanup) => {
      const vfs = this.vfs;
      const id = this.roomId();
      this.docs.set([]);
      if (!vfs || !this.shared()) return;
      let revision = 0;
      const refresh = () => {
        const request = ++revision;
        if (vfs.state(id).status !== 'ready') {
          this.docs.set([]);
          return;
        }
        void vfs.list(id).then(
          (docs) => {
            if (request === revision)
              this.docs.set(
                [...docs].filter((d) => !d.deleted).sort((a, b) => b.updatedAt - a.updatedAt),
              );
          },
          () => {
            if (request === revision) this.docs.set([]);
          },
        );
      };
      const stop = vfs.changes(id, refresh);
      cleanup(() => {
        revision++;
        stop();
      });
      refresh();
    });
  }
}
