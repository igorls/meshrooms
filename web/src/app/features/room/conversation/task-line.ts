import { Component, computed, inject, input, output } from '@angular/core';
import { MAX_TIME, issueLabel } from '@domain/browser/board';
import type { TaskEventSummary, ThreadSummaryView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { ThreadPill } from './thread-pill';

type TaskLineInput = TaskEventSummary & { readonly threadSummary?: ThreadSummaryView };

@Component({
  selector: 'mr-task-line',
  imports: [ThreadPill, TimeAgo],
  templateUrl: './task-line.html',
  styleUrl: './task-line.css',
})
export class TaskLineRow {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<TaskLineInput>();
  readonly viewerId = input<string | undefined>(undefined);

  readonly openTask = output<string>();
  readonly openThread = output<string>();

  protected readonly clampedAt = computed(() => Math.min(this.row().at, MAX_TIME));

  protected readonly description = computed(() => {
    const s = this.row();
    const r = this.text().rows;
    const viewer = this.viewerId();
    const actor =
      viewer && s.memberId === viewer
        ? r.youSubject
        : s.actorKnown && s.actorName
          ? s.actorName
          : r.formerMember;

    if (s.removed) {
      return this.copy.format(r.taskRemoved, { actor, title: s.title });
    }
    if (s.created) {
      return this.copy.format(r.taskCreated, { actor, title: s.title });
    }
    if (s.renamedFrom !== null) {
      return this.copy.format(r.taskRenamed, { actor, from: s.renamedFrom, title: s.title });
    }
    if (s.changedStatus !== null) {
      return this.copy.format(r.taskStatusChanged, {
        actor,
        title: s.title,
        status: r.taskStatusLabels[s.changedStatus],
      });
    }
    if (s.assigneeChanged) {
      if (s.assigneeId === null) {
        return this.copy.format(r.taskUnassigned, { actor, title: s.title });
      }
      const assignee =
        viewer && s.assigneeId === viewer
          ? r.you
          : s.assigneeKnown && s.assigneeName
            ? s.assigneeName
            : r.formerMember;
      return this.copy.format(r.taskAssigned, { actor, title: s.title, assignee });
    }
    if (s.issueChanged) {
      if (s.issue === null) {
        return this.copy.format(r.taskIssueUnlinked, { actor, title: s.title });
      }
      return this.copy.format(r.taskIssueLinked, {
        actor,
        title: s.title,
        issue: issueLabel(s.issue),
      });
    }
    if (s.notesEdited) {
      return this.copy.format(r.taskNotesUpdated, { actor, title: s.title });
    }
    return this.copy.format(r.taskUpdated, { actor, title: s.title });
  });
}
