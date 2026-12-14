/**
 * How much a card's markup asks of the browser, read from its text before any frame exists (#407).
 *
 * A card with no script at all can still hold a page for seconds, because the frame is laid out on the same thread as
 * the room. What it costs depends on how deep the elements sit far more than on how many there are: in WebKit, layouts
 * nested inside each other (grids, column flex boxes) cost about 1.8 times more with every level, so 3,000 elements
 * hold the page 77 ms at 4 levels, half a second at 8, and for good past 14. So we measure a weight in
 * which each element counts 1.8 to the power of its depth below the body. The text is scanned once, in one pass, and
 * a card past the limit is refused with a notice in place of the frame.
 *
 * The scan does not build a tree. It follows the HTML tokenizer closely enough to see the same tags the browser's
 * parser sees, and keeps numbers that are never below the parser's: an element is counted for every start tag, with
 * room for the ones the parser adds on its own (table parts, copies of open formatting elements), and a tag only
 * leaves the open stack when its own end tag closes it. Markup that leaves tags open therefore counts as deeper than
 * it is. Where the text cannot be followed with certainty (a frameset, a select holding anything but options, SVG or
 * MathML closed out of order) the answer is `null` and the card is refused the same way.
 */
export interface CardMarkupSize {
  /** At least as many elements as the parser will make. */
  readonly elements: number;
  /** At least as deep as the parser will nest them, the document's root being 1 and its body 2. */
  readonly depth: number;
  /** At least the sum, over the elements, of `CARD_DEPTH_COST` to the power of each one's depth below the body. */
  readonly weight: number;
  /** The part spent on top-level elements, first children and possible parser copies. */
  readonly chainWeight: number;
}

/** How much more an element costs for each level it sits deeper. Measured in WebKit, the engine where depth costs most. */
export const CARD_DEPTH_COST = 1.8;
/**
 * Baseline calibrated against nested layouts in web/e2e/specs/room/card-markup-cost.spec.ts.
 * Allows about 7,700 flat elements, but never more than fourteen levels below the body.
 */
export const CARD_MAX_WEIGHT = 14_000;

// Small dashboards often have many labels under shared wrappers. Charging each as a separate nested
// layout overestimates them. Bound this allowance on all three axes, keeping the existing budget for
// long chains and large trees. The scan always stops at the larger of the two budgets.
const COMPACT_ELEMENTS = 256;
const COMPACT_LEVELS = 11;
const COMPACT_WEIGHT = 24_000;

function cardWeightLimit(size: CardMarkupSize): number {
  return size.elements <= COMPACT_ELEMENTS && size.depth <= BODY_DEPTH + COMPACT_LEVELS &&
    size.chainWeight <= CARD_MAX_WEIGHT
    ? COMPACT_WEIGHT
    : CARD_MAX_WEIGHT;
}

/** Whether the card is refused for its markup: past the limit, or not possible to bound. */
export function isCardMarkupTooHeavy(html: string): boolean {
  const size = boundCardMarkup(html, COMPACT_WEIGHT);
  return size === null || size.weight > cardWeightLimit(size);
}

const set = (names: string): ReadonlySet<string> => new Set(names.split(' '));
const VOID = set('area base basefont bgsound br col embed frame hr img input keygen link meta param source track wbr');
const RAW = set('script style textarea title xmp iframe noembed noframes noscript');
const FORMATTING = set('a b big code em font i nobr s small strike strong tt u');
/** Start tags that end SVG or MathML content and are read as HTML again. `font` does so only with some attributes. */
const BREAKOUT = set(
  'b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var'
);
/** Start tags that can close table parts far below them, through an open SVG or MathML element. */
const TABLE_PARTS = set('caption col colgroup tbody tfoot thead tr td th table');
const SVG_HTML_POINTS = set('foreignobject desc title');
const MATH_TEXT_POINTS = set('mi mo mn ms mtext');
const TABLE_BODIES = set('tbody thead tfoot');
/** Start tags that end the row and the body a table has open. */
const ENDS_TABLE_ROWS = set('caption col colgroup tbody tfoot thead table');
/** Start tags that end an open paragraph on their way in. */
const ENDS_PARAGRAPH = set(
  'address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer header hgroup main menu nav ol p search section summary ul h1 h2 h3 h4 h5 h6 pre listing form li dd dt plaintext table hr xmp'
);
/** Copies the parser may make when a formatting element is closed out of order. */
const MISNESTED_COPIES = 32;
/** `html`, `head` and `body`, which every document has; the body is the second level. */
const ALWAYS = 3;
const BODY_DEPTH = 2;

