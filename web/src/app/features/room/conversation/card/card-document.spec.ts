import { HTML_ARTIFACT_CSP, HTML_ARTIFACT_FIXED_HEAD_PREFIX } from '../../documents/html-artifact/html-artifact-csp';
import {
  CARD_UI_CLASSES,
  CARD_UI_RULES,
  CARD_UI_VAR_NAMES,
  DEFAULT_CARD_UI_VARS,
  buildCardBootstrapScript,
  buildCardDocument,
  makeCardNonce,
  resolveCardUiVars,
} from './card-document';

const NONCE = 'a'.repeat(48);

describe('card document', () => {
  it('starts with the fixed head, so nothing the author writes comes before the policy', () => {
    const html = '<meta http-equiv="Content-Security-Policy" content="default-src *"><p>hi</p>';
    const doc = buildCardDocument({ html, nonce: NONCE, frame: 'card', themed: true, theme: 'light' });
    expect(doc.startsWith(HTML_ARTIFACT_FIXED_HEAD_PREFIX)).toBe(true);
    expect(doc.indexOf(HTML_ARTIFACT_CSP)).toBeLessThan(doc.indexOf(html));
    expect(doc.endsWith(`<body data-frame="card">${html}</body></html>`)).toBe(true);
  });

  it('carries the fifteen variables with a value each, in both themes', () => {
    expect(CARD_UI_VAR_NAMES).toHaveLength(15);
    for (const theme of ['light', 'dark'] as const) {
      const doc = buildCardDocument({ html: '', nonce: NONCE, frame: 'card', themed: true, theme });
      for (const name of CARD_UI_VAR_NAMES) expect(doc).toContain(`${name}:${DEFAULT_CARD_UI_VARS[theme][name]}`);
      expect(doc).toContain(`color-scheme:${theme}`);
    }
  });

  it('styles each of the sixteen classes and no other ui- class', () => {
    expect(CARD_UI_CLASSES).toHaveLength(16);
    const styled = new Set([...CARD_UI_RULES.matchAll(/\.(ui-[a-z0-9-]+)/g)].map(match => match[1]));
    expect([...styled].sort()).toEqual([...CARD_UI_CLASSES].sort());
  });

  it('leaves the theme layer out of a plain Preview', () => {
    const doc = buildCardDocument({ html: '<p>x</p>', nonce: NONCE, frame: 'bleed', themed: false, theme: 'dark' });
    expect(doc).not.toContain('--ui-bg');
    expect(doc).not.toContain('.ui-card');
    expect(doc).toContain('<body data-frame="bleed">');
  });

  it('takes a colour from the app only when it is a plain colour, and never a radius or a font', () => {
    const vars = resolveCardUiVars('light', {
      '--ui-accent': ' #123456 ',
      '--ui-bg': 'red;} body{display:none',
      '--ui-ink': 'url(https://example.com/x)',
      '--ui-radius': '99px',
      '--ui-font': 'Comic Sans MS',
    });
    expect(vars['--ui-accent']).toBe('#123456');
    expect(vars['--ui-bg']).toBe(DEFAULT_CARD_UI_VARS.light['--ui-bg']);
    expect(vars['--ui-ink']).toBe(DEFAULT_CARD_UI_VARS.light['--ui-ink']);
    expect(vars['--ui-radius']).toBe(DEFAULT_CARD_UI_VARS.light['--ui-radius']);
    expect(vars['--ui-font']).toBe(DEFAULT_CARD_UI_VARS.light['--ui-font']);
  });

  it('cannot be closed early by the nonce or by a variable', () => {
    const doc = buildCardDocument({
      html: '',
      nonce: '</script><script>alert(1)//' + NONCE,
      frame: 'card',
      themed: true,
      theme: 'light',
    });
    expect(doc.match(/<script/g)).toHaveLength(1);
  });

  it('refuses a short nonce and makes long random ones', () => {
    expect(() => buildCardDocument({ html: '', nonce: 'short', frame: 'card', themed: true, theme: 'light' })).toThrow();
    const a = makeCardNonce();
    expect(a).toMatch(/^[0-9a-f]{48}$/);
    expect(makeCardNonce()).not.toBe(a);
  });

  it('binds the port before any of the card\'s code, and looks nothing up again to send', () => {
    const script = buildCardBootstrapScript({ nonce: 'a'.repeat(48), themed: true });
    expect(script).toContain('MessagePort.prototype.postMessage.bind(port)');
    // A send goes through the bound function alone: no `.call`, `.apply` or `postMessage` lookup a card could replace.
    const send = /function send\(m\)\{([^}]*)\}/.exec(script)?.[1] ?? '';
    expect(send).toBe('try{post(m);');
    expect(script).not.toContain('post.call');
    expect(script).not.toContain('port.postMessage');
  });

  it('reads a message only through the data getter it took before the card ran', () => {
    const script = buildCardBootstrapScript({ nonce: 'a'.repeat(48), themed: true });
    expect(script).toContain("Object.getOwnPropertyDescriptor(MessageEvent.prototype,'data')");
    expect(script).not.toContain('ev.data');
    // Nothing but the data is read while the port's message is handled: the theme waits for a timer.
    const handler = /port\.onmessage=function\(ev\)\{(.*?)\};/.exec(script)?.[1] ?? '';
    expect(handler).toContain('later(');
    expect(handler).not.toMatch(/document|style|setProperty|queue\(/);
  });

  it('locks down History navigation methods and watches hashchange, beforeunload, and script clicks (#436)', () => {
    const script = buildCardBootstrapScript({ nonce: 'a'.repeat(48), themed: true });
    expect(script).toContain("lock('pushState','history')");
    expect(script).toContain("lock('back','nav')");
    expect(script).toContain("lock('forward','nav')");
    expect(script).toContain("lock('go','nav')");
    expect(script).toContain("addEventListener('hashchange'");
    expect(script).toContain("addEventListener('beforeunload'");
    expect(script).toContain("addEventListener('click'");
  });
});
