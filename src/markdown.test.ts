import { describe, expect, test } from 'bun:test';
import { issueNumberAt, parseMarkdown, repoRef, safeHref, type Block, type Inline } from './markdown';

function collectLinks(blocks: Block[]): string[] {
  const hrefs: string[] = [];
  const walkInline = (nodes: Inline[]) => {
    for (const node of nodes) {
      if (node.type === 'link') {
        hrefs.push(node.href);
        walkInline(node.children);
      } else if (node.type === 'strong' || node.type === 'em') {
        walkInline(node.children);
      }
    }
  };
  const walkBlocks = (list: Block[]) => {
    for (const block of list) {
      if (block.type === 'paragraph' || block.type === 'heading') walkInline(block.children);
      else if (block.type === 'quote') walkBlocks(block.children);
      else if (block.type === 'list') block.items.forEach(walkBlocks);
      else if (block.type === 'table') {
        block.header.forEach(walkInline);
        block.rows.forEach(row => row.forEach(walkInline));
      }
    }
  };
  walkBlocks(blocks);
  return hrefs;
}

function maxBlockDepth(blocks: Block[], depth = 1): number {
  let max = blocks.length ? depth : 0;
  for (const block of blocks) {
    if (block.type === 'quote') max = Math.max(max, maxBlockDepth(block.children, depth + 1));
    else if (block.type === 'list') {
      for (const item of block.items) max = Math.max(max, maxBlockDepth(item, depth + 1));
    }
  }
  return max;
}