const HTML = 0;
const FOREIGN = 1;
const SVG = 1;
const MATH = 2;

const isSpace = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0c || c === 0x0d;
const isAlpha = (c: number): boolean => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
/** ASCII only, as the parser does it: other letters that lowercase into ASCII must not turn into a known name. */
const lower = (name: string): string => name.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));

/**
 * An upper bound on the elements, the nesting and the weight of `html`, as the body of a document. Stops early once
 * the weight is past `maxWeight`, so the cost is one pass over the text at most. `null` when no bound can be given.
 */
export function boundCardMarkup(html: string, maxWeight = Infinity): CardMarkupSize | null {
  const n = html.length;
  // The open stack, as parallel lists. `mode` is how an element's children are read; `foreign` is whether the element
  // itself is SVG or MathML; `space` is which of the two; `mathText` marks MathML's text holders.
  const names: string[] = [];
  /** Made by the parser on its own (a row's body, a cell's row, a column's group): no end tag in the text is its own. */
  const implied: boolean[] = [];
  const mode: number[] = [];
  const foreign: boolean[] = [];
  const space: number[] = [];
  const mathText: boolean[] = [];
  const formatting: boolean[] = [];
  let foreignOpen = 0;
  let selects = 0;
  let live = 0; // formatting elements the parser may still copy
  // Entries below this index may already be closed in the parser: something since could have ended them unseen.
  let unsure = 0;
  // A block in a cell may close a paragraph, but cannot close its enclosing row or row group.
  // Keep their boundary separate or each sibling cell after a <div> invents another tbody and tr.
  let unsureRow = 0;
  let elements = ALWAYS;
  let weight = 0;
  let chainWeight = 0;
  let hasChild = false;
  // The cost of one element at each depth below the body, worked out as depths are reached.
  const costAt: number[] = [1];
  /** Counts `many` elements made as children of what is open now. */
  const count = (many: number): void => {
    if (!many) return;
    elements += many;
    const depth = names.length + 1;
    while (costAt.length <= depth) costAt.push(costAt[costAt.length - 1] * CARD_DEPTH_COST);
    const cost = many * costAt[depth];
    weight += cost;
    // Only siblings sharing an existing parent may use the extra budget. A run of independent
    // nested grids or flex columns pays the full weight, as do potential parser copies.
    if (!hasChild || names.length === 0 || many > 1) chainWeight += cost;
    hasChild = true;
  };
  let deepest = BODY_DEPTH;
  let i = 0;

  const push = (name: string, m: number, isForeign: boolean, sp: number, text: boolean, fmt: boolean, made = false): void => {
    hasChild = false;
    names.push(name);
    implied.push(made);
    mode.push(m);
    foreign.push(isForeign);
    space.push(sp);
    mathText.push(text);
    formatting.push(fmt);
    if (isForeign) foreignOpen++;
    if (name === 'select' && !isForeign) selects++;
    if (fmt) live++;
    // A formatting element the parser copies is on this stack already, so the copies add no depth of their own.
    const depth = BODY_DEPTH + names.length;
    if (depth > deepest) deepest = depth;
  };
  const pop = (closedByOwnTag: boolean): void => {
    // Returning to a parent means it now has at least the child we just left.
    hasChild = true;
    const name = names.pop() as string;
    implied.pop();
    if (unsure > names.length) unsure = names.length;
    if (unsureRow > names.length) unsureRow = names.length;
    mode.pop();
    space.pop();
    mathText.pop();
    const wasForeign = foreign.pop() as boolean;
    if (wasForeign) foreignOpen--;
    else if (name === 'select') selects--;
    // A formatting element stops being copied only when its own end tag closes it while it is innermost.
    if ((formatting.pop() as boolean) && closedByOwnTag) live--;
  };
  const top = (): number => names.length - 1;
  /** An element that is not kept open still sits below everything that is. */
  const touch = (): void => {
    const depth = BODY_DEPTH + names.length + 1;
    if (depth > deepest) deepest = depth;
  };

  /** From just after a tag's name to just after its `>`. Returns -1 at the end of the text. Sets `selfClosing`. */
  const tag = { selfClosing: false };
  const endOfTag = (from: number): number => {
    let at = from;
    tag.selfClosing = false;
    for (;;) {
      // Before an attribute name.
      while (at < n && isSpace(html.charCodeAt(at))) at++;
      if (at >= n) return -1;
      let c = html.charCodeAt(at);
      if (c === 0x3e) return at + 1;
      if (c === 0x2f) {
        if (html.charCodeAt(at + 1) === 0x3e) {
          tag.selfClosing = true;
          return at + 2;
        }
        at++;
        continue;
      }
      // An attribute name: a leading `=` is part of it.
      at++;
      while (at < n) {
        c = html.charCodeAt(at);
        if (isSpace(c) || c === 0x2f || c === 0x3e || c === 0x3d) break;
        at++;
      }
      while (at < n && isSpace(html.charCodeAt(at))) at++;
      if (at >= n) return -1;
      if (html.charCodeAt(at) !== 0x3d) continue;
      // A value.
      at++;
      while (at < n && isSpace(html.charCodeAt(at))) at++;
      if (at >= n) return -1;
      c = html.charCodeAt(at);
      if (c === 0x22 || c === 0x27) {
        const close = html.indexOf(c === 0x22 ? '"' : "'", at + 1);
        if (close < 0) return -1;
        at = close + 1;
      } else if (c === 0x3e) {
        return at + 1;
      } else {
        while (at < n) {
          c = html.charCodeAt(at);
          if (isSpace(c)) break;
          if (c === 0x3e) return at + 1;
          at++;
        }
      }
    }
  };

  /** Whether `</name` followed by a space, `/` or `>` starts at `lt`. */
  const isEndTagOf = (lt: number, name: string): boolean => {
    if (html.charCodeAt(lt + 1) !== 0x2f) return false;
    const after = lt + 2 + name.length;
    if (after > n || lower(html.slice(lt + 2, after)) !== name) return false;
    const c = html.charCodeAt(after);
    return isSpace(c) || c === 0x2f || c === 0x3e;
  };

  /** From the start of a raw text element's content to just after its end tag. */
  const skipRaw = (name: string, from: number): number => {
    let at = from;
    // 0: script text, 1: inside `<!--`, 2: inside `<!--` and a second `<script`. Only script has the last two.
    let state = 0;
    // Where the next `-->` is, looked up again only once it is behind: the pass stays linear.
    let out = -2;
    while (at < n) {
      const lt = html.indexOf('<', at);
      if (state !== 0) {
        if (out !== -1 && out < at) out = html.indexOf('-->', at);
        if (out >= 0 && (lt < 0 || out < lt)) {
          state = 0;
          at = out + 3;
          continue;
        }
      }
      if (lt < 0) return n;
      if (state === 2) {
        if (isEndTagOf(lt, 'script')) state = 1;
        at = lt + 1;
        continue;
      }
      if (isEndTagOf(lt, name)) {
        const end = endOfTag(lt + 2 + name.length);
        return end < 0 ? n : end;
      }
      if (name === 'script') {
        if (state === 0 && html.startsWith('!--', lt + 1)) {
          state = 1;
          // The two dashes just read can already be the start of `-->`.
          at = lt + 2;
          continue;
        }
        if (state === 1 && lower(html.slice(lt + 1, lt + 7)) === 'script') {
          const c = html.charCodeAt(lt + 7);
          if (isSpace(c) || c === 0x2f || c === 0x3e) state = 2;
        }
      }
      at = lt + 1;
    }
    return n;
  };

  // Where the next `--!>` is, looked up again only once it is behind: the pass stays linear.
  let nextBang = -2;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0 || lt + 1 >= n) break;
    const next = html.charCodeAt(lt + 1);
    const inForeignElement = names.length > 0 && foreign[top()];

    if (next === 0x21) {
      // A comment, a doctype, or (inside SVG and MathML only) a CDATA section.
      if (html.startsWith('--', lt + 2)) {
        const plain = html.indexOf('-->', lt + 2);
        if (nextBang !== -1 && nextBang < lt + 4) nextBang = html.indexOf('--!>', lt + 4);
        const bang = nextBang;
        if (plain < 0 && bang < 0) break;
        i = bang >= 0 && (plain < 0 || bang < plain) ? bang + 4 : plain + 3;
      } else if (inForeignElement && html.startsWith('[CDATA[', lt + 2)) {
        // Directly inside `foreignObject` and its like, parsers do not agree on whether this is a section or a comment.
        if (mode[top()] !== FOREIGN) return null;
        const close = html.indexOf(']]>', lt + 9);
        if (close < 0) break;
        i = close + 3;
      } else {
        const close = html.indexOf('>', lt + 2);
        if (close < 0) break;
        i = close + 1;
      }
      continue;
    }
    if (next === 0x3f) {
      const close = html.indexOf('>', lt + 2);
      if (close < 0) break;
      i = close + 1;
      continue;
    }

    if (next === 0x2f) {
      const first = html.charCodeAt(lt + 2);
      if (!isAlpha(first)) {
        if (first === 0x3e) {
          i = lt + 3;
          continue;
        }
        const close = html.indexOf('>', lt + 2);
        if (close < 0) break;
        i = close + 1;
        continue;
      }
      let at = lt + 3;
      while (at < n) {
        const c = html.charCodeAt(at);
        if (isSpace(c) || c === 0x2f || c === 0x3e) break;
        at++;
      }
      const name = lower(html.slice(lt + 2, at));
      const end = endOfTag(at);
      if (end < 0) break;
      i = end;

      let t = top();
      // The end of a table also ends the parts the parser made for it.
      if (name === 'table') {
        let under = t;
        while (under >= 0 && implied[under]) under--;
        if (under >= 0 && under < t && names[under] === 'table' && !foreign[under]) {
          while (top() > under) pop(false);
          t = under;
        }
      }
      const own = t >= 0 && names[t] === name && !implied[t];
      // An end tag can bring back copies of open formatting elements; `</p>` and `</br>` can each make an element.
      // `</br>` always makes one, and `</p>` does when its paragraph is no longer open.
      const makes = name === 'br' || (name === 'p' && !(own && t >= unsure));
      count(live - (own && formatting[t] ? 1 : 0) + (makes ? 1 : 0) + (!own && FORMATTING.has(name) ? MISNESTED_COPIES : 0));
      if (weight > maxWeight) return { elements, depth: deepest, weight, chainWeight };
      if (makes) touch();
      if (!own) {
        unsure = names.length;
        unsureRow = names.length;
      }
      if (own) {
        pop(true);
      } else if (name === 'select' && selects > 0 && !inForeignElement) {
        // Only options and groups can be open above a select here, and its end tag closes them with it.
        while (names[top()] !== 'select') pop(false);
        pop(false);
      } else if (foreignOpen > 0) {
        // In SVG and MathML an end tag closes up to the nearest element of that name. Anything else cannot be followed.
        if (!inForeignElement) return null;
        let at2 = t;
        while (at2 >= 0 && foreign[at2] && names[at2] !== name) at2--;
        if (at2 < 0 || !foreign[at2]) return null;
        while (top() >= at2) pop(false);
      }
      // Otherwise the tag closes nothing here: the stack stays as it is, which is never shallower than the parser's.
      continue;
    }

    if (!isAlpha(next)) {
      i = lt + 1;
      continue;
    }

    // A start tag.
    let at = lt + 2;
    while (at < n) {
      const c = html.charCodeAt(at);
      if (isSpace(c) || c === 0x2f || c === 0x3e) break;
      at++;
    }
    const name = lower(html.slice(lt + 1, at));
    const end = endOfTag(at);
    if (end < 0) break;
    i = end;
    const closesItself = tag.selfClosing;

    let t = top();
    let m = t < 0 ? HTML : mode[t];
    if (m === FOREIGN) {
      if (name === 'font') return null;
      if (BREAKOUT.has(name)) {
        while (names.length > 0 && mode[top()] === FOREIGN) pop(false);
        t = top();
        m = HTML;
      }
    }

    if (m === HTML && t >= 0 && mathText[t] && (name === 'mglyph' || name === 'malignmark')) {
      // The two MathML elements that stay MathML inside a text holder.
      count(1 + live);
      if (closesItself) touch();
      else push(name, FOREIGN, true, MATH, false, false);
    } else if (m === HTML) {
      if (name === 'frameset') return null;
      // Inside a body these make no element: the parser folds them into the ones the document already has.
      if (name === 'html' || name === 'head' || name === 'body') continue;
      if (foreignOpen > 0 && TABLE_PARTS.has(name)) return null;
      if (selects > 0) {
        // Inside a select only options, groups and rules are read the same way by every parser.
        if (name !== 'option' && name !== 'optgroup' && name !== 'hr') return null;
        if (name !== 'hr' && names[t] === 'option') pop(false);
      }
      // A row brings its body, a cell its row and body, a column its group, and they stay open after it.
      const rowTop = (): string => (top() >= unsureRow ? names[top()] : '');
      if (name === 'tr' || name === 'td' || name === 'th') {
        if (!TABLE_BODIES.has(rowTop()) && (name === 'tr' || rowTop() !== 'tr')) {
          count(1);
          push('tbody', HTML, false, 0, false, false, true);
        }
        if (name !== 'tr' && rowTop() !== 'tr') {
          count(1);
          push('tr', HTML, false, 0, false, false, true);
        }
      } else if (name === 'col') {
        // Text alone can end a column group, so a column is always counted with a new one.
        count(1);
        if (top() < unsure || names[top()] !== 'colgroup') push('colgroup', HTML, false, 0, false, false, true);
      }
      if (ENDS_TABLE_ROWS.has(name)) {
        unsureRow = names.length;
        unsure = names.length;
      } else if (ENDS_PARAGRAPH.has(name)) {
        unsure = names.length;
      }
      count(1 + live + ((name === 'a' || name === 'nobr') && live > 0 ? MISNESTED_COPIES : 0));
      if (name === 'plaintext') return { elements, depth: Math.max(deepest, BODY_DEPTH + names.length + 1), weight, chainWeight };
      if (VOID.has(name)) {
        touch();
      } else if (RAW.has(name)) {
        touch();
        i = skipRaw(name, i);
      } else if (name === 'svg' || name === 'math') {
        if (closesItself) touch();
        else push(name, FOREIGN, true, name === 'svg' ? SVG : MATH, false, false);
      } else {
        push(name, HTML, false, 0, false, FORMATTING.has(name));
      }
    } else {
      // SVG or MathML content: every tag is an element, and `/>` closes it.
      const sp = space[t];
      if (sp === MATH && name === 'annotation-xml') return null;
      count(1 + live);
      if (closesItself) {
        touch();
      } else if (sp === SVG && SVG_HTML_POINTS.has(name)) {
        push(name, HTML, true, SVG, false, false);
      } else if (sp === MATH && MATH_TEXT_POINTS.has(name)) {
        push(name, HTML, true, MATH, true, false);
      } else {
        push(name, FOREIGN, true, sp, false, false);
      }
    }
    if (weight > maxWeight) return { elements, depth: deepest, weight, chainWeight };
  }
  return { elements, depth: deepest, weight, chainWeight };
}
