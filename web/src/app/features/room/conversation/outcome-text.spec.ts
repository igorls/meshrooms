import { parseMarkdown } from '@domain/markdown';
import { agentSummary, firstSentence } from './agent-line';
import { outcomeEvidence, shownCommitShas } from './outcome-card';

describe('firstSentence', () => {
  it('reads the first sentence as plain text, without markdown marks or code', () => {
    expect(firstSentence('**Fixed:** the build passes now. Details below.')).toBe('Fixed: the build passes now.');
    expect(firstSentence('Ran `bun test` and [the suite](https://x.test) passed. Next up')).toBe('Ran bun test and the suite passed.');
    expect(firstSentence('## Plan\n- step one')).toBe('Plan step one');
    expect(firstSentence('```\ncode\n```\nAfter the block.')).toBe('After the block.');
  });

  it('keeps a short report intact, including the qualification and code identifiers', () => {
    expect(agentSummary('**48 prompts passed.** Two failed on build_id_v2.')).toBe('48 prompts passed. Two failed on build_id_v2.');
    expect(agentSummary('**Result:** 48 passed. ' + 'progress '.repeat(80))).toBe('Result: 48 passed.');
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

  it('deduplicates commit SHAs and keeps the richer repo@sha chip', () => {
    const text =
      'Landed https://git.example.test/org/demo-repo/commit/0dec213 and ' +
      'https://github.com/org/demo-repo/commit/0dec213abcdef1234567890 on http://127.0.0.1:8099';
    const found = outcomeEvidence(text);
    expect(found).toEqual([
      {
        href: 'https://github.com/org/demo-repo/commit/0dec213abcdef1234567890',
        kind: 'commit',
        ref: '0dec213',
        repoLabel: 'demo-repo@0dec213',
      },
      {
        href: 'http://127.0.0.1:8099',
        kind: 'link',
        ref: '127.0.0.1:8099',
      },
    ]);
  });

  it('drops commit evidence chips when the same SHA is already rendered as repo@sha in shown blocks', () => {
    const text = 'Shipped https://github.com/org/demo-repo/commit/0dec213abcdef1234567890 at http://127.0.0.1:8099';
    const blocks = parseMarkdown(text);
    const shown = shownCommitShas(blocks);
    expect(shown.has('0dec213')).toBe(true);
    const found = outcomeEvidence(text, shown);
    expect(found).toEqual([{ href: 'http://127.0.0.1:8099', kind: 'link', ref: '127.0.0.1:8099' }]);
  });
});
