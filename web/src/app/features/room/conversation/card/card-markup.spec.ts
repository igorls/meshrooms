import { CARD_DEPTH_COST, CARD_MAX_WEIGHT, boundCardMarkup, isCardMarkupTooHeavy } from './card-markup';

/** What the parser really makes of `html` as the body of a document: every element, the deepest nesting, the weight. */
function parsed(html: string): { elements: number; depth: number; weight: number } {
  const doc = new DOMParser().parseFromString(`<!doctype html><html><head></head><body>${html}`, 'text/html');
  let elements = 0;
  let depth = 0;
  let weight = 0;
  const walk = (node: ParentNode, level: number): void => {
    for (const child of Array.from(node.children)) {
      elements++;
      if (level + 1 > depth) depth = level + 1;
      if (level + 1 > 2) weight += CARD_DEPTH_COST ** (level + 1 - 2);
      walk(child, level + 1);
      if (child instanceof HTMLTemplateElement) walk(child.content, level + 1);
    }
  };
  walk(doc, 0);
  return { elements, depth, weight };
}

/** The scan's answer with the weight rounded, to compare with the parser's sum of the same powers. */
const rounded = (size: { elements: number; depth: number; weight: number } | null) =>
  size && { elements: size.elements, depth: size.depth, weight: Math.round(size.weight * 1000) / 1000 };

