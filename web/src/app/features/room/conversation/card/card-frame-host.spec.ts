import { delay } from '../../../../platform/timers';
import { HTML_ARTIFACT_BRIDGE_CHANNEL } from '../../documents/html-artifact/html-artifact-csp';
import { CARD_CHANNEL, DEFAULT_CARD_UI_VARS } from './card-document';
import { CardFrameHost } from './card-frame-host';

const NONCE = 'b'.repeat(48);
const settle = () => delay(20);

function setup(timeoutMs = 10_000) {
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  const target = frame.contentWindow as Window;
  const heights: number[] = [];
  let ready = 0;
  let failed = 0;
  const host = new CardFrameHost({
    window,
    srcdoc: '<!DOCTYPE html><p>card</p>',
    nonce: NONCE,
    timeoutMs,
    onHeight: px => heights.push(px),
    onReady: () => ready++,
    onFailed: () => failed++,
  });
  host.attach(target);
  const post = (data: unknown, port?: MessagePort, source: Window | null = target, origin = 'null') => {
    window.dispatchEvent(new MessageEvent('message', { data, source, origin, ports: port ? [port] : [] }));
  };
  return { host, frame, target, heights, post, counts: () => ({ ready, failed }) };
}

describe('card frame host', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('hands the document over once, then reads height and ready from the card port only', async () => {
    const t = setup();
    const loader = new MessageChannel();
    const got: unknown[] = [];
    loader.port1.onmessage = e => got.push(e.data);
    t.post({ channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' }, loader.port2);
    await settle();
    expect(got).toEqual([{ type: 'render', srcdoc: '<!DOCTYPE html><p>card</p>' }]);

    const card = new MessageChannel();
    t.post({ channel: CARD_CHANNEL, type: 'init', nonce: NONCE }, card.port2);
    card.port1.postMessage({ type: 'ready' });
    card.port1.postMessage({ type: 'height', px: 321 });
    await settle();
    expect(t.heights).toEqual([321]);
    expect(t.counts()).toEqual({ ready: 1, failed: 0 });
    t.host.destroy();
  });

  it('closes the port at the first message that is not one of the two a card sends', async () => {
    const strange: unknown[] = [
      { type: 'height', px: 'tall' },
      { type: 'vfs.read', path: '/x' },
      { type: 'height', px: 300, more: 'x'.repeat(1000) },
      { type: 'ready', px: 1 },
      'ready',
      [{ type: 'ready' }],
      null,
    ];
    for (const message of strange) {
      const t = setup();
      t.post({ channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' }, new MessageChannel().port2);
      const card = new MessageChannel();
      t.post({ channel: CARD_CHANNEL, type: 'init', nonce: NONCE }, card.port2);
      card.port1.postMessage(message);
      card.port1.postMessage({ type: 'height', px: 444 });
      await settle();
      expect(t.counts().failed, JSON.stringify(message)).toBe(1);
      expect(t.heights, JSON.stringify(message)).toEqual([]);
    }
  });

  it('ignores a handshake from another window, from a real origin, or with the wrong nonce', async () => {
    const t = setup();
    const loader = new MessageChannel();
    const got: unknown[] = [];
    loader.port1.onmessage = e => got.push(e.data);
    t.post({ channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' }, loader.port2, window);
    t.post({ channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' }, loader.port2, t.target, 'https://example.com');
    t.post({ channel: CARD_CHANNEL, type: 'init', nonce: NONCE }, loader.port2);
    await settle();
    expect(got).toEqual([]);

    t.post({ channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' }, loader.port2);
    const wrong = new MessageChannel();
    t.post({ channel: CARD_CHANNEL, type: 'init', nonce: 'c'.repeat(48) }, wrong.port2);
    wrong.port1.postMessage({ type: 'height', px: 500 });
    await settle();
    expect(t.heights).toEqual([]);
    t.host.destroy();
  });

  it('takes one card port and no second one', async () => {
    const t = setup();
    t.post({ channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' }, new MessageChannel().port2);
    const first = new MessageChannel();
    const second = new MessageChannel();
    t.post({ channel: CARD_CHANNEL, type: 'init', nonce: NONCE }, first.port2);
    t.post({ channel: CARD_CHANNEL, type: 'init', nonce: NONCE }, second.port2);
    second.port1.postMessage({ type: 'height', px: 700 });
    first.port1.postMessage({ type: 'height', px: 100 });
    await settle();
    expect(t.heights).toEqual([100]);
    t.host.destroy();
  });

  it('closes the port and fails the card when the port is flooded', async () => {
    const t = setup();
    t.post({ channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' }, new MessageChannel().port2);
    const card = new MessageChannel();
    t.post({ channel: CARD_CHANNEL, type: 'init', nonce: NONCE }, card.port2);
    for (let i = 0; i < 200; i++) card.port1.postMessage({ type: 'height', px: 100 + i });
    await settle();
    expect(t.heights.length).toBeLessThanOrEqual(60);
    expect(t.counts().failed).toBe(1);
    card.port1.postMessage({ type: 'height', px: 999 });
    await settle();
    expect(t.heights).not.toContain(999);
  });

  it('sends the theme once the card port is there, and nothing after it is destroyed', async () => {
    const t = setup();
    t.host.setTheme('dark', DEFAULT_CARD_UI_VARS.dark);
    t.post({ channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' }, new MessageChannel().port2);
    const card = new MessageChannel();
    const got: { type?: string; theme?: string }[] = [];
    card.port1.onmessage = e => got.push(e.data as { type?: string; theme?: string });
    t.post({ channel: CARD_CHANNEL, type: 'init', nonce: NONCE }, card.port2);
    await settle();
    expect(got.map(m => [m.type, m.theme])).toEqual([['theme', 'dark']]);
    t.host.destroy();
    t.host.setTheme('light', DEFAULT_CARD_UI_VARS.light);
    await settle();
    expect(got).toHaveLength(1);
  });

  it('fails when the frame never asks for its document', async () => {
    const t = setup(30);
    await delay(80);
    expect(t.counts().failed).toBe(1);
  });

  it('fails when the frame fires error after delivery, and ignores error before delivery (#436)', () => {
    const t = setup();
    t.host.notifyError();
    expect(t.counts().failed).toBe(0);
    t.post({ channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' }, new MessageChannel().port2);
    t.host.notifyError();
    expect(t.counts().failed).toBe(1);
  });

  it('closes the port and fails the card when the bootstrap reports nav or history (#436)', async () => {
    for (const type of ['nav', 'history'] as const) {
      const t = setup();
      t.post({ channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' }, new MessageChannel().port2);
      const card = new MessageChannel();
      t.post({ channel: CARD_CHANNEL, type: 'init', nonce: NONCE }, card.port2);
      card.port1.postMessage({ type });
      card.port1.postMessage({ type: 'height', px: 444 });
      await settle();
      expect(t.counts().failed, type).toBe(1);
      expect(t.heights, type).toEqual([]);
    }
  });
});
