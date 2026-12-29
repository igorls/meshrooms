import { issueLabel, type TaskEvent } from '@domain/browser/board';
import { isTied } from '@domain/browser/decision-rules';
import type { Decision } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import type { MemberView } from '../../../ui/avatar/avatar';
import type { PaneCopy } from './pane-copy';

export function toMemberView(
  member: Pick<BrowserMember, 'id' | 'name' | 'role' | 'avatar'> | undefined,
  fallbackName: string,
  avatarUrl?: string | null
): MemberView {
  return {
    id: member?.id ?? '',
    name: member?.name ?? fallbackName,
    role: member?.role ?? 'human',
    avatarHash: member?.avatar ?? null,
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
  };
}

export function formatShortDuration(ms: number, paneCopy: PaneCopy): string {
  const d = paneCopy.text().roomSettings.members.duration;
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return d.justNow;
  if (minutes < 60) return paneCopy.format(d.minutes, { n: minutes });
  if (minutes < 48 * 60) return paneCopy.format(d.hours, { n: Math.floor(minutes / 60) });
  return paneCopy.format(d.days, { n: Math.floor(minutes / 1440) });
}

export function formatTimeLeft(closesAt: number, now: number, paneCopy: PaneCopy): string {
  const dec = paneCopy.text().decisions;
  const minutes = Math.ceil((closesAt - now) / 60_000);
  if (minutes <= 0) return dec.timeLeftClosing;
  if (minutes < 60) return paneCopy.format(dec.timeLeftMinutes, { n: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return paneCopy.format(dec.timeLeftHours, { n: hours });
  return paneCopy.format(dec.timeLeftDays, { n: Math.round(hours / 24) });
}

export function formatDecisionSummary(decision: Decision, paneCopy: PaneCopy): string {
  const dec = paneCopy.text().decisions;
  const label = (id: string) => decision.options.find(o => o.id === id)?.label ?? dec.anOption;
  if (decision.state === 'withdrawn') return dec.summaryWithdrawn;
  const t = decision.tally;
  if (decision.state === 'closed' && !decision.verified) return dec.summaryChecking;
  if (decision.state === 'closed') {
    if (t.result === 'decided') {
      return paneCopy.format(dec.summaryDecided, { option: label(t.optionIds[0]) });
    }
    if (t.result === 'draw') {
      return paneCopy.format(dec.summaryDraw, {
        options: paneCopy.list(t.optionIds.map(label)),
      });
    }
    return dec.summaryNoVotes;
  }
  if (isTied(decision)) return dec.summaryTied;
  if (decision.votesNeeded !== undefined && t.voters < decision.votesNeeded) {
    return paneCopy.plural(dec.summaryVotesNeeded, decision.votesNeeded, { voters: t.voters });
  }
  return paneCopy.plural(dec.summaryVotes, t.people, { voters: t.voters });
}

export function describeTaskHistory(
  event: TaskEvent,
  name: (memberId: string, subject?: boolean) => string,
  paneCopy: PaneCopy,
  here = false
): string {
  const v = paneCopy.text().thisWork.historyVerbs;
  const target = here ? v.thisTask : `“${event.title}”`;
  const actor = name(event.memberId, true);
  if (event.removed) {
    return paneCopy.format(v.removed, { actor, target });
  }

  const phrases: string[] = [];
  const it = () => (phrases.length > 0 ? v.thisTask : target);

  if (event.created) phrases.push(paneCopy.format(v.created, { target }));
  if (event.updated) phrases.push(paneCopy.format(v.updated, { target }));
  if (event.renamedFrom !== undefined) {
    phrases.push(
      here
        ? paneCopy.format(v.renamedHere, { target: it(), title: event.title })
        : paneCopy.format(v.renamedThere, { from: event.renamedFrom, target })
    );
  }
  if (event.assigneeId !== undefined) {
    if (event.assigneeId === null) {
      phrases.push(paneCopy.format(v.unassigned, { target: it() }));
    } else if (event.assigneeId === event.memberId) {
      phrases.push(paneCopy.format(v.took, { target: it() }));
    } else {
      phrases.push(
        paneCopy.format(v.assigned, { target: it(), assignee: name(event.assigneeId) })
      );
    }
  }
  if (event.status) {
    const moveTemplate =
      event.status === 'todo'
        ? v.movedTodo
        : event.status === 'doing'
          ? v.movedDoing
          : event.status === 'review'
            ? v.movedReview
            : v.movedDone;
    phrases.push(paneCopy.format(moveTemplate, { target: it() }));
  }
  if (event.notes) {
    phrases.push(paneCopy.format(v.editedNotes, { target: it() }));
  }
  if (
    event.issue !== undefined &&
    !(event.created && event.issue && issueLabel(event.issue) === event.title)
  ) {
    phrases.push(
      event.issue === null
        ? paneCopy.format(v.unlinkedIssue, { target: it() })
        : paneCopy.format(v.linkedIssue, { target: it(), issue: issueLabel(event.issue) })
    );
  }

  const actions = phrases.length > 1 ? paneCopy.list(phrases) : (phrases[0] ?? '');
  return paneCopy.format(v.summary, { actor, actions });
}
