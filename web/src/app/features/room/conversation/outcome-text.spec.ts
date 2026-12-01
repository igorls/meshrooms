import { firstSentence } from './agent-line';
import { outcomeEvidence } from './outcome-card';

describe('firstSentence', () => {
  it('reads the first sentence as plain text, without markdown marks or code', () => {
    expect(firstSentence('**Fixed:** the build passes now. Details below.')).toBe('Fixed:');
    expect(firstSentence('Ran `bun test` and [the suite](https://x.test) passed. Next up')).toBe('Ran bun test and the suite passed.');
    expect(firstSentence('## Plan\n- step one')).toBe('Plan step one');
    expect(firstSentence('```\ncode\n```\nAfter the block.')).toBe('After the block.');
  });

  it('cuts a long sentence with an ellipsis', () => {
    const long = firstSentence('a'.repeat(300));
    expect(long.length).toBe(140);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('outcomeEvidence', () => {
  it('names pull requests, issues and commits, keeps other links by host, and drops repeats', () => {
    const found = outcomeEvidence(
      'Merged https://github.com/o/r/pull/232, fixes https://github.com/o/r/issues/150 ' +
        'in https://github.com/o/r/commit/7996f89abc. See https://docs.example.com/a and https://github.com/o/r/pull/232.'
    );
    expect(found.map(e => [e.kind, e.ref])).toEqual([
      ['pr', '232'],
      ['issue', '150'],
      ['commit', '7996f89'],
      ['link', 'docs.example.com'],
    ]);
  });

  it('keeps at most five', () => {
    const text = Array.from({ length: 8 }, (_, i) => `https://h${String(i)}.test/x`).join(' ');
    expect(outcomeEvidence(text)).toHaveLength(5);
  });
});
