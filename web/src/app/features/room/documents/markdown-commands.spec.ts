import { caretPosition, continueBlock, indentList, mdCommand, wordCount, type MdCommand, type TextEdit } from './markdown-commands';

const words = { column: 'Column' };

/** Applies an edit; `|` marks the caret, `[` and `]` a selection, in both input and expected text. */
function run(marked: string, command: MdCommand): string {
  const { text, start, end } = parse(marked);
  return show(text, mdCommand(text, start, end, command, words));
}

function parse(marked: string): { text: string; start: number; end: number } {
  if (marked.includes('|')) {
    const at = marked.indexOf('|');
    return { text: marked.replace('|', ''), start: at, end: at };
  }
  const start = marked.indexOf('[');
  const end = marked.indexOf(']') - 1;
  return { text: marked.replace('[', '').replace(']', ''), start, end };
}

function show(text: string, edit: TextEdit | undefined): string {
  if (!edit) return 'none';
  const next = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
  if (edit.selStart === edit.selEnd) return `${next.slice(0, edit.selStart)}|${next.slice(edit.selStart)}`;
  return `${next.slice(0, edit.selStart)}[${next.slice(edit.selStart, edit.selEnd)}]${next.slice(edit.selEnd)}`;
}

describe('markdown commands', () => {
  it('wraps and unwraps bold, italic and code, leaving spaces outside', () => {
    expect(run('a [word ] b', 'bold')).toBe('a **[word]**  b');
    expect(run('a **[word]** b', 'bold')).toBe('a [word] b');
    expect(run('a [**word**] b', 'bold')).toBe('a [word] b');
    expect(run('a |b', 'italic')).toBe('a _|_b');
    expect(run('[x]', 'code')).toBe('`[x]`');
  });

  it('makes a link, selecting the address to type over', () => {
    expect(run('see [docs]', 'link')).toBe('see [docs]([https://])');
    expect(run('[https://a.dev]', 'link')).toBe('[|](https://a.dev)');
    expect(run('|', 'link')).toBe('[|](https://)');
  });

  it('cycles a line through heading levels and back', () => {
    expect(run('Ti|tle', 'heading')).toBe('# Ti|tle');
    expect(run('# Ti|tle', 'heading')).toBe('## Ti|tle');
    expect(run('### Ti|tle', 'heading')).toBe('Ti|tle');
    expect(run('- it|em', 'heading')).toBe('# it|em');
  });

  it('turns lines into bullets, numbers or checklists, and back', () => {
    expect(run('[one\ntwo]', 'bullet')).toBe('[- one\n- two]');
    expect(run('[- one\n- two]', 'bullet')).toBe('[one\ntwo]');
    expect(run('[- one\n- two]', 'number')).toBe('[1. one\n2. two]');
    expect(run('[one\n\ntwo]', 'task')).toBe('[- [ ] one\n\n- [ ] two]');
    expect(run('- [x] do|ne', 'task')).toBe('do|ne');
  });

  it('quotes and unquotes lines', () => {
    expect(run('[a\nb]', 'quote')).toBe('[> a\n> b]');
    expect(run('[> a\n> b]', 'quote')).toBe('[a\nb]');
  });

  it('fences a code block, or opens an empty one', () => {
    expect(run('[let a = 1]', 'codeBlock')).toBe('```\n[let a = 1]\n```');
    expect(run('|', 'codeBlock')).toBe('```\n|\n```\n');
  });

  it('puts a table or a rule in a block of its own', () => {
    expect(run('Intro|', 'table')).toBe('Intro\n\n| [Column] | Column |\n| --- | --- |\n|  |  |\n');
    expect(run('Intro\n|\nMore', 'rule')).toBe('Intro\n\n---|\n\nMore');
  });

  it('continues lists and quotes on Enter, and ends them on an empty item', () => {
    const enter = (marked: string) => {
      const { text, start, end } = parse(marked);
      return show(text, continueBlock(text, start, end));
    };
    expect(enter('- one|')).toBe('- one\n- |');
    expect(enter('9. nine|')).toBe('9. nine\n10. |');
    expect(enter('- [x] done|')).toBe('- [x] done\n- [ ] |');
    expect(enter('> said|')).toBe('> said\n> |');
    expect(enter('- one\n- |')).toBe('- one\n|');
    expect(enter('plain|')).toBe('none');
  });

  it('indents list items on Tab, and leaves Tab alone elsewhere', () => {
    const tab = (marked: string, out = false) => {
      const { text, start, end } = parse(marked);
      return show(text, indentList(text, start, end, out));
    };
    expect(tab('- on|e')).toBe('  - on|e');
    expect(tab('  - on|e', true)).toBe('- on|e');
    expect(tab('- on|e', true)).toBe('none');
    expect(tab('plain|')).toBe('none');
  });

  it('counts words in any script and finds the caret', () => {
    expect(wordCount('Olá, mundo — it’s 2 docs')).toBe(5);
    expect(wordCount('  ')).toBe(0);
    expect(caretPosition('ab\ncd', 4)).toEqual({ line: 2, column: 2 });
  });
});
