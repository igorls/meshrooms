import { readableMessage, escapedMessage } from '@domain/message-display';
import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  effect,
  untracked,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { finishOf, messageMark, taskMark, type DigestItem } from '@domain/browser/attention';
import type { UnreadCount, Waiting } from '@domain/browser/unread';
import { formatTopicDisplay } from '@domain/browser/work-topics';
import { parseMarkdown } from '@domain/markdown';
import { DraftStore } from '../../state/prefs/draft-store';
import { messagePreview } from '../../ui/markdown/message-preview';
import { Markdown } from '../../ui/markdown/markdown';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { InboxLine } from '../../data-plane/protocol.model';
import { AgentMark } from '../../ui/agent-mark/agent-mark';
import { agentMarkFor } from '../../ui/agent-mark/agent-marks';
import { Copy } from '../../platform/i18n/copy';
import { Formatters } from '../../platform/i18n/formatters';
import { RoomTones } from '../../state/prefs/room-tones';
import { AttentionStore, type AttentionMessageItem } from '../../state/room/attention-store';
import { RoomStore } from '../../state/room/room-store';
import { TopicStore } from '../../state/room/topic-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Icon } from '../../ui/icon/icon';
import { RoomGlyph } from '../../ui/room-glyph/room-glyph';
import { Tooltip } from '../../ui/tooltip/tooltip';
import { plainExcerpt, type InboxItem, type InboxRoom, type InboxSection } from './inbox.model';

/** The badge stops counting here: past it the exact number tells nobody anything. */
const BADGE_MAX = 99;

interface Row {
  readonly topic: string | null;
  readonly item: InboxItem;
}

/** Rows under their topics, each topic as it is shown (`#design › tooltips`). */
function sectionsOf(rows: readonly Row[]): InboxSection[] {
  const byTopic = new Map<string | null, InboxItem[]>();
  for (const row of rows) {
    const list = byTopic.get(row.topic);
    if (list) list.push(row.item);
    else byTopic.set(row.topic, [row.item]);
  }
  // Rows with no topic lead; topics follow in the order their first row came.
  const untagged = byTopic.get(null);
  byTopic.delete(null);
  return [
    ...(untagged ? [{ topic: null, items: untagged }] : []),
    ...[...byTopic].map(([topic, items]) => ({
      topic: topic === null ? null : formatTopicDisplay(topic),
      items,
    })),
  ];
}

/**
 * What the bell opens: everything that waits for the person, room by room and topic by topic.
 *
 * The open room's rows come from its own stores and pressing one shows it in place. Every other room's rows come
 * from its digest, which whoever holds the room keeps current (the tab showing it, the tab keeping it in the
 * background, or the person device on this computer); pressing one opens that room at what the row named.
 *
 * It is loaded when the bell is first opened (or the page is idle), so the list costs the first load nothing.
 */