/** A small seeded generator, so a failure can be run again. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Names picked for what the parser does with them: implied ends, table parts, formatting, raw text, SVG and MathML
// with their ways back into HTML, select, template, and a few it does not know. `noscript` is left out: this parser
// runs with scripting off and reads its content as markup, the frame runs with scripting on and reads it as text.
const NAMES =
  'div p span b i a nobr font em u li ul ol dl dd dt h1 h2 table tbody thead tr td th caption col colgroup form button select option optgroup hr br img input textarea title style script xmp iframe noembed noframes template svg math g path rect foreignObject desc mi mo mn mtext ms mglyph malignmark annotation-xml body html head x y image marquee object applet pre listing rb rt ruby plaintext frameset frame center blockquote details summary dialog search menu main section tt code big small strike strong s sub sup var meta link base'.split(
    ' '
  );
const TEXTS = ['', ' ', 'x', '-->', '--!>', ']]>', '>', '"', "'", '<', '</', '<!', '=', '/', '<3', '</>', '</ x>', '&amp;'];
const ATTRS = ['', '', '', ' a', ' a=b', ' a="b"', " a='>'", ' a=">"', ' color=red', ' a=/', ' /', ' a="b"/', ' =x', ' encoding=text/html', ' a = "<x>"', ' "', " '"];

// Small sets of names make the rare meetings common: table parts with templates, SVG with its ways out, formatting.
const SETS = [
  NAMES,
  'table tbody tr td th caption col colgroup template div x svg foreignObject select option'.split(' '),
  'svg math g foreignObject desc title mi mglyph annotation-xml div p b table style script x font'.split(' '),
  'b i a nobr p div x table td button li'.split(' '),
  'script style textarea title xmp svg div x template'.split(' '),
];

function soup(next: () => number, names: readonly string[]): string {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
  const name = (): string => (next() < 0.1 ? pick(names).toUpperCase() : pick(names));
  let out = '';
  const tokens = 3 + Math.floor(next() * 40);
  for (let k = 0; k < tokens; k++) {
    const roll = next();
    if (roll < 0.42) out += `<${name()}${pick(ATTRS)}>`;
    else if (roll < 0.7) out += `</${name()}${next() < 0.1 ? pick(ATTRS) : ''}>`;
    else if (roll < 0.78) out += `<${name()}${pick(ATTRS)}/>`;
    else if (roll < 0.83) out += pick(['<!--', '<!-->', '<!--->', '<!---->', '<!----!>', '<!--!>', '<!-- x -->', '<!-- <!-->', '<!--<script>', '-->']);
    else if (roll < 0.86) out += pick(['<![CDATA[', ']]>', '<![CDATA[<x>]]>', '<!doctype html>', '<?x>', '<!x "y>">']);
    else out += pick(TEXTS);
  }
  return out;
}

describe('the size of a card, read from its markup', () => {
  it('counts plain markup as the parser does', () => {
    const html = '<div class="ui-card"><h2>Build 412</h2><p>Passed <b>all</b> checks.</p><ul><li>one</li><li>two</li></ul><img src="data:,"><br></div>';
    const real = parsed(html);
    expect(rounded(boundCardMarkup(html))).toEqual(rounded(real));
  });

  it('keeps sibling cells and rows at their real depth when a cell contains a block', () => {
    const cells = '<td><div></div></td>'.repeat(6);
    for (const group of ['', 'tbody', 'thead', 'tfoot']) {
      const rows = ('<tr>' + cells + '</tr>').repeat(4);
      const html = '<table>' + (group ? '<' + group + '>' + rows + '</' + group + '>' : rows) + '</table>';
      expect(rounded(boundCardMarkup(html))).toEqual(rounded(parsed(html)));
      expect(isCardMarkupTooHeavy(html)).toBe(false);
    }
  });

  it('counts an inline chart as the parser does, self-closed shapes included', () => {
    const html = `<svg viewBox="0 0 10 10"><g>${'<rect x="1"/>'.repeat(300)}<text>a<tspan>b</tspan></text></g><foreignObject><div>x</div></foreignObject><circle/></svg><p>after</p>`;
    const real = parsed(html);
    expect(rounded(boundCardMarkup(html))).toEqual(rounded(real));
  });

  it('reads script and style content as text, and a whole page as its body', () => {
    const html = '<!doctype html><html><head><title><b>t</b></title><style>a>b{}</style></head><body><script>if(a<b){"<div><div>"}</script><!-- <div> --><main>x</main></body></html>';
    const size = boundCardMarkup(html);
    const real = parsed(html);
    expect(size).not.toBeNull();
    expect(size!.elements).toBeGreaterThanOrEqual(real.elements);
    expect(size!.elements).toBeLessThanOrEqual(real.elements + 3);
  });

  it('is never below the parser, for markup written to mislead it', () => {
    const cases = [
      // Tags the parser leaves open, however they are closed.
      '<div/>'.repeat(40),
      '<td><x></td>'.repeat(40),
      '<x><table><td></x>'.repeat(20),
      '<form><x><form></form>'.repeat(20),
      '<h1><h2></h1>'.repeat(20),
      // A script that hides its own end.
      '<div><script><!--<script></script></div>--></script>'.repeat(20) + '<x>',
      // Comments that end early or late.
      '<div><!--!> </div> --><x>'.repeat(20),
      '<!--><x><!---><x>'.repeat(20),
      // Leaving SVG and MathML by the side doors.
      '<svg><div><x/>'.repeat(20),
      '<svg></p><x/><x/><x/>',
      '<svg><g></div><x/><x/>',
      '<table><tr><td><svg><foreignObject><tr><x/><x/><x/>',
      '<select><svg><input><x/><x/><x/>',
      '<svg/><x/><x/><x/>',
      '<math><mi><mglyph><style><x><x><x></style>',
      '<math><foreignObject><style><x><x></style>',
      '<svg><title><style><x><x></style>',
      '<linK><x>'.repeat(20),
      // Formatting elements the parser copies into every block that follows.
      '<b a=1><b a=2><b a=3><b a=4><i>' + '<p>x'.repeat(30),
      '<b>' + '<div>'.repeat(9) + '</b>'.repeat(5) + '<p>x'.repeat(10),
      '<i>'.repeat(10) + '</b>'.repeat(10) + '<p>x'.repeat(10),
      // Table parts that arrive on their own, and the ones the parser adds for them.
      '<table><col><template><xmp>',
      '<table><td></td><template><x>',
      '<table><col></div><col>',
      '<table><col>text<col>',
      '<table><td></td><colgroup>x</colgroup><th>',
      // An end tag that makes an element.
      '<details></dl></br>',
      '<li><p><a></a></li></p>',
      '<p><div></div></p>'.repeat(10),
      '<table><td><table><td><table><td>x',
      '<table><col><col><tr><td>',
    ];
    for (const html of cases) {
      const size = boundCardMarkup(html);
      if (size === null) continue;
      const real = parsed(html);
      expect(size.elements, html.slice(0, 60)).toBeGreaterThanOrEqual(real.elements);
      expect(size.depth, html.slice(0, 60)).toBeGreaterThanOrEqual(real.depth);
      expect(size.weight, html.slice(0, 60)).toBeGreaterThanOrEqual(real.weight * (1 - 1e-9) - 1e-6);
    }
  });

  it('is never below the parser, over many thousands of random tag soups', () => {
    const next = random(407);
    let bounded = 0;
    for (let round = 0; round < 30000; round++) {
      const html = soup(next, SETS[round % SETS.length]);
      const size = boundCardMarkup(html);
      if (size === null) continue;
      bounded++;
      const real = parsed(html);
      if (size.elements < real.elements || size.depth < real.depth || size.weight < real.weight * (1 - 1e-9) - 1e-6) {
        throw new Error(`Below the parser (${JSON.stringify(size)} against ${JSON.stringify(real)}) for: ${JSON.stringify(html)}`);
      }
    }
    // Most soups can be bounded: the scan refusing everything would prove nothing.
    expect(bounded).toBeGreaterThan(15000);
  }, 120_000);

  it('refuses what it cannot follow', () => {
    expect(boundCardMarkup('<frameset><frame></frameset>')).toBeNull();
    expect(boundCardMarkup('<select><div>x</div></select>')).toBeNull();
    expect(boundCardMarkup('<svg><g></div></svg>')).toBeNull();
    expect(boundCardMarkup('<svg><foreignObject><![CDATA[x]]></foreignObject></svg>')).toBeNull();
    expect(boundCardMarkup('<select><option>a<option>b</select><p>x</p>')).not.toBeNull();
  });

  it('weighs an element by its depth, and refuses a card past the limit', () => {
    // Side by side under the body, each element weighs the cost of one level.
    const flat = Math.floor(CARD_MAX_WEIGHT / CARD_DEPTH_COST);
    expect(isCardMarkupTooHeavy('<p>x</p>'.repeat(flat - 5))).toBe(false);
    expect(isCardMarkupTooHeavy('<p>x</p>'.repeat(flat + 5))).toBe(true);
    // One chain fourteen deep fits; fifteen deep does not, whatever else the card holds.
    expect(isCardMarkupTooHeavy('<div>'.repeat(14) + 'x' + '</div>'.repeat(14))).toBe(false);
    expect(isCardMarkupTooHeavy('<div>'.repeat(15) + 'x' + '</div>'.repeat(15))).toBe(true);
    // The same hundred elements are light near the top and too heavy eight levels down.
    const hundred = '<i>x</i>'.repeat(200);
    expect(isCardMarkupTooHeavy(`<div>${hundred}</div>`)).toBe(false);
    expect(isCardMarkupTooHeavy('<div>'.repeat(8) + hundred + '</div>'.repeat(8))).toBe(true);
  });

  it('shows the cards agents write: a table of a hundred rows, a chart of five hundred points, a page', () => {
    const table = `<div class="ui-card"><table><thead><tr><th>a</th><th>b</th><th>c</th><th>d</th></tr></thead><tbody>${'<tr><td>1</td><td>2</td><td>3</td><td>4</td></tr>'.repeat(100)}</tbody></table></div>`;
    const chart = `<div class="ui-card"><svg viewBox="0 0 500 100"><g>${'<circle cx="1" cy="1" r="1"/>'.repeat(500)}</g></svg></div>`;
    const page = `<!doctype html><html><head><title>t</title><style>p{}</style></head><body><main><section><h1>t</h1>${'<div class="row"><p>text <b>bold</b></p><ul><li>one</li><li>two</li></ul></div>'.repeat(20)}</section></main></body></html>`;
    for (const html of [table, chart, page]) expect(isCardMarkupTooHeavy(html)).toBe(false);
  });

  it('allows compact dashboards while bounding large, deep and very dense layouts', () => {
    const group = (levels: number, count: number) =>
      '<div>'.repeat(levels) + '<span>x</span>'.repeat(count) + '</div>'.repeat(levels);
    expect(isCardMarkupTooHeavy(group(9, 50))).toBe(false);
    // Repeating independent deep chains has no shared layout and keeps the original budget.
    expect(isCardMarkupTooHeavy(group(10, 1).repeat(15))).toBe(true);
    // More than the compact element limit, too deep, or above even the compact weight limit.
    expect(isCardMarkupTooHeavy(group(7, 250))).toBe(true);
    expect(isCardMarkupTooHeavy(group(11, 14))).toBe(true);
    expect(isCardMarkupTooHeavy(group(9, 70))).toBe(true);
  });

  it('stops reading once it is past the limit', () => {
    const size = boundCardMarkup('<i>'.repeat(200_000), 1000);
    expect(size!.depth).toBeLessThan(20);
  });

  it('reads half a megabyte in one pass, whatever it holds', () => {
    const worst = ['<!--'.repeat(128_000), '<a b="'.repeat(85_000), '<script><!--' + '<'.repeat(500_000), '<x '.repeat(170_000), '</x>'.repeat(128_000)];
    for (const html of worst) {
      const started = performance.now();
      boundCardMarkup(html);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});
