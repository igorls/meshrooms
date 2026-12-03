import {
  TASK_MENTION_MAX_QUERY,
  buildTaskMentionOptions,
  filterTaskMentionOptions,
  findTaskTrigger,
  isInsideCodeSpan,
  type TaskMentionItem,
} from './task-mention.model';

describe('task-mention model', () => {
  describe('isInsideCodeSpan', () => {
    it('detects inline backtick spans and resets after closing backticks or blank lines', () => {
      expect(isInsideCodeSpan('plain #fix', 6)).toBe(false);
      expect(isInsideCodeSpan('`#fix', 1)).toBe(true);
      expect(isInsideCodeSpan('`code #fix', 6)).toBe(true);
      expect(isInsideCodeSpan('`code` #fix', 7)).toBe(false);
      expect(isInsideCodeSpan('``a ` b`` #fix', 10)).toBe(false);
      expect(isInsideCodeSpan('``a ` #fix', 6)).toBe(true);
      expect(isInsideCodeSpan('stray ` in para 1\n\n#fix', 19)).toBe(false);
    });

    it('detects fenced code blocks with backticks and tildes', () => {
      const openFence = '```ts\n#fix';
      expect(isInsideCodeSpan(openFence, openFence.indexOf('#'))).toBe(true);

      const closedFence = '```ts\nconst x = 1;\n```\n#fix';
      expect(isInsideCodeSpan(closedFence, closedFence.indexOf('#'))).toBe(false);

      const tildeFence = '~~~\n#fix';
      expect(isInsideCodeSpan(tildeFence, tildeFence.indexOf('#'))).toBe(true);

      const closedTilde = '~~~\nhello\n~~~\n#fix';
      expect(isInsideCodeSpan(closedTilde, closedTilde.indexOf('#'))).toBe(false);
    });
  });

  describe('findTaskTrigger', () => {
    it('triggers at start of text or after whitespace', () => {
      expect(findTaskTrigger('#', 1)).toEqual({ start: 0, query: '' });
      expect(findTaskTrigger('#auth', 5)).toEqual({ start: 0, query: 'auth' });
      expect(findTaskTrigger('Check #auth', 11)).toEqual({ start: 6, query: 'auth' });
      expect(findTaskTrigger('Line 1\n#4e73', 12)).toEqual({ start: 7, query: '4e73' });
      expect(findTaskTrigger('`code` #auth', 12)).toEqual({ start: 7, query: 'auth' });
    });

    it('ignores mid-word #, markdown headings, newlines, overly long queries, and code spans', () => {
      expect(findTaskTrigger('foo#bar', 7)).toBeNull();
      expect(findTaskTrigger('## Heading', 2)).toBeNull();
      expect(findTaskTrigger('# Heading', 9)).toBeNull();
      expect(findTaskTrigger('# ', 2)).toBeNull();
      expect(findTaskTrigger('Check #foo\nbar', 14)).toBeNull();
      expect(findTaskTrigger('`#foo', 5)).toBeNull();
      expect(findTaskTrigger('`in code #foo', 13)).toBeNull();
      expect(findTaskTrigger('```\n#foo', 8)).toBeNull();

      const tooLong = '#' + 'a'.repeat(TASK_MENTION_MAX_QUERY + 1);
      expect(findTaskTrigger(tooLong, tooLong.length)).toBeNull();
    });
  });

  describe('buildTaskMentionOptions & filterTaskMentionOptions', () => {
    const tasks: readonly TaskMentionItem[] = [
      { id: 'aaaa1111-0000-4000-8000-000000000001', title: 'Old done task', status: 'done' },
      { id: 'bbbb2222-0000-4000-8000-000000000002', title: 'Backlog item', status: 'todo' },
      { id: 'cccc3333-0000-4000-8000-000000000003', title: 'PR awaiting review', status: 'review' },
      { id: '4e73cb6e-0000-4000-8000-000000000004', title: 'Active feature work', status: 'doing' },
    ];

    it('orders doing and review first, then todo, then done, and builds 8-char short IDs', () => {
      const options = buildTaskMentionOptions(tasks);
      expect(options.map(o => o.status)).toEqual(['doing', 'review', 'todo', 'done']);
      expect(options[0]).toMatchObject({
        id: '4e73cb6e-0000-4000-8000-000000000004',
        shortId: '4e73cb6e',
        insertToken: 'task:4e73cb6e',
        statusLabel: 'In progress',
      });
    });

    it('uses the full UUID when two tasks collide on the same 8-char prefix', () => {
      const colliding: readonly TaskMentionItem[] = [
        { id: '4e73cb6e-1111-4000-8000-000000000001', title: 'First task', status: 'doing' },
        { id: '4e73cb6e-2222-4000-8000-000000000002', title: 'Second task', status: 'todo' },
        { id: '9999aaaa-3333-4000-8000-000000000003', title: 'Unique task', status: 'todo' },
      ];
      const options = buildTaskMentionOptions(colliding);
      expect(options[0].insertToken).toBe('task:4e73cb6e-1111-4000-8000-000000000001');
      expect(options[1].insertToken).toBe('task:4e73cb6e-2222-4000-8000-000000000002');
      expect(options[2].insertToken).toBe('task:9999aaaa');
    });

    it('filters by title substring or ID prefix (case-insensitive) and returns empty for unmatched #123', () => {
      const options = buildTaskMentionOptions(tasks);
      expect(filterTaskMentionOptions(options, 'ACTIVE').map(o => o.shortId)).toEqual(['4e73cb6e']);
      expect(filterTaskMentionOptions(options, '4E73').map(o => o.shortId)).toEqual(['4e73cb6e']);
      expect(filterTaskMentionOptions(options, '123')).toEqual([]);
    });
  });
});