@Component({
  selector: 'mr-inbox-panel',
  host: { '[class.reader-host]': 'workspace()' },
  imports: [Markdown, AgentMark, NgTemplateOutlet, RouterLink, Icon, RoomGlyph, Tooltip],
  templateUrl: './inbox-panel.html',
  styleUrls: ['./inbox-panel.css', './inbox-workspace.css'],
})
export class InboxPanel {
  private readonly injector = inject(Injector);
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);
  private readonly rooms = inject(RoomsStore);
  private readonly tones = inject(RoomTones);
  private readonly attention = inject(AttentionStore, { optional: true });
  private readonly room = inject(RoomStore, { optional: true });
  private readonly topics = inject(TopicStore, { optional: true });

  /** The panel's own copy: loaded by the bell before it opens the panel. */
  protected readonly text = this.copy.select('inbox');
  protected readonly fullPageRooms =
    (globalThis as { MR_FULL_PAGE_ROOMS?: boolean }).MR_FULL_PAGE_ROOMS === true;

  /** The room on the page, when there is one: its rows come from its own stores. */
  readonly roomId = input<string | null>(null);
  readonly roomTitle = input<string>('');

  readonly openMessage = output<string>();
  readonly openThread = output<string>();
  /** A decision's key. */
  readonly openDecision = output<string>();
  /** A task's id. */
  readonly openTask = output<string>();
  /** The panel should close; `true` when the focus should go back to the bell. */
  readonly closed = output<boolean>();

  readonly workspace = input(false);
  private readonly plane = inject(DATA_PLANE, { optional: true });
  protected readonly filters = ['all', 'messages', 'votes', 'work'] as const;
  protected readonly filter = signal<(typeof this.filters)[number]>('all');
  protected readonly selected = signal<string | null>(null);
  protected readonly archive = signal(false);
  protected readonly reading = signal(false);
  private readonly reader = viewChild<ElementRef<HTMLElement>>('reader');
  private readonly workspaceRoot = viewChild<ElementRef<HTMLElement>>('workspaceRoot');
  protected readonly allRows = computed(() => {
    const clock = this.formatters.current().time;
    const groups = this.archive()
      ? this.rooms.recent().map((r) => ({
          id: r.id,
          title: r.title,
          tone: this.tones.tone(r.id),
          current: false,
          marks: [],
          count: 0,
          sections: sectionsOf(
            (this.rooms.completed()[r.id] ?? []).map((d) => ({
              item: this.digestItem(r.id, d, clock),
              topic: d.topicTag ?? null,
            })),
          ),
        }))
      : this.groups();
    return groups
      .flatMap((room) =>
        room.sections.flatMap((section) =>
          section.items.map((item) => {
            const member =
              room.id === this.roomId()
                ? this.room?.members().find((m) => m.id === item.authorId)
                : undefined;
            const author = member?.name || item.author || '';
            const mark = agentMarkFor(member?.harness);
            const kind = item.kind;
            const text = this.text();
            const category =
              kind === 'decision'
                ? text.decisionLabel
                : kind === 'task'
                  ? text.reviewLabel
                  : kind === 'mention'
                    ? text.mentionLabel
                    : kind === 'reply'
                      ? text.replyLabel
                      : text.title;
            const subject =
              item.subject ||
              (item.messageId && messagePreview(item.detail ?? '').title) ||
              item.title;
            return {
              key: room.id + '|' + item.key,
              room,
              item,
              topic: section.topic,
              author,
              mark,
              category,
              subject,
            };
          }),
        ),
      )
      .sort((a, b) => (b.item.at ?? 0) - (a.item.at ?? 0));
  });
  protected readonly rows = computed(() =>
    this.allRows().filter(({ item }) => {
      switch (this.filter()) {
        case 'messages':
          return !!item.messageId || item.kind === 'for-you';
        case 'votes':
          return item.kind === 'decision';
        case 'work':
          return item.kind === 'task';
        default:
          return true;
      }
    }),
  );
  protected readonly current = computed(
    () => this.rows().find((row) => row.key === this.selected()) ?? this.rows().at(0),
  );
  protected readonly index = computed(() =>
    this.rows().findIndex((r) => r.key === this.current()?.key),
  );
  protected readonly lines = signal<readonly InboxLine[]>([]);
  protected readonly loading = signal(false);
  protected readonly message = computed(() => readableMessage(this.lines().at(0)?.text ?? ''));
  protected readonly damagedSource = computed(() => {
    const text = this.lines().at(0)?.text;
    return text && text !== this.message() ? escapedMessage(text) : '';
  });
  protected readonly heading = computed(() => {
    const row = this.current();
    const message = this.message();
    return (message && messagePreview(message).title) || row?.subject;
  });
  protected readonly body = computed(() => {
    const item = this.current()?.item;
    const raw = (item?.messageId ? this.message() : item?.body) || '';
    const title = this.heading();
    // A complete formatted first line may already be displayed in the heading.
    const end = raw.indexOf('\n');
    if (item?.messageId && end > 0 && end <= 1000 && title) {
      const first = raw.slice(0, end);
      const preview = messagePreview(first);
      if (!preview.excerpt && preview.title === title && !/[\[<`]/.test(first)) {
        return parseMarkdown(raw.slice(end + 1).trimStart());
      }
    }
    const lead = raw.trimStart().replace(/^(?:@[^\s,]+\s*,?\s*)+[-–—,: ]*/u, '');
    return parseMarkdown(
      item?.messageId && title && lead.startsWith(title)
        ? lead.slice(title.length).trimStart()
        : raw,
    );
  });
  protected readonly discussion = computed(() => {
    const row = this.current();
    const names = row?.room.id === this.roomId() ? this.memberNames() : null;
    const clock = this.formatters.current().time;
    const byId = new Map((names ? this.room?.members() : [])?.map((m) => [m.id, m]));
    const identity = (id: string, line?: InboxLine) => {
      const member = byId.get(id);
      const harness = member?.harness ?? line?.harness;
      return {
        harness,
        mark: agentMarkFor(harness),
        agent: member ? member.role === 'agent' : line?.agent,
      };
    };
    return [
      ...this.lines()
        .slice(1)
        .map((line) => ({
          ...identity(line.authorId, line),
          author: names?.get(line.authorId) || line.name || this.text().formerMember,
          at: clock.format(line.at),
          blocks: parseMarkdown(line.text),
        })),
      ...(row?.item.ballot?.votes ?? [])
        .filter((v) => v.comment)
        .map((v) => ({
          ...identity(v.memberId),
          author: names?.get(v.memberId) || this.text().formerMember,
          at: clock.format(v.at),
          blocks: parseMarkdown(v.comment),
        })),
    ];
  });
  private readonly drafts = inject(DraftStore);
  private readonly draftKey = computed(() => {
    const row = this.current();
    if (!row?.room.current) return null;
    const member = this.room?.memberId();
    return member
      ? JSON.stringify([this.rooms.deviceId(), member, row.room.id, row.item.key])
      : null;
  });
  protected readonly volatileDraft = signal(false);
  protected actionLabel(kind: InboxItem['kind'], room: string): string {
    const t = this.text();
    if (this.archive()) return t.go;
    return kind === 'decision'
      ? this.copy.format(t.voteIn, { room })
      : kind === 'task'
        ? this.copy.format(t.reviewIn, { room })
        : t.go;
  }
  protected readonly draft = signal('');
  protected readonly pending = signal(false);
  protected readonly failed = signal(false);
  protected readonly picked = signal<string | null>(null);
  protected changeDraft(text: string): void {
    const key = this.draftKey();
    if (key) this.volatileDraft.set(!this.drafts.saveInbox(key, text));
    if (text && !this.selected()) this.selected.set(this.current()?.key ?? null);
    this.draft.set(text);
  }

  private readonly selectionKey = computed(() => this.current()?.key);
  private readonly loadPreview = effect((onCleanup) => {
    if (!this.workspace()) return;
    const key = this.selectionKey();
    this.reading.set(!!key && untracked(this.selected) === key);
    this.failed.set(false);
    this.picked.set(null);
    const draftKey = this.draftKey();
    this.volatileDraft.set(!!draftKey && this.drafts.inboxInMemory(draftKey));
    this.draft.set(draftKey ? this.drafts.readInbox(draftKey) : '');
    this.reader()?.nativeElement.scrollTo(0, 0);
    this.lines.set([]);
    this.loading.set(false);
    const row = untracked(this.current);
    if (!row?.item.messageId || !row.item.authorId || !this.plane?.inboxLines) return;
    const viewer =
      row.room.id === this.roomId()
        ? this.room?.memberId()
        : (this.rooms.digests()[row.room.id] as { memberId: string } | undefined)?.memberId;
    if (!viewer) return;
    const controller = new AbortController();
    onCleanup(() => {
      controller.abort();
    });
    this.loading.set(true);
    void this.plane
      .inboxLines(row.room.id, viewer, row.item.messageId, row.item.authorId, controller.signal)
      .then((lines) => {
        if (!controller.signal.aborted) this.lines.set(lines);
      })
      .catch(() => {
        /* A disconnected room can still be opened explicitly. */
      })
      .finally(() => {
        if (!controller.signal.aborted) this.loading.set(false);
      });
  });

  protected select(key: string): void {
    this.selected.set(key);
    this.reading.set(true);
    afterNextRender(
      () => {
        this.workspaceRoot()
          ?.nativeElement.querySelector('.queue [aria-pressed="true"]')
          ?.scrollIntoView({ block: 'nearest' });
        this.reader()?.nativeElement.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }

  protected step(by: number): void {
    const i = this.index() + by;
    const row = i >= 0 ? this.rows().at(i) : undefined;
    if (row) this.select(row.key);
  }

  protected key(event: KeyboardEvent): void {
    if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (this.reading() && (this.workspaceRoot()?.nativeElement.clientWidth ?? 730) < 700)
        this.back();
      else this.closed.emit(true);
    } else if (
      !(event.target instanceof HTMLTextAreaElement) &&
      ['j', 'k', 'ArrowUp', 'ArrowDown'].includes(event.key)
    ) {
      event.preventDefault();
      this.step(event.key === 'j' || event.key === 'ArrowDown' ? 1 : -1);
    }
  }

  protected back(): void {
    this.reading.set(false);
    afterNextRender(
      () =>
        this.workspaceRoot()
          ?.nativeElement.querySelector<HTMLElement>('.queue [aria-pressed="true"]')
          ?.focus(),
      { injector: this.injector },
    );
  }

  protected dismiss(room: InboxRoom, item: InboxItem): void {
    const next =
      this.rows().at(this.index() + 1) ??
      (this.index() ? this.rows().at(this.index() - 1) : undefined);
    if (room.current) this.attention?.markSeen(item.marks);
    else this.rooms.markSeen(room.id, item.marks);
    this.selected.set(next?.key ?? null);
  }

  protected async submit(): Promise<void> {
    const row = this.current(),
      text = this.draft().trim(),
      line = this.lines().at(0),
      option = this.picked();
    if (!row || !this.plane || !row.room.current || this.pending()) return;
    const draftKey = this.draftKey(),
      submitted = this.draft();
    const decision = row.item.ballot;
    if (decision && (decision.multiSelect || !decision.options.some((o) => o.id === option)))
      return;
    const call =
      decision && option
        ? { kind: 'vote' as const, decision, optionId: option, comment: text }
        : line && text
          ? {
              kind: 'send' as const,
              text,
              replyTo: line.id,
              threadId: line.threadId,
              topicTag: line.topicTag,
            }
          : null;
    if (!call) return;
    this.pending.set(true);
    this.failed.set(false);
    try {
      await this.plane.session(row.room.id, call);
      if (draftKey && this.drafts.readInbox(draftKey) === submitted)
        this.drafts.saveInbox(draftKey, '');
      if (this.current()?.key === row.key) {
        this.draft.set('');
        this.dismiss(row.room, row.item);
      }
    } catch {
      if (this.current()?.key === row.key) this.failed.set(true);
    } finally {
      this.pending.set(false);
    }
  }
  private readonly panel = viewChild<ElementRef<HTMLElement>>('panel');

  constructor() {
    // On the page: focus goes into the panel, so Escape and the arrow keys work at once.
    afterNextRender(
      () => {
        this.workspaceRoot()?.nativeElement.focus({ preventScroll: true });
        this.panel()?.nativeElement.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }

  private readonly memberNames = computed(
    () => new Map((this.room?.members() ?? []).map((m) => [m.id, m.name])),
  );

  private readonly currentRoom = computed<InboxRoom | null>(() => {
    const id = this.roomId();
    const store = this.attention;
    if (!id || !store) return null;
    const a = store.attention();
    const t = this.text();
    const names = this.memberNames();
    const nameOf = (memberId: string): string => names.get(memberId) || t.formerMember;
    const clock = this.formatters.current().time;

    const rows: Row[] = [];
    // The room's digest knows each message's opening and topic; this room's own store knows what still needs the person.
    const known = new Map<string, DigestItem>();
    for (const d of this.rooms.needs()[id] ?? []) if (d.kind === 'message') known.set(d.id, d);
    for (const m of a.messages) {
      const d = known.get(m.id);
      const excerpt = d?.kind === 'message' ? (d.excerpt ?? null) : null;
      const topic = this.topics
        ? this.topics.effectiveTopic('message', m.id, d?.topicTag)
        : d?.topicTag;
      rows.push({
        topic: topic ?? null,
        item: this.messageItem(m, nameOf(m.memberId), clock, excerpt),
      });
    }
    for (const d of a.decisions) {
      const topic = this.topics
        ? this.topics.effectiveTopic('decision', d.key, d.topicTag)
        : d.topicTag;
      rows.push({
        topic: topic ?? null,
        item: {
          key: `decision:${d.key}`,
          kind: 'decision',
          subject: d.question,
          at: d.createdAt,
          authorId: d.createdBy,
          body: d.context,
          ballot: d,
          choices: d.options.map((o) => ({ label: o.label, n: d.tally.tally[o.id] ?? 0 })),
          icon: 'vote',
          title: this.copy.format(t.vote, { question: d.question }),
          detail: t.voteDetail,
          time: clock.format(d.createdAt),
          run: () => {
            this.openDecision.emit(d.key);
          },
          marks: this.workspace() ? ['decision:' + d.key] : [],
          target: null,
        },
      });
    }
    for (const task of a.tasks) {
      const finish = finishOf(task);
      const topic = this.topics
        ? this.topics.effectiveTopic('task', task.id, task.topicTag)
        : task.topicTag;
      rows.push({
        topic: topic ?? null,
        item: {
          key: `task:${task.id}`,
          kind: 'task',
          subject: task.title,
          body: task.notes,
          at: Date.parse(finish.at),
          authorId: finish.by,
          icon: 'check',
          title: this.copy.format(t.review, { title: task.title }),
          detail: this.copy.format(t.reviewDetail, { name: nameOf(finish.by) }),
          time: clock.format(Date.parse(finish.at)),
          run: () => {
            store.markSeen([taskMark(task)]);
            this.openTask.emit(task.id);
          },
          marks: [taskMark(task)],
          target: null,
        },
      });
    }
    if (rows.length === 0) return null;

    const title = this.roomTitle() || t.thisRoom;
    return {
      id,
      title,
      tone: this.tones.tone(id),
      current: true,
      count: rows.length,
      marks: [],
      sections: sectionsOf(rows),
    };
  });

  /**
   * Rooms other than the open one. Whoever holds each room worked out what needs the person there (its digest), so
   * its rows are listed one by one too; a room with no digest yet says only how many messages are for them.
   */
  private readonly otherRooms = computed<readonly InboxRoom[]>(() => {
    const openId = this.roomId();
    const counts = this.rooms.counts();
    const needs = this.rooms.needs();
    const clock = this.formatters.current().time;
    const out: InboxRoom[] = [];
    for (const room of this.rooms.recent()) {
      if (room.id === openId) continue;
      const count = counts[room.id] as UnreadCount | undefined;
      const digest = needs[room.id] as readonly DigestItem[] | undefined;
      const rows: Row[] = this.joinItems(room.id, count).map((item) => ({ topic: null, item }));
      let total = rows.length;
      if (digest) {
        for (const d of digest) {
          rows.push({ topic: d.topicTag ?? null, item: this.digestItem(room.id, d, clock) });
        }
        total = rows.length;
      } else if (count && count.mentions > 0) {
        rows.push({ topic: null, item: this.forYouItem(room.id, count.mentions) });
        total += count.mentions;
      }
      if (rows.length === 0) continue;
      out.push({
        id: room.id,
        title: room.title,
        tone: this.tones.tone(room.id),
        current: false,
        count: total,
        marks: rows.flatMap((row) => row.item.marks),
        sections: sectionsOf(rows),
      });
    }
    return out;
  });

  protected readonly groups = computed<readonly InboxRoom[]>(() => {
    const current = this.currentRoom();
    return current ? [current, ...this.otherRooms()] : this.otherRooms();
  });

  protected readonly total = computed(() =>
    this.groups().reduce((sum, room) => sum + room.count, 0),
  );

  protected readonly badge = computed(() => {
    const total = this.total();
    const shown = Math.min(total, BADGE_MAX);
    const formatted = this.formatters.current().number.format(shown);
    return total > BADGE_MAX ? `${formatted}+` : formatted;
  });

  protected readonly title = computed(() => this.text().title);

  protected readonly label = computed(() => {
    const t = this.text();
    const total = this.total();
    return total > 0 ? this.copy.plural(t.openCount, total) : t.title;
  });

  /** A row was pressed. One for another room is a link: the room it opens is told what to show first. */
  protected activate(item: InboxItem, roomId: string): void {
    // Whatever the row shows takes the focus next: it does not go back to the bell.
    this.closed.emit(false);
    if (item.run) {
      item.run();
      return;
    }
    if (item.kind !== 'decision') this.rooms.markSeen(roomId, item.marks);
    if (item.target) this.rooms.requestOpen(item.target);
  }

  protected clear(room: InboxRoom): void {
    if (room.current) this.attention?.clearAll();
    else this.rooms.markSeen(room.id, room.marks);
  }

  /** Arrow keys walk the rows, Home and End jump to the first and last. */
  protected onKeydown(event: KeyboardEvent): void {
    const key = event.key;
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
    const panel = this.panel()?.nativeElement;
    if (!panel) return;
    const rows = Array.from(panel.querySelectorAll<HTMLElement>('[data-inbox-item]'));
    if (rows.length === 0) return;
    event.preventDefault();
    const at = rows.indexOf(panel.ownerDocument.activeElement as HTMLElement);
    let next: number;
    if (key === 'Home') next = 0;
    else if (key === 'End') next = rows.length - 1;
    else if (key === 'ArrowDown') next = at < 0 ? 0 : Math.min(at + 1, rows.length - 1);
    else next = at < 0 ? rows.length - 1 : Math.max(at - 1, 0);
    rows[next].focus();
  }

  private messageItem(
    m: AttentionMessageItem,
    name: string,
    clock: Intl.DateTimeFormat,
    excerpt: string | null,
  ): InboxItem {
    const t = this.text();
    const store = this.attention;
    const template =
      m.how === 'needs-human' ? t.needsInput : m.how === 'mention' ? t.mention : t.reply;
    return {
      key: `message:${m.id}`,
      messageId: m.id,
      author: name,
      authorId: m.memberId,
      at: m.at,
      kind: m.how === 'needs-human' ? 'needs-input' : m.how,
      icon: m.how === 'needs-human' ? 'alert' : m.how === 'mention' ? 'at' : 'reply',
      title: this.copy.format(template, { name }),
      detail: plainExcerpt(excerpt),
      time: m.at === undefined ? null : clock.format(m.at),
      run: () => {
        store?.markSeen([messageMark(m.id)]);
        if (m.threadId) this.openThread.emit(m.threadId);
        else this.openMessage.emit(m.id);
      },
      marks: [messageMark(m.id)],
      target: null,
    };
  }

  /** A row for something in another room, from that room's digest. */
  private digestItem(roomId: string, d: DigestItem, clock: Intl.DateTimeFormat): InboxItem {
    const t = this.text();
    const time = clock.format(d.at);
    if (d.kind === 'decision') {
      return {
        key: `decision:${d.key}`,
        kind: 'decision',
        author: d.name,
        subject: d.question,
        body: d.context,
        choices: d.choices,
        at: d.at,
        icon: 'vote',
        title: this.copy.format(t.vote, { question: d.question }),
        detail: t.voteDetail,
        time,
        run: null,
        marks: this.workspace() ? ['decision:' + d.key] : [],
        target: { roomId, kind: 'decision', key: d.key },
      };
    }
    const name = d.name || t.formerMember;
    if (d.kind === 'task') {
      return {
        key: `task:${d.id}`,
        kind: 'task',
        author: name,
        authorId: d.memberId,
        subject: d.title,
        body: d.notes,
        at: d.at,
        icon: 'check',
        title: this.copy.format(t.review, { title: d.title }),
        detail: this.copy.format(t.reviewDetail, { name }),
        time,
        run: null,
        marks: [d.mark],
        target: { roomId, kind: 'task', id: d.id },
      };
    }
    const template =
      d.how === 'needs-human' ? t.needsInput : d.how === 'mention' ? t.mention : t.reply;
    return {
      key: `message:${d.id}`,
      messageId: d.id,
      author: name,
      authorId: d.memberId,
      at: d.at,
      kind: d.how === 'needs-human' ? 'needs-input' : d.how,
      icon: d.how === 'needs-human' ? 'alert' : d.how === 'mention' ? 'at' : 'reply',
      title: this.copy.format(template, { name }),
      detail: plainExcerpt(d.excerpt),
      time,
      run: null,
      marks: [messageMark(d.id)],
      target: d.threadId
        ? { roomId, kind: 'thread', id: d.threadId }
        : { roomId, kind: 'message', id: d.id },
    };
  }

  /** People at the door of a room the person hosts. */
  private joinItems(roomId: string, count: UnreadCount | undefined): InboxItem[] {
    const t = this.text();
    return (count?.waiting ?? []).map((request) => ({
      key: `join:${roomId}:${request.id}`,
      kind: 'join' as const,
      icon: 'clock' as const,
      title: this.joinTitle(request),
      detail: t.joinDetail,
      time: null,
      run: null,
      marks: [],
      target: null,
    }));
  }

  /** A room with no digest yet: how many messages are for the person, and nothing more. */
  private forYouItem(roomId: string, mentions: number): InboxItem {
    const t = this.text();
    return {
      key: `for-you:${roomId}`,
      kind: 'for-you',
      icon: 'at',
      title: this.copy.plural(t.forYouCount, mentions),
      detail: t.forYouDetail,
      time: null,
      run: null,
      marks: [],
      target: null,
    };
  }

  /** The requester's name is their own text: it is only ever shown as text. */
  private joinTitle(request: Waiting): string {
    const t = this.text();
    const name = request.name.trim();
    if (request.kind === 'agent')
      return name ? this.copy.format(t.joinAgent, { name }) : t.joinAgentAnon;
    if (request.kind === 'companion')
      return name ? this.copy.format(t.joinDevice, { name }) : t.joinDeviceAnon;
    return name ? this.copy.format(t.joinPerson, { name }) : t.joinPersonAnon;
  }
}
