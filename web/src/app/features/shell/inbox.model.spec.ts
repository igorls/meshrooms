import { plainExcerpt } from './inbox.model';

describe('plainExcerpt', () => {
  it('takes the markdown marks out of a message excerpt', () => {
    expect(plainExcerpt('**Zero open PRs** — `main` is now at `b3af6839`')).toBe('Zero open PRs — main is now at b3af6839');
    expect(plainExcerpt('## Status\n> see [the checklist](https://example.test/list) first')).toBe(
      'Status see the checklist first'
    );
  });

  it('drops a mark the cut left open', () => {
    expect(plainExcerpt('Merged PR `#327` into `main`. - **Verified on…')).toBe('Merged PR #327 into main. - Verified on…');
  });

  it('answers null for nothing to show', () => {
    expect(plainExcerpt(null)).toBeNull();
    expect(plainExcerpt(undefined)).toBeNull();
    expect(plainExcerpt('``')).toBeNull();
  });
});
