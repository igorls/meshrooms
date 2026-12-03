import type { TaskStatus } from '@domain/collab';

export const TASK_MENTION_MAX_QUERY = 48;

export interface TaskMentionItem {
  readonly id: string;
  readonly title: string;
  readonly status: TaskStatus;
}

export type TaskStatusLabels = Readonly<Record<TaskStatus, string>>;

export interface TaskMentionOption {
  readonly id: string;
  readonly title: string;
  readonly status: TaskStatus;
  readonly statusLabel: string;
  readonly shortId: string;
  readonly insertToken: string;
}

export interface TaskTriggerMatch {
  readonly start: number;
  readonly query: string;
}

const DEFAULT_STATUS_LABELS: TaskStatusLabels = {
  todo: 'To do',
  doing: 'In progress',
  review: 'In review',
  done: 'Done',
};

/** `doing` and `review` surface first, then `todo`, then `done`. */
const STAGE_RANK: Readonly<Record<TaskStatus, number>> = {
  doing: 0,
  review: 1,
  todo: 2,
  done: 3,
};

/**
 * Whether `pos` sits inside an inline backtick code span or a fenced code block in `text`.
 * Used so `#` task autocomplete stays out of the way when writing code.
 */
export function isInsideCodeSpan(text: string, pos: number): boolean {
  let i = 0;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let inlineLen = 0;
  let atLineStart = true;

  while (i < pos) {
    const ch = text[i];

    if (atLineStart) {
      let j = i;
      let spaces = 0;
      while (j < pos && text[j] === ' ' && spaces < 3) {
        j++;
        spaces++;
      }
      if (j < pos && (text[j] === '`' || text[j] === '~')) {
        const marker = text[j] as '`' | '~';
        let run = 0;
        while (j + run < text.length && text[j + run] === marker) run++;
        if (run >= 3) {
          const lineEnd = text.indexOf('\n', j + run);
          const restEnd = lineEnd === -1 ? text.length : lineEnd;
          const rest = text.slice(j + run, restEnd);
          if (fenceChar === null) {
            if (inlineLen === 0 && (marker === '~' || !rest.includes('`'))) {
              fenceChar = marker;
              fenceLen = run;
              i = lineEnd === -1 ? pos : lineEnd + 1;
              atLineStart = true;
              continue;
            }
          } else if (marker === fenceChar && run >= fenceLen && /^[ \t]*$/.test(rest)) {
            fenceChar = null;
            fenceLen = 0;
            i = lineEnd === -1 ? pos : lineEnd + 1;
            atLineStart = true;
            continue;
          }
        }
      }
      atLineStart = false;
    }

    if (fenceChar !== null) {
      const lineEnd = text.indexOf('\n', i);
      if (lineEnd === -1 || lineEnd >= pos) return true;
      i = lineEnd + 1;
      atLineStart = true;
      continue;
    }

    if (ch === '\n') {
      if (text[i + 1] === '\n') {
        inlineLen = 0;
      }
      atLineStart = true;
      i++;
      continue;
    }

    if (ch === '`') {
      let run = 0;
      while (i + run < pos && text[i + run] === '`') run++;
      if (inlineLen === 0) {
        inlineLen = run;
      } else if (run === inlineLen) {
        inlineLen = 0;
      }
      i += run;
      continue;
    }

    i++;
  }

  return fenceChar !== null || inlineLen > 0;
}

/**
 * Locate an active `#<query>` task-mention trigger before `caret`.
 * Triggers only at the start of text or after whitespace, never inside code spans/blocks,
 * and never for Markdown headings (`# Heading` or `##`).
 */
export function findTaskTrigger(
  text: string,
  caret: number | null | undefined
): TaskTriggerMatch | null {
  const pos = caret ?? text.length;
  const before = text.slice(0, pos);
  const hash = before.lastIndexOf('#');
  if (hash < 0) return null;
  if (hash > 0 && !/\s/.test(before[hash - 1])) return null;
  const query = before.slice(hash + 1);
  if (query.length > TASK_MENTION_MAX_QUERY) return null;
  if (/[\r\n]/.test(query)) return null;
  if (/^\s/.test(query)) return null;
  if (isInsideCodeSpan(text, hash)) return null;
  return { start: hash, query };
}

/**
 * Build sorted task-mention options (`doing` & `review` first, then `todo`, then `done`).
 * Uses an 8-char ID prefix by default, falling back to the full ID when two tasks collide on 8 chars.
 */
export function buildTaskMentionOptions(
  tasks: readonly TaskMentionItem[],
  statusLabels: TaskStatusLabels = DEFAULT_STATUS_LABELS
): TaskMentionOption[] {
  const prefixCounts = new Map<string, number>();
  for (const task of tasks) {
    const prefix = task.id.slice(0, 8).toLowerCase();
    prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
  }

  return tasks
    .map((task, index) => ({ task, index }))
    .sort((a, b) => {
      const rankDiff = STAGE_RANK[a.task.status] - STAGE_RANK[b.task.status];
      return rankDiff !== 0 ? rankDiff : a.index - b.index;
    })
    .map(({ task }) => {
      const shortId = task.id.slice(0, 8);
      const collides = (prefixCounts.get(shortId.toLowerCase()) ?? 0) > 1;
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        statusLabel: statusLabels[task.status],
        shortId,
        insertToken: `task:${collides ? task.id : shortId}`,
      };
    });
}

export function filterTaskMentionOptions(
  options: readonly TaskMentionOption[],
  query: string
): readonly TaskMentionOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return options;
  return options.filter(
    opt => opt.title.toLowerCase().includes(q) || opt.id.toLowerCase().startsWith(q)
  );
}
