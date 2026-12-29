import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { decisionMark, messageMark, taskMark } from '@domain/browser/attention';
import type { WorkRef } from '@domain/browser/work-pane';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { SidePanelStore, type WorkSection } from '../../../state/prefs/side-panel-store';
import { AttentionStore, roleVacantMark } from '../../../state/room/attention-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { RoomStore } from '../../../state/room/room-store';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Icon } from '../../../ui/icon/icon';
import type { IconName } from '../../../ui/icon/icons';
import { Skeleton } from '../../../ui/skeleton/skeleton';
import { NeedsYouCopy } from '../needs-you/needs-you-copy';
import { PaneCopy } from './pane-copy';
import { toMemberView } from './pane-formatters';
import { WorkSections } from './work-sections';

/** Rows shown in Needs you and in Being worked on: the first page stays this short however much is in the room. */
export const HOME_LINES = 3;

interface NeedsRow {
  readonly key: string;
  readonly icon: IconName;
  readonly text: string;
  readonly action: string;
  readonly open: () => void;
}

interface WorkingRow {
  readonly id: string;
  readonly title: string;
  readonly by: MemberView | null;
}

/**
 * The Work panel's first page: the four sections with how much is open in each, then what waits for this person and
 * who is working on what. The last two show a few lines and never the room's whole work, which lives in the sections.
 */
@Component({
  selector: 'mr-work-home',
  imports: [Avatar, Icon, Skeleton],
  providers: [NeedsYouCopy],
  templateUrl: './work-home.html',
  styleUrl: './work-home.css',
})
export class WorkHome {
  private readonly paneCopy = inject(PaneCopy);
  private readonly needsCopy = inject(NeedsYouCopy);
  private readonly vfs = inject(DATA_PLANE).vfs;
  private readonly room = inject(RoomStore, { optional: true });
  private readonly board = inject(BoardStore, { optional: true });
  private readonly decisions = inject(DecisionsStore, { optional: true });
  private readonly attentionStore = inject(AttentionStore, { optional: true });
  protected readonly sidePanel = inject(SidePanelStore);
  protected readonly sections = inject(WorkSections);
  protected readonly t = this.paneCopy.text;

  readonly roomId = input.required<string>();
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});

  readonly selectWork = output<WorkRef>();
  readonly showMessage = output<string>();
  readonly openThread = output<string>();
  /** The room has no agent curating its topics: where that is set. */
  readonly openRoles = output();

  protected readonly loading = computed(() => (this.room ? !this.room.hasStatus() : false));
  protected readonly allNeeds = signal(false);
  private readonly documents = signal<number | null>(null);

  private readonly people = computed(() => new Map((this.room?.members() ?? []).map(m => [m.id, m])));

  protected readonly needs = computed<readonly NeedsRow[]>(() => {
    const store = this.attentionStore;
    if (!store) return [];
    const a = store.attention();
    const w = this.t().work;
    const n = this.needsCopy.text();
    const nameOf = (id: string) => this.people().get(id)?.name ?? n.formerMember;
    return [
      ...a.messages.map(message => {
        const asks = message.how === 'needs-human';
        const text = asks ? n.needsHumanSingle : message.how === 'mention' ? n.mentionSingle : n.replySingle;
        return {
          key: `message:${message.id}`,
          icon: asks ? 'alert' : 'at',
          text: this.needsCopy.format(text, { name: nameOf(message.memberId) }),
          action: asks ? w.answer : w.show,
          open: () => {
            store.markSeen([messageMark(message.id)]);
            if (message.threadId) this.openThread.emit(message.threadId);
            else this.showMessage.emit(message.id);
          },
        } as const;
      }),
      ...a.decisions.map(decision => ({
        key: `decision:${decisionMark(decision)}`,
        icon: 'vote' as const,
        text: decision.question,
        action: w.vote,
        open: () => { this.selectWork.emit({ kind: 'decision', key: decision.key }); },
      })),
      ...a.tasks.map(task => ({
        key: `task:${task.id}`,
        icon: 'check' as const,
        text: task.title,
        action: w.review,
        open: () => {
          store.markSeen([taskMark(task)]);
          this.selectWork.emit({ kind: 'task', id: task.id });
        },
      })),
      ...(a.roles ?? []).map(role => ({
        key: `role:${role.role}`,
        icon: 'alert' as const,
        text: n.curatorVacant,
        action: w.reviewRules,
        open: () => {
          store.markSeen([roleVacantMark(role.role, role.epoch, role.mode, role.pinnedMemberId ?? '')]);
          this.openRoles.emit();
        },
      })),
    ];
  });

  protected readonly shownNeeds = computed(() => (this.allNeeds() ? this.needs() : this.needs().slice(0, HOME_LINES)));
  protected readonly moreNeeds = computed(() => this.needs().length - HOME_LINES);

  private readonly doing = computed(() => (this.board?.tasks() ?? []).filter(task => task.status === 'doing'));
  protected readonly working = computed<readonly WorkingRow[]>(() => {
    const urls = this.avatarUrls();
    return this.doing().slice(0, HOME_LINES).map(task => {
      const member = task.assigneeId ? this.people().get(task.assigneeId) : undefined;
      return {
        id: task.id,
        title: task.title,
        by: member ? toMemberView(member, member.name, Object.hasOwn(urls, member.id) ? urls[member.id] : undefined) : null,
      };
    });
  });
  protected readonly moreWorking = computed(() => this.doing().length - HOME_LINES);

  constructor() {
    // Only how many documents there are is read, never the documents.
    effect(cleanup => {
      const vfs = this.vfs;
      const id = this.roomId();
      this.documents.set(null);
      if (!vfs || this.room?.trust().noWorkspace) return;
      let latest = 0;
      const refresh = () => {
        const request = ++latest;
        if (vfs.state(id).status !== 'ready') return;
        vfs.list(id).then(
          docs => { if (request === latest) this.documents.set(docs.filter(doc => !doc.deleted).length); },
          () => { if (request === latest) this.documents.set(null); }
        );
      };
      const stop = vfs.changes(id, refresh);
      cleanup(() => {
        latest++;
        stop();
      });
      refresh();
    });
  }

  protected countOf(section: WorkSection): string {
    const w = this.t().work;
    if (section === 'documents') {
      const documents = this.documents();
      return documents ? this.paneCopy.plural(w.documentCount, documents) : '';
    }
    const open = section === 'tasks' ? this.board?.openCount() : section === 'decisions' ? this.decisions?.openCount() : 0;
    return open ? this.paneCopy.format(w.openCount, { n: open }) : '';
  }

  protected showMore(n: number): string {
    return this.paneCopy.format(this.t().work.showMore, { n });
  }

  protected moreInTasks(n: number): string {
    return this.paneCopy.format(this.t().work.moreInTasks, { n });
  }

  protected clearNeeds(): void {
    this.attentionStore?.clearAll();
    this.allNeeds.set(false);
  }
}
