import { TestBed } from '@angular/core/testing';
import type { AttachmentRef } from '@domain/browser/files';
import { delay } from '../../../../platform/timers';
import { Card, type CardLabels } from './card';

const LABELS: CardLabels = {
  heading: 'Build status',
  note: 'Card from Ana.',
  show: 'Show',
  hide: 'Hide',
  always: 'Always show cards from Ana',
  loading: 'Getting the card…',
  tooLarge: 'Too large.',
  notText: 'Not text.',
  tooHeavy: 'Too heavy.',
  unavailable: 'Could not be shown.',
  moved: 'Stopped when the page moved.',
  frameTitle: 'Build status, card from Ana',
};

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for browser condition');
    await delay(25);
  }
}

/** Mounts a card whose attachment is a real blob: URL holding `html`, as the app holds a received file. */
function mount(html: string, inputs: Record<string, unknown> = {}) {
  const blob = new Blob([html], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const ref: AttachmentRef = { id: 'a1', name: 'card.html', type: 'text/plain', size: blob.size, sha256: 'd'.repeat(64) };
  const fixture = TestBed.createComponent(Card);
  fixture.componentRef.setInput('attachment', ref);
  fixture.componentRef.setInput('url', url);
  fixture.componentRef.setInput('labels', LABELS);
  for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
  document.body.appendChild(fixture.nativeElement as HTMLElement);
  fixture.autoDetectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const probes: Record<string, unknown>[] = [];
  const onMessage = (event: MessageEvent): void => {
    const data = event.data as Record<string, unknown> | null;
    if (data && typeof data['probe'] === 'string' && event.source === el.querySelector('iframe')?.contentWindow) probes.push(data);
  };
  window.addEventListener('message', onMessage);
  return {
    el,
    probes,
    frame: () => el.querySelector('iframe'),
    show: () => {
      [...el.querySelectorAll('button')].find(b => b.textContent.trim() === 'Show')?.click();
    },
    done: () => {
      window.removeEventListener('message', onMessage);
      URL.revokeObjectURL(url);
      fixture.destroy();
      el.remove();
    },
  };
}

const REPORT = `function report(probe, extra){ parent.postMessage(Object.assign({ probe: probe }, extra || {}), '*'); }`;

describe('Card in a real browser', () => {
  it('previews compact dashboard tables in the same sandbox after Show', async () => {
    const cells = '<td><div><div><small>Active</small><small>Today</small></div></div></td>'.repeat(2);
    const table = '<table>' + ('<tr>' + cells + '</tr>').repeat(5) + '</table>';
    const t = mount(`<main><section><div><div>${table}</div></div></section></main>` +
      `<script>${REPORT} report('cells', { count: document.querySelectorAll('td').length });</script>`);
    try {
      expect(t.frame()).toBeNull();
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'cells' && p['count'] === 10));
      expect(t.frame()?.getAttribute('sandbox')).toBe('allow-scripts');
    } finally {
      t.done();
    }
  });

  it('runs nothing before Show: no frame exists and the card script has not run', async () => {
    const t = mount(`<script>${REPORT} report('ran');</script>`);
    try {
      await delay(400);
      expect(t.frame()).toBeNull();
      expect(t.probes).toEqual([]);
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'ran'));
      expect(t.frame()?.getAttribute('sandbox')).toBe('allow-scripts');
    } finally {
      t.done();
    }
  });

  it('has its requests refused by the policy and the sandbox: fetch, XHR, beacon, image, popup, form post, top window', async () => {
    const t = mount(`<form id="f" method="post" action="https://example.invalid/form"><input name="a" value="1"></form>
<script>
${REPORT}
var blocked = [];
document.addEventListener('securitypolicyviolation', function (e) { blocked.push(e.effectiveDirective + ' ' + e.blockedURI); });
var results = {};
fetch('https://example.invalid/fetch').then(function () { results.fetch = 'ok'; }, function () { results.fetch = 'refused'; }).then(function () {
  return new Promise(function (resolve) {
    var x = new XMLHttpRequest();
    x.onload = function () { results.xhr = 'ok'; resolve(); };
    x.onerror = function () { results.xhr = 'refused'; resolve(); };
    try { x.open('GET', 'https://example.invalid/xhr'); x.send(); } catch (e) { results.xhr = 'refused'; resolve(); }
  });
}).then(function () {
  // sendBeacon answers true even when the policy stops it, so the browser's own report is what counts below.
  try { navigator.sendBeacon('https://example.invalid/beacon', 'x'); } catch (e) {}
  return new Promise(function (resolve) {
    var img = new Image();
    img.onload = function () { results.image = 'ok'; resolve(); };
    img.onerror = function () { results.image = 'refused'; resolve(); };
    img.src = 'https://example.invalid/pixel.png';
  });
}).then(function () {
  var opened = null;
  try { opened = window.open('https://example.invalid/popup'); } catch (e) { opened = null; }
  results.popup = opened ? 'ok' : 'refused';
  try { top.location.href = 'https://example.invalid/top'; results.top = 'ok'; } catch (e) { results.top = 'refused'; }
  try { results.storage = typeof localStorage.length === 'number' ? 'ok' : 'refused'; } catch (e) { results.storage = 'refused'; }
  try { results.cookie = document.cookie === '' ? 'empty' : 'has'; } catch (e) { results.cookie = 'refused'; }
  try { results.parent = String(parent.document.title).length >= 0 ? 'ok' : 'refused'; } catch (e) { results.parent = 'refused'; }
  try { document.getElementById('f').submit(); } catch (e) {}
  setTimeout(function () { report('results', { results: results, blocked: blocked }); }, 300);
});
</script>`);
    try {
      const here = location.href;
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'results'), 10_000);
      const report = t.probes.find(p => p['probe'] === 'results') as { results: Record<string, string>; blocked: string[] };
      expect(report.results).toEqual({
        fetch: 'refused',
        xhr: 'refused',
        image: 'refused',
        popup: 'refused',
        top: 'refused',
        storage: 'refused',
        cookie: 'refused',
        parent: 'refused',
      });
      const stopped = (directive: string, path: string) => report.blocked.some(b => b.startsWith(directive + ' ') && b.includes(path));
      expect(stopped('connect-src', '/fetch')).toBe(true);
      expect(stopped('connect-src', '/xhr')).toBe(true);
      expect(stopped('connect-src', '/beacon')).toBe(true);
      expect(stopped('img-src', '/pixel.png')).toBe(true);
      expect(location.href).toBe(here);
      // The sandbox stops the form post before the policy is asked, so there is no report for it: the proof is that
      // the frame never loaded another document, which would have taken the card down.
      expect(t.frame()).not.toBeNull();
      expect(t.el.textContent).not.toContain('Could not be shown.');
    } finally {
      t.done();
    }
  });

  it('takes the card down when it navigates its own frame away', async () => {
    const t = mount(`<script>${REPORT} report('ran'); setTimeout(function () { location.href = '/artifact-frame?elsewhere'; }, 150);</script>`);
    try {
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'ran'));
      await waitFor(() => t.frame() === null);
      expect(t.el.textContent).toContain('Could not be shown.');
      // It stays down: there is no Show to bring it back.
      expect([...t.el.querySelectorAll('button')].map(b => b.textContent.trim())).toEqual([]);
    } finally {
      t.done();
    }
  });

  it("keeps the port out of the card's reach: a card that replaces postMessage never gets hold of it", async () => {
    const t = mount(
      `<script>${REPORT}
var real = MessagePort.prototype.postMessage, taken = null;
MessagePort.prototype.postMessage = function (m) { taken = this; return real.apply(this, arguments); };
report('ran');
setTimeout(function () {
  document.body.style.height = '500px';
  setTimeout(function () {
    report(taken ? 'port-taken' : 'port-safe');
    if (taken) for (var i = 0; i < 5000; i++) real.call(taken, { type: 'height', px: 100 + (i % 800) });
  }, 400);
}, 100);
</script>`
    );
    try {
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'port-taken' || p['probe'] === 'port-safe'));
      // The card's own script took the port method before this card could replace it.
      expect(t.probes.some(p => p['probe'] === 'port-safe')).toBe(true);
      expect(t.frame()).not.toBeNull();
    } finally {
      t.done();
    }
  });

  it("keeps the port out of the card's reach when the card puts a getter on a message's data", async () => {
    const t = mount(
      `<script>${REPORT}
var real = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data').get, taken = null, read = 0;
Object.defineProperty(MessageEvent.prototype, 'data', {
  configurable: true,
  get: function () {
    read++;
    if (this.currentTarget instanceof MessagePort) taken = this.currentTarget;
    return real.call(this);
  },
});
report('ran');
setTimeout(function () {
  report(taken ? 'port-taken' : 'port-safe', { read: read, theme: document.documentElement.style.colorScheme });
}, 600);
</script>`
    );
    try {
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'port-taken' || p['probe'] === 'port-safe'));
      // The theme reached the card, read through the getter its own script took before this card ran.
      const result = t.probes.find(p => p['probe'] === 'port-taken' || p['probe'] === 'port-safe');
      expect(result?.['probe']).toBe('port-safe');
      expect(result?.['theme']).toBe('light');
    } finally {
      t.done();
    }
  });

  it("keeps the port out of the card's reach when the card hooks what applying a theme touches", async () => {
    const t = mount(
      `<script>${REPORT}
var taken = null, hooked = 0;
function look() {
  hooked++;
  var e = window.event;
  if (e && e.currentTarget instanceof MessagePort) taken = e.currentTarget;
}
var setProperty = CSSStyleDeclaration.prototype.setProperty;
CSSStyleDeclaration.prototype.setProperty = function () { look(); return setProperty.apply(this, arguments); };
var root = Object.getOwnPropertyDescriptor(Document.prototype, 'documentElement').get;
Object.defineProperty(Document.prototype, 'documentElement', { configurable: true, get: function () { look(); return root.call(this); } });
report('ran');
setTimeout(function () {
  report(taken ? 'port-taken' : 'port-safe', { hooked: hooked, theme: root.call(document).style.colorScheme });
}, 600);
</script>`
    );
    try {
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'port-taken' || p['probe'] === 'port-safe'));
      const result = t.probes.find(p => p['probe'] === 'port-taken' || p['probe'] === 'port-safe');
      // The hooks ran (the theme was applied through them), but never while the port's message was being handled.
      expect(result?.['hooked']).toBeGreaterThan(0);
      expect(result?.['probe']).toBe('port-safe');
      expect(result?.['theme']).toBe('light');
    } finally {
      t.done();
    }
  });

  it("keeps the port out of the card's reach when the card replaces call, apply and bind", async () => {
    const t = mount(
      `<script>${REPORT}
var taken = null;
['call', 'apply', 'bind'].forEach(function (name) {
  var real = Function.prototype[name];
  Function.prototype[name] = function () {
    if (this instanceof MessagePort || arguments[0] instanceof MessagePort) taken = arguments[0] || this;
    return Reflect.apply(real, this, arguments);
  };
});
report('ran');
setTimeout(function () {
  document.body.style.height = '520px';
  setTimeout(function () {
    report(taken ? 'port-taken' : 'port-safe');
    if (taken) taken.postMessage({ type: 'height', px: 777 });
  }, 400);
}, 100);
</script>`
    );
    try {
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'port-taken' || p['probe'] === 'port-safe'));
      // Sending looks nothing up after the card's code has run, so replacing these hands the card nothing.
      expect(t.probes.some(p => p['probe'] === 'port-safe')).toBe(true);
      expect(t.frame()).not.toBeNull();
    } finally {
      t.done();
    }
  });

  it('follows its content in height within the limits, with the theme variables set', async () => {
    const t = mount(`<div id="box" class="ui-card" style="height:300px">x</div><script>
${REPORT}
var runs = 0; runs++;
setTimeout(function () { document.getElementById('box').style.height = '2000px'; }, 400);
setInterval(function () { report('state', { bg: getComputedStyle(document.documentElement).getPropertyValue('--ui-bg').trim(), runs: runs }); }, 100);
</script>`);
    try {
      t.show();
      await waitFor(() => (t.frame()?.getBoundingClientRect().height ?? 0) >= 300 && (t.frame()?.getBoundingClientRect().height ?? 0) < 900);
      await waitFor(() => t.frame()?.getBoundingClientRect().height === 900);
      const first = t.probes.find(p => p['probe'] === 'state') as { bg: string };
      expect(first.bg).not.toBe('');
    } finally {
      t.done();
    }
  });

  it('gives a plain Preview no theme layer', async () => {
    const t = mount(
      `<p class="ui-card">x</p><script>${REPORT} report('style', { bg: getComputedStyle(document.documentElement).getPropertyValue('--ui-bg').trim(), border: getComputedStyle(document.querySelector('p')).borderTopWidth });</script>`,
      { themed: false, offerAlways: false, frame: 'bleed' }
    );
    try {
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'style'));
      expect(t.probes.find(p => p['probe'] === 'style')).toMatchObject({ bg: '', border: '0px' });
    } finally {
      t.done();
    }
  });

  it('blocks history.pushState without a click and takes the card down (#436)', async () => {
    const lenBefore = history.length;
    const t = mount(`<script>
${REPORT}
report('ran');
setTimeout(function () {
  for (var i = 0; i < 25; i++) {
    try { history.pushState({ i: i }, ''); } catch (e) {}
  }
}, 50);
</script>`);
    try {
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'ran'));
      await waitFor(() => t.frame() === null);
      expect(t.el.textContent).toContain('Could not be shown.');
      expect(history.length).toBe(lenBefore);
    } finally {
      t.done();
    }
  });

  it('takes the card down on location.hash changes without a click (#436)', async () => {
    const t = mount(`<script>
${REPORT}
report('ran');
setTimeout(function () {
  for (var i = 0; i < 10; i++) location.hash = '#h' + i;
}, 50);
</script>`);
    try {
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'ran'));
      await waitFor(() => t.frame() === null);
      expect(t.el.textContent).toContain('Could not be shown.');
    } finally {
      t.done();
    }
  });

  it('blocks script-clicked hash links without adding history entries and takes the card down (#436)', async () => {
    const lenBefore = history.length;
    const t = mount(`<a id="h" href="#jump">jump</a><script>
${REPORT}
report('ran');
setTimeout(function () { document.getElementById('h').click(); }, 50);
</script>`);
    try {
      t.show();
      await waitFor(() => t.probes.some(p => p['probe'] === 'ran'));
      await waitFor(() => t.frame() === null);
      expect(t.el.textContent).toContain('Could not be shown.');
      expect(history.length).toBe(lenBefore);
    } finally {
      t.done();
    }
  });
});
