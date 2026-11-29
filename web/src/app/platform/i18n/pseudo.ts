const ACCENT_MAP: Record<string, string> = {
  a: 'à', b: 'ƀ', c: 'ç', d: 'ð', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ',
  i: 'î', j: 'ĵ', k: 'ķ', l: 'ļ', m: 'ɱ', n: 'ñ', o: 'ô', p: 'þ',
  q: 'ǫ', r: 'ŕ', s: 'š', t: 'ţ', u: 'û', v: 'ṽ', w: 'ŵ', x: 'ẋ',
  y: 'ý', z: 'ž',
  A: 'À', B: 'Ɓ', C: 'Ç', D: 'Ð', E: 'É', F: 'Ƒ', G: 'Ĝ', H: 'Ĥ',
  I: 'Î', J: 'Ĵ', K: 'Ķ', L: 'Ļ', M: 'M', N: 'Ñ', O: 'Ô', P: 'Þ',
  Q: 'Ǫ', R: 'Ŕ', S: 'Š', T: 'Ţ', U: 'Û', V: 'Ṽ', W: 'Ŵ', X: 'Ẋ',
  Y: 'Ý', Z: 'Ž',
};

export function pseudoText(input: string): string {
  // Preserve {placeholders} and <tag> markup while accenting and expanding prose by ~40%.
  let result = '';
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '{' || ch === '<') {
      const close = ch === '{' ? '}' : '>';
      const end = input.indexOf(close, i + 1);
      if (end !== -1) {
        result += input.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    result += ACCENT_MAP[ch] ?? ch;
    i++;
  }
  const extraLen = Math.max(2, Math.ceil(input.length * 0.4));
  const pad = ' ~'.repeat(Math.ceil(extraLen / 2)).slice(0, extraLen);
  return `\u27e6${result}${pad}\u27e7`;
}

export function pseudoDictionary(dict: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(dict)) {
    if (typeof v === 'string') {
      out[k] = pseudoText(v);
    } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      out[k] = pseudoDictionary(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}