describe('parseMarkdown parser', () => {
  test('parses inline emphasis, code, escapes, line breaks, and headings', () => {
    expect(parseMarkdown('**bold** and *italic* and `code`\nnext line')).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'strong', children: [{ type: 'text', text: 'bold' }] },
          { type: 'text', text: ' and ' },
          { type: 'em', children: [{ type: 'text', text: 'italic' }] },
          { type: 'text', text: ' and ' },
          { type: 'code', text: 'code' },
          { type: 'br' },
          { type: 'text', text: 'next line' },
        ],
      },
    ]);
    expect(parseMarkdown('***both*** __strong__ _em_')).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'em', children: [{ type: 'strong', children: [{ type: 'text', text: 'both' }] }] },
          { type: 'text', text: ' ' },
          { type: 'strong', children: [{ type: 'text', text: 'strong' }] },
          { type: 'text', text: ' ' },
          { type: 'em', children: [{ type: 'text', text: 'em' }] },
        ],
      },
    ]);
    expect(parseMarkdown('snake_case_name, 2 * 3 * 4, \\*literal\\*')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: 'snake_case_name, 2 * 3 * 4, *literal*' }] },
    ]);
    expect(parseMarkdown('**unclosed and `unclosed')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: '**unclosed and `unclosed' }] },
    ]);
    expect(parseMarkdown('``a ` b``')).toEqual([
      { type: 'paragraph', children: [{ type: 'code', text: 'a ` b' }] },
    ]);
    expect(parseMarkdown('# Heading ##\n\nbody')).toEqual([
      { type: 'heading', level: 1, children: [{ type: 'text', text: 'Heading' }] },
      { type: 'paragraph', children: [{ type: 'text', text: 'body' }] },
    ]);
    expect(parseMarkdown('### Three\n###### Six')).toMatchObject([{ type: 'heading', level: 3 }, { type: 'heading', level: 6 }]);
  });

  test('parses fenced code, lists, blockquotes, rules, and GFM tables', () => {
    expect(parseMarkdown('````\n```\nstill code\n````')).toEqual([{ type: 'code', text: '```\nstill code' }]);
    expect(parseMarkdown('Hello team!\n```ts\nexport const CAP = 600;\n```')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: 'Hello team!' }] },
      { type: 'code', lang: 'ts', text: 'export const CAP = 600;' },
    ]);
    expect(parseMarkdown('Inline `export const CAP = 600;` code')).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'text', text: 'Inline ' },
          { type: 'code', text: 'export const CAP = 600;' },
          { type: 'text', text: ' code' },
        ],
      },
    ]);
    expect(parseMarkdown('```\nunclosed')).toEqual([{ type: 'code', text: 'unclosed' }]);
    expect(parseMarkdown('1. step\n   ```sh\n   bun test\n   ```')).toEqual([
      {
        type: 'list',
        ordered: true,
        start: 1,
        items: [[
          { type: 'paragraph', children: [{ type: 'text', text: 'step' }] },
          { type: 'code', lang: 'sh', text: 'bun test' },
        ]],
      },
    ]);
    expect(parseMarkdown('*not a list*\n---')).toEqual([
      { type: 'paragraph', children: [{ type: 'em', children: [{ type: 'text', text: 'not a list' }] }] },
      { type: 'rule' },
    ]);
    expect(parseMarkdown('a | b\n--- | ---\n`x \\| y` | 1 \\| 2')).toEqual([
      {
        type: 'table',
        align: [undefined, undefined],
        header: [[{ type: 'text', text: 'a' }], [{ type: 'text', text: 'b' }]],
        rows: [[[{ type: 'code', text: 'x | y' }], [{ type: 'text', text: '1 | 2' }]]],
      },
    ]);
    const [aligned] = parseMarkdown('| l | c | r | n |\n| :--- | :---: | ---: | --- |\n| 1 | 2 | 3 | 4 |');
    expect(aligned).toMatchObject({ type: 'table', align: ['left', 'center', 'right', undefined] });
  });

  test('links bare #123 issues only when issueRepository is valid and outside code/links/headings', () => {
    const opts = { issueRepository: 'example/app' };
    expect(collectLinks(parseMarkdown('Fixed in #42 and (#7).', opts))).toEqual([
      'https://github.com/example/app/issues/42',
      'https://github.com/example/app/issues/7',
    ]);
    expect(collectLinks(parseMarkdown('`#42` and\n\n```\n#43\n```', opts))).toEqual([]);
    expect(collectLinks(parseMarkdown('# Plan for #42', opts))).toEqual([]);
    expect(collectLinks(parseMarkdown('[see #42](https://example.com/a)', opts))).toEqual(['https://example.com/a']);
    expect(collectLinks(parseMarkdown('#42abc example/other#42 a#42 &#42; #0 #1234567890 \\#42', opts))).toEqual([]);
    expect(collectLinks(parseMarkdown('Fixed in #42', { issueRepository: '../x' }))).toEqual([]);
    expect(issueNumberAt('#42', 0)).toBe('42');
    expect(issueNumberAt('#0', 0)).toBeUndefined();
  });

  test('repoRef recognizes GitHub/GitLab references and rejects lookalikes', () => {
    expect(repoRef('https://github.com/igorls/meshrooms/pull/42')).toEqual({ kind: 'pull', label: 'igorls/meshrooms#42' });
    expect(repoRef('https://github.com/igorls/meshrooms/issues/7?q=1')).toEqual({ kind: 'issue', label: 'igorls/meshrooms#7' });
    expect(repoRef('https://github.com/igorls/meshrooms/commit/C0FFEE0a1b2c3d4e')).toEqual({ kind: 'commit', label: 'meshrooms@c0ffee0' });
    expect(repoRef('https://gitlab.com/group/sub/project/-/merge_requests/12')).toEqual({ kind: 'pull', label: 'group/sub/project!12' });
    for (const url of [
      'https://evil.example/igorls/meshrooms/pull/1',
      'https://github.com.evil.example/a/b/pull/1',
      'https://gitlab.evil.example/a/b/-/merge_requests/1',
      'mailto:noreply@github.com',
    ]) expect(repoRef(url)).toBeUndefined();
  });
});

