import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { parseMarkdown, repoRef, safeHref, type Block } from '@domain/markdown';
import type { Participant } from '@domain/room';
import { Markdown } from './markdown';
import { MarkdownHarness } from './markdown.harness';
import { tooltipOf } from '../tooltip/tooltip.harness';

const PEOPLE: readonly Pick<Participant, 'id' | 'name' | 'role'>[] = [
  { id: 'igor', name: 'Igor', role: 'human' },
  { id: 'grok', name: 'Grok', role: 'agent' },
  { id: 'codex-cli', name: 'Codex CLI', role: 'agent' },
];

@Component({
  imports: [Markdown],
  template: `
    <div
      mrMarkdown
      [blocks]="blocks()"
      [participants]="participants()"
      [viewerId]="viewerId()"
      [highlightQuery]="highlightQuery()"
    ></div>
  `,
})
class MarkdownHost {
  readonly blocks = signal<readonly Block[]>([]);
  readonly participants = signal<readonly Pick<Participant, 'id' | 'name' | 'role'>[]>(PEOPLE);
  readonly viewerId = signal<string | undefined>(undefined);
  readonly highlightQuery = signal<string>('');
}

describe('div[mrMarkdown] (M2 all 15 render cases)', () => {
  async function setup() {
    const fixture = TestBed.createComponent(MarkdownHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(MarkdownHarness);
    const hostEl = fixture.nativeElement.querySelector('div[mrMarkdown]') as HTMLElement;

    const render = async (
      text: string,
      opts: { viewerId?: string; repositories?: string[]; highlightQuery?: string } = {}
    ) => {
      const issueRepository =
        opts.repositories && opts.repositories.length === 1 ? opts.repositories[0] : undefined;
      fixture.componentInstance.viewerId.set(opts.viewerId);
      fixture.componentInstance.highlightQuery.set(opts.highlightQuery ?? '');
      fixture.componentInstance.blocks.set(parseMarkdown(text, { issueRepository }));
      await fixture.whenStable();
      return hostEl;
    };

    return { fixture, harness, hostEl, render };
  }

  it('renders local math, preserves literal code, and falls back safely on invalid input', async () => {
    const { render } = await setup();
    const el = await render(
      'Fluxo $\\mathbf{u}=-\\frac{1}{\\mu}\\mathbf{K}\\nabla P$ and \x60$x$\x60\n\n$$x^2$$',
    );
    await expect.poll(() => el.querySelectorAll('math').length).toBe(2);
    expect(el.querySelector('mfrac')).not.toBeNull();
    expect(el.querySelector('.is-display math')).not.toBeNull();
    expect(el.querySelector('code')?.textContent).toBe('$x$');
    await render('$\\invalidcommand{a}$ and $\\href{https://example.org}{unsafe}$');
    await expect.poll(() => el.querySelectorAll('math').length).toBe(1);
    expect(el.textContent).toContain('$\\invalidcommand{a}$');
    expect(el.querySelector('a, [href], img')).toBeNull();
  });

  it('1. renders inline emphasis, code, line breaks, and p.md-heading', async () => {
    const { render, harness } = await setup();

    const el = await render('**bold** and *italic* and `code`\nnext line');
    expect(el.querySelector('p strong')?.textContent).toBe('bold');
    expect(el.querySelector('p em')?.textContent).toBe('italic');
    expect(el.querySelector('p code')?.textContent).toBe('code');
    expect(el.querySelector('p br')).toBeTruthy();
    expect(el.textContent).toContain('next line');

    await render('***both*** __strong__ _em_');
    expect(el.querySelector('em strong')?.textContent).toBe('both');
    expect(el.querySelectorAll('strong').length).toBe(2);

    await render('snake_case_name, 2 * 3 * 4, \\*literal\\*');
    expect(el.textContent).toBe('snake_case_name, 2 * 3 * 4, *literal*');
    expect(el.querySelector('em')).toBeNull();

    await render('**unclosed and `unclosed');
    expect(el.textContent).toBe('**unclosed and `unclosed');

    await render('``a ` b``');
    expect(el.querySelector('code')?.textContent).toBe('a ` b');

    await render('# Heading ##\n\nbody');
    const headings = await harness.getHeadings();
    expect(headings.length).toBe(1);
    expect(await headings[0].text()).toBe('Heading');
    expect(el.querySelector('p.md-heading strong')?.textContent).toBe('Heading');
    expect(el.querySelectorAll('p')[1]?.textContent).toBe('body');
  });

  it('2. keeps raw HTML and image syntax as literal text (never script, img, or [style])', async () => {
    const { render } = await setup();

    const el = await render('<script>alert(1)</script><img src=x onerror=alert(1)>');
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('[style]')).toBeNull();
    expect(el.textContent).toBe('<script>alert(1)</script><img src=x onerror=alert(1)>');

    await render('![pixel](https://tracker.example/p.png)');
    expect(el.querySelector('img')).toBeNull();
    const link = el.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://tracker.example/p.png');
    expect(link?.textContent).toBe('pixel');
    expect(el.textContent).toBe('!pixel');
  });

  it('3. allows only http, https, and mailto links with target="_blank" and rel="noopener noreferrer"', async () => {
    const { render } = await setup();

    const el = await render('[docs](https://example.com/a_(b)) and [me](mailto:me@example.com)');
    const links = Array.from(el.querySelectorAll('a'));
    expect(links.length).toBe(2);
    expect(links[0].getAttribute('href')).toBe('https://example.com/a_(b)');
    expect(links[0].getAttribute('target')).toBe('_blank');
    expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');
    expect(links[1].getAttribute('href')).toBe('mailto:me@example.com');

    for (const url of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:x',
      'file:///etc/passwd',
      '/relative',
      '//evil.example',
    ]) {
      expect(safeHref(url)).toBeUndefined();
      await render(`[x](${url})`);
      expect(el.querySelector('a')).toBeNull();
      expect(el.querySelector('a[href^="javascript"]')).toBeNull();
    }

    await render('[click](javascript:alert(1))');
    expect(el.textContent).toBe('[click](javascript:alert(1))');
    await render('[x](javascript:alert(1) "t")');
    expect(el.querySelector('a')).toBeNull();
  });

  it('4. prevents nested brackets from smuggling a link out of a label', async () => {
    const { render } = await setup();

    const el = await render('[[x](javascript:alert(1))](https://ok.example)');
    const links = el.querySelectorAll('a');
    expect(links.length).toBe(1);
    expect(links[0].getAttribute('href')).toBe('https://ok.example/');
    expect(links[0].textContent).toBe('[x](javascript:alert(1))');

    await render('[a [b] c](https://ok.example)');
    expect(el.querySelector('a')?.textContent).toBe('a [b] c');

    await render('[[[[unbalanced');
    expect(el.querySelector('a')).toBeNull();
    expect(el.textContent).toBe('[[[[unbalanced');

    await render('[x](https://ok.example "title")');
    expect(el.querySelector('a')?.getAttribute('href')).toBe('https://ok.example/');
  });

  it('5. links bare URLs without trailing punctuation', async () => {
    const { render } = await setup();

    const el = await render(
      'see https://example.com/path). or (https://en.wikipedia.org/wiki/Foo_(bar))'
    );
    const links = Array.from(el.querySelectorAll('a'));
    expect(links.map(a => a.getAttribute('href'))).toEqual([
      'https://example.com/path',
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    ]);

    await render('**https://x.example**');
    expect(el.querySelector('strong a')?.getAttribute('href')).toBe('https://x.example/');

    await render('`https://x.example` and xhttps://x.example');
    expect(el.querySelector('a')).toBeNull();
    expect(el.querySelector('code')?.textContent).toBe('https://x.example');
  });

  it('6. turns GitHub and GitLab links into short labeled a.md-ref chips keeping their target', async () => {
    expect(repoRef('https://github.com/igorls/meshrooms/pull/42')).toEqual({
      kind: 'pull',
      label: 'igorls/meshrooms#42',
    });

    const { render, harness } = await setup();
    const pull = 'https://github.com/igorls/meshrooms/pull/42';
    const el = await render(`see ${pull}.`);
    const refs = await harness.getRepoRefs();
    expect(refs.length).toBe(1);
    const refLink = el.querySelector('a.md-ref.md-ref-pull') as HTMLAnchorElement;
    expect(refLink).toBeTruthy();
    expect(refLink.getAttribute('href')).toBe(pull);
    expect(tooltipOf(refLink)).toBe(pull);
    expect(refLink.getAttribute('target')).toBe('_blank');
    expect(refLink.getAttribute('rel')).toBe('noopener noreferrer');
    expect(refLink.querySelector('svg.md-ref-icon')).toBeTruthy();
    expect(refLink.textContent).toContain('igorls/meshrooms#42');

    await render('https://github.com/igorls/meshrooms/issues/7');
    expect(el.querySelector('a.md-ref.md-ref-issue')?.textContent).toContain('igorls/meshrooms#7');

    await render('[https://github.com/a/b/commit/0123456789abcdef](https://github.com/a/b/commit/0123456789abcdef)');
    expect(el.querySelector('a.md-ref.md-ref-commit')?.textContent).toContain('b@0123456');

    await render('[the **fix**](https://github.com/a/b/pull/9)');
    const labeledRef = el.querySelector('a.md-ref.md-ref-pull')!;
    expect(labeledRef.querySelector('strong')?.textContent).toBe('fix');

    await render('https://github.com/igorls/meshrooms');
    expect(el.querySelector('a.md-ref')).toBeNull();
    expect(el.querySelector('a')?.getAttribute('href')).toBe('https://github.com/igorls/meshrooms');

    await render('`https://github.com/a/b/pull/1`');
    expect(el.querySelector('a')).toBeNull();
  });

  it('7. highlights mentions inside inline markdown (.mention and .mention.you) but never in code', async () => {
    const { render, harness } = await setup();

    const el = await render('Hi **@Grok** and [@Igor](https://x.example)', { viewerId: 'igor' });
    const mentions = await harness.getMentions();
    expect(mentions.length).toBe(2);
    expect(el.querySelector('strong .mention')?.textContent).toBe('@Grok');
    expect(el.querySelector('strong .mention.you')).toBeNull();
    expect(el.querySelector('a .mention.you')?.textContent).toBe('@Igor');

    await render('*ask @Codex CLI*');
    expect(el.querySelector('em .mention')?.textContent).toBe('@Codex CLI');

    await render('`@Grok` stays code');
    expect(el.querySelector('.mention')).toBeNull();

    await render('```\n@Grok run it\n```');
    expect(el.querySelector('figure.md-code pre code')?.textContent).toBe('@Grok run it');
    expect(el.querySelector('.mention')).toBeNull();

    await render('- @Grok first\n> @Igor quoted', { viewerId: 'igor' });
    expect(el.querySelector('ul li .mention')?.textContent).toBe('@Grok');
    expect(el.querySelector('blockquote p .mention.you')?.textContent).toBe('@Igor');
  });

  it('8. renders nested lists and interrupts paragraphs cleanly', async () => {
    const { render } = await setup();

    const el = await render('Plan:\n1. **Build** it\n2. Test\n   - unit\n   - e2e\n3. Ship');
    expect(el.querySelector('p')?.textContent).toBe('Plan:');
    const ol = el.querySelector('ol');
    expect(ol).toBeTruthy();
    expect(ol?.querySelectorAll(':scope > li').length).toBe(3);
    expect(ol?.querySelector('li ul')?.querySelectorAll('li').length).toBe(2);

    await render('3. three\n4. four');
    expect(el.querySelector('ol')?.getAttribute('start')).toBe('3');

    await render('*not a list*\n---');
    expect(el.querySelector('em')?.textContent).toBe('not a list');
    expect(el.querySelector('hr')).toBeTruthy();
  });

  it('9. renders fenced code verbatim with optional figcaption language label', async () => {
    const { render, harness } = await setup();

    const el = await render('```ts\nconst a = `x` < 1 && **b**;\n\n  indented\n```\nafter');
    const codeBlocks = await harness.getCodeBlocks();
    expect(codeBlocks.length).toBe(1);
    expect(el.querySelector('figure.md-code figcaption')?.textContent).toBe('ts');
    expect(el.querySelector('figure.md-code pre code')?.textContent).toBe(
      'const a = `x` < 1 && **b**;\n\n  indented'
    );
    expect(el.querySelector('p')?.textContent).toBe('after');

    await render('Hello team! **M2 virtualized transcript** is live.\n```ts\nexport const CAP = 600;\n```');
    expect(el.querySelector('figure.md-code figcaption')?.textContent).toBe('ts');
    expect(el.querySelector('figure.md-code pre code')?.textContent).toBe('export const CAP = 600;');

    await render('Inline `export const CAP = 600;` check');
    expect(el.querySelector('p code')?.textContent).toBe('export const CAP = 600;');
  });

  it('10. renders GFM tables inside div.md-table[role=region][tabindex=0]', async () => {
    const { render, harness } = await setup();

    const el = await render(
      '| Test | GPU A |\n|---|---|\n| **load** | `12 ms` |\n| [docs](https://x.example) | @Grok |'
    );
    const tables = await harness.getTables();
    expect(tables.length).toBe(1);
    expect(el.querySelector('div.md-table[role="region"][tabindex="0"]')).toBeTruthy();
    expect(el.querySelectorAll('thead th[scope="col"]').length).toBe(2);
    expect(el.querySelector('tbody td strong')?.textContent).toBe('load');
    expect(el.querySelector('tbody td code')?.textContent).toBe('12 ms');
    expect(el.querySelector('tbody td a')?.getAttribute('href')).toBe('https://x.example/');
    expect(el.querySelector('tbody td .mention')?.textContent).toBe('@Grok');

    await render('| x |\n| - |\n| [click](javascript:alert(1)) |');
    expect(el.querySelector('a')).toBeNull();
  });

  it('11. applies GFM table alignment via md-align-* classes and never style=', async () => {
    const { render } = await setup();

    const el = await render('| l | c | r |\n|:-|:-:|-:|\n| 1 | 2 | 3 |');
    const ths = Array.from(el.querySelectorAll('thead th'));
    expect(ths[0].classList.contains('md-align-left')).toBe(true);
    expect(ths[1].classList.contains('md-align-center')).toBe(true);
    expect(ths[2].classList.contains('md-align-right')).toBe(true);
    expect(el.querySelectorAll('tbody td')[2]?.classList.contains('md-align-right')).toBe(true);
    expect(el.querySelector('[style]')).toBeNull();
  });

  it('12. keeps malformed tables as paragraphs and pads short rows', async () => {
    const { render } = await setup();

    const el = await render('| a | b |\n| 1 | 2 |');
    expect(el.querySelector('table')).toBeNull();
    expect(el.querySelector('p')?.textContent).toContain('| a | b |');

    await render('| a | b |\n|---|---|\n| 1 |');
    const tds = el.querySelectorAll('tbody td');
    expect(tds.length).toBe(2);
    expect(tds[0].textContent).toBe('1');
    expect(tds[1].textContent).toBe('');

    const started = performance.now();
    for (const input of [
      '|'.repeat(4000),
      '|-'.repeat(2000),
      ('| a '.repeat(40) + '|\n' + '|---'.repeat(40) + '|\n').repeat(20),
      '| a |\n|-|\n' + '|\\'.repeat(1300),
      '\\|'.repeat(2000),
    ]) {
      await render(input);
      expect(el.textContent!.length).toBeGreaterThan(0);
    }
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('13. enforces table caps (32 cols, 100 rows, 1,000 cells) within 500ms', async () => {
    const { render } = await setup();

    const wide = `${Array(32).fill('a').join('|')}\n${Array(32).fill('-').join('|')}\n${'|\n'.repeat(1_900)}`;
    let started = performance.now();
    const el = await render(wide);
    expect(performance.now() - started).toBeLessThan(500);
    expect(el.querySelectorAll('th, td').length).toBe(32);

    const full = `${Array(32).fill('a').join('|')}\n${Array(32).fill('-').join('|')}\n${`${Array(32).fill('x').join('|')}\n`.repeat(60)}`;
    started = performance.now();
    await render(full.slice(0, 4_000));
    expect(performance.now() - started).toBeLessThan(500);
    expect(el.querySelectorAll('th, td').length).toBeLessThanOrEqual(1_000);
    expect(el.querySelector('p')?.textContent).toContain('x|x|');

    await render(`a|b\n-|-\n${'1|2\n'.repeat(400)}`);
    expect(el.querySelectorAll('tbody tr').length).toBe(100);
    expect(el.querySelector('p')).toBeTruthy();
  });

  it('14. renders hostile inputs under 500ms in browser mode without throwing', async () => {
    const { render } = await setup();

    const inputs = [
      '*a '.repeat(1400),
      '['.repeat(4000),
      '[]('.repeat(1300),
      '`' + ' `` '.repeat(990),
      '> '.repeat(2000) + 'x',
      '- '.repeat(2000) + 'x',
      '_a* '.repeat(1000),
      'http://' + ')'.repeat(3990),
      '#'.repeat(3999) + 'x',
      '~'.repeat(3999) + '`',
    ];
    const started = performance.now();
    for (const input of inputs) {
      const el = await render(input);
      expect(el.textContent!.length).toBeGreaterThan(0);
    }
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('15. links bare #42 to the single pinned repository outside code, links, and headings', async () => {
    const { render } = await setup();
    const one = ['example/app'];

    const el = await render('Fixed in #42, see also (#7).', { repositories: one });
    const links = Array.from(el.querySelectorAll('a.md-ref.md-ref-issue'));
    expect(links.length).toBe(2);
    expect(links[0].getAttribute('href')).toBe('https://github.com/example/app/issues/42');
    expect(links[1].getAttribute('href')).toBe('https://github.com/example/app/issues/7');

    await render('Fixed in #42', { repositories: ['example/app', 'example/docs'] });
    expect(el.querySelector('a')).toBeNull();

    await render('`#42` and\n\n```\n#43\n```', { repositories: one });
    expect(el.querySelector('a')).toBeNull();

    await render('# Plan for #42', { repositories: one });
    expect(el.querySelector('a')).toBeNull();

    await render('- #1\n\n> #2', { repositories: one });
    expect(el.querySelector('ul li a.md-ref-issue')?.getAttribute('href')).toBe(
      'https://github.com/example/app/issues/1'
    );
    expect(el.querySelector('blockquote a.md-ref-issue')?.getAttribute('href')).toBe(
      'https://github.com/example/app/issues/2'
    );

    await render('#42', { repositories: ['../x'] });
    expect(el.querySelector('a')).toBeNull();
  });

  it('16. highlights search matches case-insensitively with mark.mr-find-mark without breaking text', async () => {
    const { render } = await setup();

    const el = await render('Alpha **ALPHA** `alpha` @Grok\n\n```\nconst alpha = 1;\n```', {
      highlightQuery: 'alpha',
    });
    const marks = Array.from(el.querySelectorAll('mark.mr-find-mark'));
    expect(marks.map(m => m.textContent)).toEqual(['Alpha', 'ALPHA', 'alpha', 'alpha']);
    expect(el.querySelector('strong mark.mr-find-mark')?.textContent).toBe('ALPHA');
    expect(el.querySelector('p code mark.mr-find-mark')?.textContent).toBe('alpha');
    expect(el.querySelector('figure.md-code pre code mark.mr-find-mark')?.textContent).toBe('alpha');

    await render('Ask @Grok about Grok', { highlightQuery: 'grok' });
    const mentionMarks = Array.from(el.querySelectorAll('mark.mr-find-mark'));
    expect(mentionMarks.map(m => m.textContent)).toEqual(['Grok', 'Grok']);
    expect(el.querySelector('.mention mark.mr-find-mark')?.textContent).toBe('Grok');

    await render('Regex chars: a+b (1) [ok]', { highlightQuery: 'a+b (1)' });
    expect(el.querySelector('mark.mr-find-mark')?.textContent).toBe('a+b (1)');

    await render('Alpha clear test', { highlightQuery: '' });
    expect(el.querySelector('mark.mr-find-mark')).toBeNull();
    expect(el.textContent).toBe('Alpha clear test');
  });

  it('17. computes explicit host dir (ltr/rtl, never auto) so RTL lists, quotes, and tables align cleanly without quadratic layout cost', async () => {
    const { render } = await setup();

    const arabic = [
      'مرحبا بالعالم',
      '',
      '- عنصر أول',
      '- عنصر ثاني',
      '',
      '> اقتباس عربي',
      '',
      '| الاسم | العدد |',
      '| --- | --- |',
      '| علي | 3 |',
    ].join('\n');

    const el = await render(arabic);
    expect(el.getAttribute('dir')).toBe('rtl');
    expect(el.querySelector('[dir="auto"]')).toBeNull();
    expect(getComputedStyle(el.querySelector('ul')!).direction).toBe('rtl');
    expect(getComputedStyle(el.querySelector('blockquote')!).direction).toBe('rtl');
    expect(getComputedStyle(el.querySelector('table')!).direction).toBe('rtl');

    await render('[docs](https://example.com) هذا رابط عربي');
    expect(el.getAttribute('dir')).toBe('ltr');

    await render('مرحبا [docs](https://example.com) رابط');
    expect(el.getAttribute('dir')).toBe('rtl');

    // Heavy inline bold spans stay linear (no O(n²) dir="auto" recalculation).
    const started = performance.now();
    await render('a ' + '**b** '.repeat(3_300));
    expect(el.querySelectorAll('strong').length).toBe(3_300);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