describe('parseMarkdown XSS defenses', () => {
  test('raw HTML and markdown image syntax stay literal text or plain links, never HTML/img nodes', () => {
    expect(parseMarkdown('<script>alert(1)</script><img src=x onerror=alert(1)>')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: '<script>alert(1)</script><img src=x onerror=alert(1)>' }] },
    ]);
    expect(parseMarkdown('![pixel](https://tracker.example/p.png)')).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'text', text: '!' },
          { type: 'link', href: 'https://tracker.example/p.png', children: [{ type: 'text', text: 'pixel' }] },
        ],
      },
    ]);
  });

  test('links allow only http, https, and mailto and block scheme smuggling', () => {
    expect(safeHref('https://example.com/a_(b)')).toBe('https://example.com/a_(b)');
    expect(safeHref('mailto:me@example.com')).toBe('mailto:me@example.com');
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
      expect(collectLinks(parseMarkdown(`[x](${url})`))).toEqual([]);
    }
    expect(collectLinks(parseMarkdown('[x](javascript:alert(1) "t")'))).toEqual([]);
    expect(collectLinks(parseMarkdown('[[x](javascript:alert(1))](https://ok.example)'))).toEqual(['https://ok.example/']);
    expect(collectLinks(parseMarkdown('[x](javascript:alert(1)//github.com/a/b/pull/1)'))).toEqual([]);
  });
});

describe('parseMarkdown DoS defenses', () => {
  test('tables are bounded by row and cell caps and pipe-only lines do not allocate cells', () => {
    const wide = `${Array(32).fill('a').join('|')}\n${Array(32).fill('-').join('|')}\n${'|\n'.repeat(1_900)}`;
    expect(wide.length).toBeLessThanOrEqual(4_000);
    const wideBlocks = parseMarkdown(wide);
    expect(wideBlocks[0]?.type).toBe('table');
    if (wideBlocks[0]?.type === 'table') expect(wideBlocks[0].rows).toHaveLength(0);

    const full = `${Array(32).fill('a').join('|')}\n${Array(32).fill('-').join('|')}\n${`${Array(32).fill('x').join('|')}\n`.repeat(60)}`;
    const started = performance.now();
    const capped = parseMarkdown(full.slice(0, 4_000));
    expect(performance.now() - started).toBeLessThan(500);
    expect(capped[0]?.type).toBe('table');
    if (capped[0]?.type === 'table') {
      const totalCells = capped[0].header.length + capped[0].rows.reduce((sum, r) => sum + r.length, 0);
      expect(totalCells).toBeLessThanOrEqual(1_000);
    }

    const long = parseMarkdown(`a|b\n-|-\n${'1|2\n'.repeat(400)}`);
    expect(long[0]?.type === 'table' && long[0].rows.length).toBe(100);
    expect(long[1]?.type).toBe('paragraph');
  });

  test('hostile inputs remain linear and depth-bounded', () => {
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
      '|'.repeat(4000),
      '|-'.repeat(2000),
      '\\|'.repeat(2000),
    ];
    const started = performance.now();
    for (const input of inputs) {
      const blocks = parseMarkdown(input);
      expect(blocks.length).toBeGreaterThan(0);
      expect(maxBlockDepth(blocks)).toBeLessThanOrEqual(5);
    }
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('room formulas', () => {
  test('keeps TeX commands and underscores intact within lists and display equations', () => {
    const inline = String.raw`$\mathbf{u}=-\frac{1}{\mu_0}\mathbf{K}\nabla P$`;
    const blocks = parseMarkdown('- Fluxo ' + inline + '\n\n$$\nx_1 + x_2\n$$');
    expect(blocks[0]).toMatchObject({type:'list',items:[[{type:'paragraph', children:[
      {type:'text',text:'Fluxo '}, {type:'formula',text:inline,display:false},
    ]}]]});
    expect(blocks[1]).toEqual({type:'paragraph',children:[{type:'formula',text:'$$\nx_1 + x_2\n$$',display:true}]});
  });
  test('recognizes bracket delimiters and leaves prices, code and unmatched delimiters alone', () => {
    const [block] = parseMarkdown(String.raw`\(x^2\) and \[y\]`);
    expect(block).toMatchObject({children:[{type:'formula',display:false},{type:'text'},{type:'formula',display:true}]});
    const text = 'Pay $5 and $10, then `$x$` or \\$x\\$ and $unclosed';
    expect(parseMarkdown(text)).toEqual([{type:'paragraph',children:[
      {type:'text',text:'Pay $5 and $10, then '},{type:'code',text:'$x$'},{type:'text',text:' or $x$ and $unclosed'},
    ]}]);
    expect(parseMarkdown('```tex\n$x$\n```')).toEqual([{type:'code',lang:'tex',text:'$x$'}]);
  });
});
