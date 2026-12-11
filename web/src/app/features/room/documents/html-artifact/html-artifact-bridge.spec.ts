import { FakeRoomVfs } from '../../../../data-plane/fake-room-vfs';
import { delay } from '../../../../platform/timers';
import {
  HtmlArtifactBridge,
  canAutoContinueArtifact,
  createRoomVfsArtifactProvider,
  extractSignedArtifactAuthors,
  generateBridgeNonce,
  isListPrefixInArtifactScope,
  isPathInArtifactScope,
  resolveArtifactScope,
  validateArtifactPrefix,
  type ArtifactRuntimeError,
  type HtmlArtifactVfsProvider,
  type VfsRevisionAttribution,
} from './html-artifact-bridge';
import {
  DEFAULT_ARTIFACT_THEME_VARS,
  HTML_ARTIFACT_BRIDGE_CHANNEL,
  buildArtifactBootstrapScript,
} from './html-artifact-csp';

const ROOM = '11111111-1111-4111-8111-111111111111';

interface MockPortPair {
  readonly childPort: MessagePort;
  readonly received: unknown[];
  readonly sendToParent: (data: unknown) => void;
  readonly close: () => void;
}

function connectMockHandshake(
  bridge: HtmlArtifactBridge,
  sourceWindow: Window,
  opts?: { readonly origin?: string; readonly nonce?: string; readonly channel?: string },
): MockPortPair {
  const ch = new MessageChannel();
  const received: unknown[] = [];
  ch.port1.onmessage = ev => {
    received.push(ev.data);
  };
  ch.port1.start();

  window.dispatchEvent(
    new MessageEvent('message', {
      source: sourceWindow,
      origin: opts?.origin ?? 'null',
      data: {
        channel: opts?.channel ?? HTML_ARTIFACT_BRIDGE_CHANNEL,
        type: 'init',
        nonce: opts?.nonce ?? bridge.initNonce,
      },
      ports: [ch.port2],
    }),
  );

  return {
    childPort: ch.port1,
    received,
    sendToParent(data: unknown): void {
      ch.port1.postMessage(data);
    },
    close(): void {
      ch.port1.close();
      ch.port2.close();
    },
  };
}

async function flushMacrotask(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>(resolve => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.close();
        ch.port2.close();
        resolve();
      };
      ch.port2.postMessage(0);
    });
  }
}

describe('HtmlArtifactBridge', () => {
  it('generates distinct 256-bit hex handshake nonces via crypto.getRandomValues', () => {
    const a = generateBridgeNonce();
    const b = generateBridgeNonce();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it('evaluates fail-closed signed op-DAG revision approval and extracts deduplicated signed authors (B1 + N3)', () => {
    const alice = 'member-alice';
    const mallory = 'member-mallory';

    // 1. Self-only op-DAG delta -> auto-continues.
    const selfDelta: VfsRevisionAttribution = {
      rev: 'r2',
      sinceRev: 'r1',
      complete: true,
      authorMemberIds: [alice],
      hasCommitForRev: true,
    };
    expect(
      canAutoContinueArtifact({
        approvedRevision: 'r1',
        currentRevision: 'r2',
        approvedHtml: '<p>1</p>',
        currentHtml: '<p>2</p>',
        selfMemberId: alice,
        attribution: selfDelta,
      }),
    ).toBe(true);

    // 2. Nit 3: Missing revision with unchanged HTML stays running; changed HTML with missing revision fails closed.
    expect(
      canAutoContinueArtifact({
        approvedRevision: null,
        currentRevision: null,
        approvedHtml: '<p>1</p>',
        currentHtml: '<p>1</p>',
        selfMemberId: alice,
        attribution: null,
      }),
    ).toBe(true);
    expect(
      canAutoContinueArtifact({
        approvedRevision: null,
        currentRevision: null,
        approvedHtml: '<p>1</p>',
        currentHtml: '<p>2</p>',
        selfMemberId: alice,
        attribution: null,
      }),
    ).toBe(false);

    // 3. Same revision with changed HTML -> FAIL CLOSED.
    expect(
      canAutoContinueArtifact({
        approvedRevision: 'r1',
        currentRevision: 'r1',
        approvedHtml: '<p>1</p>',
        currentHtml: '<p>2</p>',
        selfMemberId: alice,
        attribution: { rev: 'r1', sinceRev: 'r1', complete: true, authorMemberIds: [], hasCommitForRev: true },
      }),
    ).toBe(false);

    // 4. Stale attribution (rev still at r1) or wrong sinceRev or incomplete history -> FAIL CLOSED.
    expect(
      canAutoContinueArtifact({
        approvedRevision: 'r1',
        currentRevision: 'r2',
        approvedHtml: '<p>1</p>',
        currentHtml: '<p>2</p>',
        selfMemberId: alice,
        attribution: { rev: 'r1', complete: true, authorMemberIds: [alice], hasCommitForRev: true },
      }),
    ).toBe(false);
    expect(
      canAutoContinueArtifact({
        approvedRevision: 'r1',
        currentRevision: 'r2',
        approvedHtml: '<p>1</p>',
        currentHtml: '<p>2</p>',
        selfMemberId: alice,
        attribution: { rev: 'r2', sinceRev: 'r0', complete: true, authorMemberIds: [alice], hasCommitForRev: true },
      }),
    ).toBe(false);
    expect(
      canAutoContinueArtifact({
        approvedRevision: 'r1',
        currentRevision: 'r2',
        approvedHtml: '<p>1</p>',
        currentHtml: '<p>2</p>',
        selfMemberId: alice,
        attribution: { rev: 'r2', sinceRev: 'r1', complete: false, authorMemberIds: [alice], hasCommitForRev: true },
      }),
    ).toBe(false);

    // 5. Op-DAG delta containing Mallory's op (even commitless or Lamport-1 under Alice's save) -> FAIL CLOSED.
    const mergedWithMallory: VfsRevisionAttribution = {
      rev: 'r3',
      sinceRev: 'r1',
      complete: true,
      authorMemberIds: [alice, mallory],
      hasCommitForRev: true,
    };
    expect(
      canAutoContinueArtifact({
        approvedRevision: 'r1',
        currentRevision: 'r3',
        approvedHtml: '<p>1</p>',
        currentHtml: '<p>3</p>',
        selfMemberId: alice,
        attribution: mergedWithMallory,
      }),
    ).toBe(false);

    // 6. Missing selfMemberId or attribution -> FAIL CLOSED.
    expect(
      canAutoContinueArtifact({
        approvedRevision: 'r1',
        currentRevision: 'r2',
        approvedHtml: '<p>1</p>',
        currentHtml: '<p>2</p>',
        selfMemberId: null,
        attribution: selfDelta,
      }),
    ).toBe(false);

    // 7. Signed authors preserve newest-applied order and deduplicate.
    expect(
      extractSignedArtifactAuthors({
        rev: 'r3',
        complete: true,
        authorMemberIds: [alice, mallory, alice, ''],
        hasCommitForRev: false,
      }),
    ).toEqual([alice, mallory]);
  });

  it('enforces exact case-sensitive folder scope and self-only scope for root artifacts', () => {
    const folderScope = resolveArtifactScope('Notes/report.html');
    expect(folderScope).toMatchObject({ kind: 'folder', folder: 'Notes', displayPrefix: 'Notes/' });
    expect(isPathInArtifactScope('Notes/metrics.json', folderScope)).toBe(true);
    expect(isPathInArtifactScope('Notes/sub/data.json', folderScope)).toBe(true);
    expect(isPathInArtifactScope('notes/secret.md', folderScope)).toBe(false);
    expect(isPathInArtifactScope('NOTES/secret.md', folderScope)).toBe(false);
    expect(isPathInArtifactScope('Notes-private/secret.md', folderScope)).toBe(false);
    expect(isListPrefixInArtifactScope(undefined, folderScope)).toBe(true);
    expect(isListPrefixInArtifactScope('Notes', folderScope)).toBe(true);
    expect(isListPrefixInArtifactScope('Notes/sub', folderScope)).toBe(true);
    expect(isListPrefixInArtifactScope('notes', folderScope)).toBe(false);
    expect(isListPrefixInArtifactScope('NOTES', folderScope)).toBe(false);

    const rootScope = resolveArtifactScope('index.html');
    expect(rootScope).toMatchObject({ kind: 'self-only', path: 'index.html', displayPrefix: null });
    expect(isPathInArtifactScope('index.html', rootScope)).toBe(true);
    expect(isPathInArtifactScope('Index.html', rootScope)).toBe(false);
    expect(isPathInArtifactScope('sibling.json', rootScope)).toBe(false);
    expect(isPathInArtifactScope('notes/secret.md', rootScope)).toBe(false);

    expect(resolveArtifactScope('')).toEqual({ kind: 'none', displayPrefix: null });
  });

  it('refuses case-folded VFS engine lookups when the resolved document path is in a different-cased folder (S2)', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'notes/secret.md', 'ALICE-PRIVATE');
    await vfs.write(ROOM, 'Notes/report.html', '<p>report</p>');
    await vfs.write(ROOM, 'Notes/ok.json', '{"ok":1}');

    const targetWin = {} as unknown as Window;
    const bridge = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'Notes/report.html',
      provider: createRoomVfsArtifactProvider(vfs, ROOM),
    });
    bridge.attach(targetWin);
    const port = connectMockHandshake(bridge, targetWin);

    // Asking for `Notes/secret.md` passes pre-check, but FakeRoomVfs resolves it case-insensitively
    // to `notes/secret.md` -> post-read exact-case scope check MUST deny it!
    port.sendToParent({ type: 'request', id: 1, op: 'vfs.read', path: 'Notes/secret.md' });
    port.sendToParent({ type: 'request', id: 2, op: 'vfs.read', path: 'notes/secret.md' });
    port.sendToParent({ type: 'request', id: 3, op: 'vfs.read', path: 'Notes/ok.json' });
    port.sendToParent({ type: 'request', id: 4, op: 'vfs.list' });
    await flushMacrotask(5);

    const byId = new Map(
      port.received.map(m => {
        const r = m as { id: number; ok: boolean; result?: unknown; error?: { code: string } };
        return [r.id, r] as const;
      }),
    );

    expect(byId.get(1)).toMatchObject({ ok: false, error: { code: 'VFS_SCOPE_DENIED' } });
    expect(byId.get(2)).toMatchObject({ ok: false, error: { code: 'VFS_SCOPE_DENIED' } });
    expect(byId.get(3)).toMatchObject({ ok: true, result: { path: 'Notes/ok.json', content: '{"ok":1}' } });
    expect((byId.get(4)?.result as Array<{ path: string }>).map(e => e.path)).toEqual([
      'Notes/ok.json',
      'Notes/report.html',
    ]);

    port.close();
    bridge.destroy();
  });

  it('authenticates the one-time MessagePort init strictly, burns the nonce, and never posts to iframe.contentWindow', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'dash/metrics.json', '{"ok":true}');
    const provider = createRoomVfsArtifactProvider(vfs, ROOM);

    const windowPosts: unknown[] = [];
    const targetWin = { postMessage: (d: unknown) => windowPosts.push(d) } as unknown as Window;
    const impostorWin = { postMessage: () => undefined } as unknown as Window;

    const bridge = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dash/index.html',
      provider,
    });
    bridge.attach(targetWin);

    vfs.remoteWrite(ROOM, 'dash/metrics.json', '{"ok":2}');
    bridge.notifyThemeChange('dark', DEFAULT_ARTIFACT_THEME_VARS.dark);
    expect(windowPosts).toHaveLength(0);

    const p1 = connectMockHandshake(bridge, impostorWin);
    expect(bridge.isConnected()).toBe(false);
    p1.close();

    const p2 = connectMockHandshake(bridge, targetWin, { origin: 'https://evil.example' });
    expect(bridge.isConnected()).toBe(false);
    p2.close();

    const p3 = connectMockHandshake(bridge, targetWin, { nonce: '0'.repeat(64) });
    expect(bridge.isConnected()).toBe(false);
    p3.close();

    const valid = connectMockHandshake(bridge, targetWin);
    expect(bridge.isConnected()).toBe(true);

    // Second init attempt with same valid source + nonce is ignored (nonce burned!).
    const hijack = connectMockHandshake(bridge, targetWin);
    hijack.sendToParent({ type: 'request', id: 1, op: 'vfs.read', path: 'dash/metrics.json' });

    valid.sendToParent({ type: 'request', id: 2, op: 'vfs.read', path: 'dash/metrics.json' });
    await flushMacrotask(4);

    expect(hijack.received).toHaveLength(0);
    expect(valid.received).toContainEqual(expect.objectContaining({ type: 'theme-change', theme: 'dark' }));
    expect(valid.received).toContainEqual(
      expect.objectContaining({
        type: 'response',
        id: 2,
        ok: true,
        result: expect.objectContaining({ path: 'dash/metrics.json', content: '{"ok":2}' }),
      }),
    );
    expect(windowPosts).toHaveLength(0);

    valid.close();
    hijack.close();
    bridge.destroy();
  });

  it('tears down on second load, unloading signal, OR unanswered post-load ping (forged loaded alone does not confirm) (S1 + S4)', async () => {
    const targetWin = {} as unknown as Window;

    // 1. Answering the post-load `ping` with matching `pong` stays alive; second load tears down immediately.
    let nav1 = 0;
    const b1 = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dash/index.html',
      provider: null,
      loadConfirmTimeoutMs: 40,
      onNavigatedAway: () => nav1++,
    });
    b1.attach(targetWin);
    const port1 = connectMockHandshake(b1, targetWin);
    b1.notifyFrameLoad();
    await flushMacrotask();
    const pingMsg = port1.received.find(
      (m): m is { type: 'ping'; id: string } => (m as { type?: string }).type === 'ping',
    );
    expect(pingMsg?.id).toBeTruthy();
    port1.sendToParent({ type: 'pong', id: pingMsg!.id });
    await delay(70);
    expect(b1.isConnected()).toBe(true);
    expect(nav1).toBe(0);

    b1.notifyFrameLoad();
    expect(b1.isConnected()).toBe(false);
    expect(nav1).toBe(1);
    port1.close();

    // 2. First load with forged pre-load `loaded` and NO matching `pong` (even after responsive retry ping) tears down automatically!
    let nav2 = 0;
    const b2 = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dash/index.html',
      provider: null,
      loadConfirmTimeoutMs: 25,
      onNavigatedAway: () => nav2++,
    });
    b2.attach(targetWin);
    const port2 = connectMockHandshake(b2, targetWin);
    port2.sendToParent({ type: 'loaded' });
    await flushMacrotask();
    b2.notifyFrameLoad();
    await delay(110);
    expect(b2.isConnected()).toBe(false);
    expect(nav2).toBe(1);
    const pingsSent = port2.received.filter(m => (m as { type?: string }).type === 'ping');
    expect(pingsSent.length).toBe(2);
    port2.close();

    // 2b. R4-S2: Missing the 1st ping (e.g. parent blocked) but answering the fresh responsive retry ping keeps the bridge alive!
    let nav2b = 0;
    const b2b = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dash/index.html',
      provider: null,
      loadConfirmTimeoutMs: 30,
      onNavigatedAway: () => nav2b++,
    });
    b2b.attach(targetWin);
    const port2b = connectMockHandshake(b2b, targetWin);
    b2b.notifyFrameLoad();
    await delay(45);
    const retryPing = [...port2b.received]
      .reverse()
      .find((m): m is { type: 'ping'; id: string } => (m as { type?: string }).type === 'ping');
    expect(retryPing?.id).toBeTruthy();
    port2b.sendToParent({ type: 'pong', id: retryPing!.id });
    await delay(60);
    expect(b2b.isConnected()).toBe(true);
    expect(nav2b).toBe(0);
    b2b.destroy();
    port2b.close();

    // 3. Unloading signal tears down immediately.
    let nav3 = 0;
    const b3 = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dash/index.html',
      provider: null,
      onNavigatedAway: () => nav3++,
    });
    b3.attach(targetWin);
    const port3 = connectMockHandshake(b3, targetWin);
    port3.sendToParent({ type: 'unloading' });
    await flushMacrotask();
    expect(b3.isConnected()).toBe(false);
    expect(nav3).toBe(1);
    port3.close();
  });

  it('defends against DoS: caches room listings, checks byte budget before reading, rejects every over-limit request (no silent drop), rejects huge paths in O(1), and cuts off floods (S3 + S4)', async () => {
    let clock = 10_000;
    let listCalls = 0;
    let readCalls = 0;
    const changeRef: { emit: ((paths: readonly string[]) => void) | null } = { emit: null };

    const provider: HtmlArtifactVfsProvider = {
      async list() {
        listCalls++;
        return [
          { path: 'dash/small.txt', rev: 'r1', size: 10 },
          { path: 'dash/med.txt', rev: 'r1', size: 50 },
          { path: 'dash/huge.txt', rev: 'r1', size: 200 },
        ];
      },
      async read(path) {
        readCalls++;
        if (path === 'dash/huge.txt') return { path, content: 'x'.repeat(200), rev: 'r1' };
        if (path === 'dash/med.txt') return { path, content: 'y'.repeat(50), rev: 'r1' };
        return { path, content: '0123456789', rev: 'r1' };
      },
      subscribe(listener) {
        changeRef.emit = listener;
        return () => {
          changeRef.emit = null;
        };
      },
    };

    let abused = 0;
    const targetWin = {} as unknown as Window;
    const bridge = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dash/index.html',
      provider,
      maxRequestsPerSecond: 10,
      maxResponseBytes: 64,
      maxBytesPerSecond: 80,
      maxUnknownMessagesPerSecond: 3,
      maxPortMessagesPerSecond: 40,
      now: () => clock,
      onAbuseStopped: () => abused++,
    });
    bridge.attach(targetWin);
    const port = connectMockHandshake(bridge, targetWin);

    // 1. Multiple list calls reuse cached room listing (only 1 provider.list call!).
    port.sendToParent({ type: 'request', id: 1, op: 'vfs.list' });
    port.sendToParent({ type: 'request', id: 2, op: 'vfs.list' });
    port.sendToParent({ type: 'request', id: 3, op: 'vfs.list' });
    await flushMacrotask(4);
    expect(listCalls).toBe(1);

    // VFS change invalidates cache so next list refreshes once.
    changeRef.emit?.(['dash/small.txt']);
    clock += 1001;
    port.sendToParent({ type: 'request', id: 4, op: 'vfs.list' });
    await flushMacrotask(4);
    expect(listCalls).toBe(2);

    // 2. Huge doc (> maxResponseBytes) & over-byte-budget read refused BEFORE calling provider.read()!
    clock += 1001;
    port.sendToParent({ type: 'request', id: 5, op: 'vfs.read', path: 'dash/huge.txt' });
    port.sendToParent({ type: 'request', id: 6, op: 'vfs.read', path: 'dash/med.txt' });
    port.sendToParent({ type: 'request', id: 7, op: 'vfs.read', path: 'dash/med.txt' });
    await flushMacrotask(4);

    // Only id 6 called provider.read(); id 5 (huge) & id 7 (over 80B/s budget) were refused pre-read!
    expect(readCalls).toBe(1);
    const byId = new Map(
      port.received
        .filter((m): m is { type: 'response'; id: number; ok: boolean; error?: { code: string } } => (m as { type?: string }).type === 'response')
        .map(m => [m.id, m] as const),
    );
    expect(byId.get(5)).toMatchObject({ ok: false, error: { code: 'VFS_LIMIT_EXCEEDED' } });
    expect(byId.get(6)?.ok).toBe(true);
    expect(byId.get(7)).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });

    // 3. Oversized 4M-char path is rejected immediately in O(1) without calling provider.
    clock += 1001;
    const readCallsBeforeHugePath = readCalls;
    port.sendToParent({ type: 'request', id: 8, op: 'vfs.read', path: 'a'.repeat(4_000_000) });
    await flushMacrotask(4);
    expect(readCalls).toBe(readCallsBeforeHugePath);
    expect(
      port.received.some(m => (m as { id?: number; error?: { code?: string } }).id === 8 && (m as { error?: { code?: string } }).error?.code === 'VFS_INVALID_PATH'),
    ).toBe(true);

    // 3b. Every over-limit request gets an explicit RATE_LIMITED error (never silently dropped).
    clock += 1001;
    for (let i = 100; i < 115; i++) {
      port.sendToParent({ type: 'request', id: i, op: 'vfs.list' });
    }
    await flushMacrotask(5);
    const rateLimitedReplies = port.received.filter(
      m =>
        (m as { type?: string; id?: number; error?: { code?: string } }).type === 'response' &&
        ((m as { id?: number }).id ?? 0) >= 100 &&
        (m as { error?: { code?: string } }).error?.code === 'RATE_LIMITED',
    );
    expect(rateLimitedReplies.length).toBe(15);

    // 4. Flooding unknown message types immediately cuts off the port & triggers onAbuseStopped.
    for (let i = 0; i < 5; i++) {
      port.sendToParent({ type: 'zzz' });
    }
    await flushMacrotask(4);
    expect(bridge.isConnected()).toBe(false);
    expect(abused).toBe(1);
    expect(validateArtifactPrefix('a'.repeat(1000))).toMatchObject({ ok: false });

    port.close();
  });

  it('supports end-to-end read, readJson, list, scoped onChange, theme sync, #anchor interception, and untrusted Escape rejection via the real bootstrap shim', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'dashboards/live/stats.json', JSON.stringify({ users: 42, healthy: true }));
    await vfs.write(ROOM, 'dashboards/live/sub/readme.md', '# Hi');
    await vfs.write(ROOM, 'notes/secret.md', 'OUT_OF_SCOPE');

    const runtimeErrors: ArtifactRuntimeError[] = [];
    let escapeCount = 0;
    const bridge = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dashboards/live/index.html',
      provider: createRoomVfsArtifactProvider(vfs, ROOM),
      onRuntimeError: err => runtimeErrors.push(err),
      onEscapeKey: () => {
        escapeCount++;
      },
    });

    const iframeEl = document.createElement('iframe');
    document.body.appendChild(iframeEl);
    const iframeWin = iframeEl.contentWindow!;
    const iframeDoc = iframeEl.contentDocument!;
    const parentWin = iframeWin.parent;
    const origParentPost = parentWin.postMessage.bind(parentWin);

    (iframeWin as unknown as Record<string, unknown>)['MessageChannel'] = MessageChannel;
    Object.defineProperty(parentWin, 'postMessage', {
      configurable: true,
      value: (data: unknown, _targetOrigin?: string, transfer?: Transferable[]) => {
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              data,
              origin: 'null',
              source: iframeWin,
              ports: (transfer ?? []) as MessagePort[],
            }),
          );
        });
      },
    });

    try {
      bridge.attach(iframeWin);

      const scriptTag = buildArtifactBootstrapScript({
        initNonce: bridge.initNonce,
        documentPath: 'dashboards/live/index.html',
        scopePrefix: bridge.scope.displayPrefix,
        theme: 'light',
      });
      const jsBody = scriptTag.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
      const scriptEl = iframeDoc.createElement('script');
      scriptEl.setAttribute('data-mr-artifact-bridge', '');
      scriptEl.textContent = jsBody;
      iframeDoc.head.appendChild(scriptEl);

      expect(iframeDoc.querySelector('script[data-mr-artifact-bridge]')).toBeNull();
      await flushMacrotask();
      expect(bridge.isConnected()).toBe(true);

      const api = (iframeWin as unknown as Record<string, unknown>)['meshrooms'] as {
        readonly documentPath: string;
        readonly scopePrefix: string | null;
        readonly theme: 'light' | 'dark';
        onThemeChange(cb: (theme: 'light' | 'dark') => void): () => void;
        readonly vfs: {
          read(path: string): Promise<{ path: string; content: string; rev: string }>;
          readJson(path: string): Promise<unknown>;
          list(prefix?: string): Promise<Array<{ path: string; rev?: string; size?: number }>>;
          onChange(cb: (ev: { paths: string[] }) => void): () => void;
        };
      };

      expect(api.documentPath).toBe('dashboards/live/index.html');
      expect(api.scopePrefix).toBe('dashboards/live/');
      expect(await api.vfs.readJson('dashboards/live/stats.json')).toEqual({ users: 42, healthy: true });
      await expect(api.vfs.read('notes/secret.md')).rejects.toMatchObject({ code: 'VFS_SCOPE_DENIED' });

      // Live VFS onChange filters out-of-scope paths.
      const changes: string[][] = [];
      const unsub = api.vfs.onChange(ev => changes.push(ev.paths));
      vfs.remoteWrite(ROOM, 'notes/secret.md', 'HIDDEN');
      vfs.remoteWrite(ROOM, 'dashboards/live/stats.json', JSON.stringify({ users: 99 }));
      await flushMacrotask();
      expect(changes).toEqual([['dashboards/live/stats.json']]);
      unsub();

      // Theme sync over MessagePort.
      bridge.notifyThemeChange('dark', DEFAULT_ARTIFACT_THEME_VARS.dark);
      await flushMacrotask();
      expect(api.theme).toBe('dark');
      expect(iframeDoc.documentElement.style.colorScheme).toBe('dark');

      // Nit 1: Same-document #fragment anchor click is intercepted (preventDefault + scrollIntoView).
      const targetEl = iframeDoc.createElement('h2');
      targetEl.id = 'sec-2';
      let scrolled = false;
      targetEl.scrollIntoView = () => {
        scrolled = true;
      };
      const linkEl = iframeDoc.createElement('a');
      linkEl.setAttribute('href', '#sec-2');
      iframeDoc.body.append(linkEl, targetEl);
      const clickEv = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      linkEl.dispatchEvent(clickEv);
      expect(clickEv.defaultPrevented).toBe(true);
      expect(scrolled).toBe(true);

      // Nit 5: Synthetic (untrusted) Escape keydown inside iframe MUST NOT spoof Escape.
      iframeWin.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushMacrotask();
      expect(escapeCount).toBe(0);

      // Runtime error forwarding.
      iframeWin.dispatchEvent(new ErrorEvent('error', { message: 'Boom', lineno: 3, colno: 1 }));
      await flushMacrotask();
      expect(runtimeErrors).toHaveLength(1);
      expect(runtimeErrors[0]).toMatchObject({ message: 'Boom', line: 3, column: 1 });

      bridge.destroy();
    } finally {
      Object.defineProperty(parentWin, 'postMessage', { configurable: true, value: origParentPost });
      iframeEl.remove();
    }
  });

  it('delivers srcdoc once via /artifact-frame host-ready handshake, ignores pre-render loads, and burns host-ready after first use', async () => {
    const targetWin = {} as unknown as Window;
    const otherWin = {} as unknown as Window;
    let navCount = 0;

    const bridge = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dash/report.html',
      provider: null,
      srcdoc: '<!DOCTYPE html><html><head></head><body>Hi</body></html>',
      onNavigatedAway: () => navCount++,
    });
    bridge.attach(targetWin);

    // Pre-render load events (about:blank and /artifact-frame shell load) must be ignored.
    bridge.notifyFrameLoad();
    bridge.notifyFrameLoad();
    expect(navCount).toBe(0);

    // Wrong source or non-opaque origin host-ready must be ignored.
    const forgedCh = new MessageChannel();
    const forgedMsgs: unknown[] = [];
    forgedCh.port1.onmessage = ev => forgedMsgs.push(ev.data);
    forgedCh.port1.start();
    window.dispatchEvent(
      new MessageEvent('message', {
        source: otherWin,
        origin: 'null',
        data: { channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' },
        ports: [forgedCh.port2],
      }),
    );
    window.dispatchEvent(
      new MessageEvent('message', {
        source: targetWin,
        origin: 'https://evil.example',
        data: { channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' },
        ports: [forgedCh.port2],
      }),
    );
    await flushMacrotask();
    expect(forgedMsgs).toHaveLength(0);
    forgedCh.port1.close();
    forgedCh.port2.close();

    // Legitimate host-ready receives `{ type: 'render', srcdoc }` once and transitions to awaiting-init.
    const hostCh = new MessageChannel();
    const hostMsgs: unknown[] = [];
    hostCh.port1.onmessage = ev => hostMsgs.push(ev.data);
    hostCh.port1.start();
    window.dispatchEvent(
      new MessageEvent('message', {
        source: targetWin,
        origin: 'null',
        data: { channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' },
        ports: [hostCh.port2],
      }),
    );
    await flushMacrotask();
    expect(hostMsgs).toEqual([
      { type: 'render', srcdoc: '<!DOCTYPE html><html><head></head><body>Hi</body></html>' },
    ]);

    // A second host-ready is ignored after srcdoc was already delivered.
    const replayCh = new MessageChannel();
    const replayMsgs: unknown[] = [];
    replayCh.port1.onmessage = ev => replayMsgs.push(ev.data);
    replayCh.port1.start();
    window.dispatchEvent(
      new MessageEvent('message', {
        source: targetWin,
        origin: 'null',
        data: { channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' },
        ports: [replayCh.port2],
      }),
    );
    await flushMacrotask();
    expect(replayMsgs).toHaveLength(0);
    replayCh.port1.close();
    replayCh.port2.close();
    hostCh.port1.close();
    hostCh.port2.close();

    // Now the artifact's init handshake completes normally.
    const port = connectMockHandshake(bridge, targetWin);
    expect(bridge.isConnected()).toBe(true);
    port.close();
    bridge.destroy();
  });

  it('reports host unavailable when /artifact-frame loads without sending host-ready or fires error, and cancels timeout once host-ready arrives', async () => {
    const targetWin = {} as unknown as Window;
    let unavailable = 0;
    let navigated = 0;

    // 1. Iframe loads (e.g. HTTP 404/502) and never sends host-ready -> fires onHostUnavailable after timeout.
    const timedOut = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dash/report.html',
      provider: null,
      srcdoc: '<!DOCTYPE html><html><head></head><body>Hi</body></html>',
      hostReadyTimeoutMs: 25,
      onNavigatedAway: () => navigated++,
      onHostUnavailable: () => unavailable++,
    });
    timedOut.attach(targetWin);
    timedOut.notifyFrameLoad();
    await delay(65);
    expect(unavailable).toBe(1);
    expect(navigated).toBe(0);
    expect(timedOut.isConnected()).toBe(false);

    // 2. Iframe error event while awaiting host -> fails immediately via onHostUnavailable.
    const errored = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dash/report.html',
      provider: null,
      srcdoc: '<!DOCTYPE html><html><head></head><body>Hi</body></html>',
      hostReadyTimeoutMs: 500,
      onHostUnavailable: () => unavailable++,
    });
    errored.attach(targetWin);
    errored.notifyFrameError();
    expect(unavailable).toBe(2);

    // 3. Legitimate host-ready before timeout cancels the timer permanently.
    const healthy = new HtmlArtifactBridge({
      hostWindow: window,
      documentPath: 'dash/report.html',
      provider: null,
      srcdoc: '<!DOCTYPE html><html><head></head><body>Hi</body></html>',
      hostReadyTimeoutMs: 30,
      onHostUnavailable: () => unavailable++,
    });
    healthy.attach(targetWin);
    healthy.notifyFrameLoad();
    const hostCh = new MessageChannel();
    window.dispatchEvent(
      new MessageEvent('message', {
        source: targetWin,
        origin: 'null',
        data: { channel: HTML_ARTIFACT_BRIDGE_CHANNEL, type: 'host-ready' },
        ports: [hostCh.port2],
      }),
    );
    await delay(65);
    expect(unavailable).toBe(2);
    hostCh.port1.close();
    hostCh.port2.close();
    healthy.destroy();
  });

  it('locks History.prototype and tears down immediately on history tampering, beforeunload, hashchange, and untrusted external link clicks (#415)', async () => {
    const cases: readonly {
      readonly name: string;
      readonly trigger: (iframeWin: Window, iframeDoc: Document) => void;
    }[] = [
      {
        name: 'history.go(-2)',
        trigger: win => {
          win.history.go(-2);
        },
      },
      {
        name: 'history.back()',
        trigger: win => {
          win.history.back();
        },
      },
      {
        name: 'history.forward()',
        trigger: win => {
          win.history.forward();
        },
      },
      {
        name: 'history.pushState()',
        trigger: win => {
          win.history.pushState({ x: 1 }, '');
        },
      },
      {
        name: 'beforeunload (Firefox blocked navigation)',
        trigger: win => {
          win.dispatchEvent(new Event('beforeunload'));
        },
      },
      {
        name: 'hashchange (scripted location.hash mutation)',
        trigger: win => {
          win.dispatchEvent(new Event('hashchange'));
        },
      },
      {
        name: 'untrusted programmatic click on non-fragment link',
        trigger: (_win, doc) => {
          const a = doc.createElement('a');
          a.setAttribute('href', 'https://evil.example/leak');
          doc.body.appendChild(a);
          const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
          a.dispatchEvent(ev);
          expect(ev.defaultPrevented).toBe(true);
        },
      },
    ];

    for (const c of cases) {
      const iframeEl = document.createElement('iframe');
      document.body.appendChild(iframeEl);
      const iframeWin = iframeEl.contentWindow!;
      const iframeDoc = iframeEl.contentDocument!;
      (iframeWin as unknown as { MessageChannel: typeof MessageChannel }).MessageChannel = MessageChannel;

      let navCount = 0;
      const bridge = new HtmlArtifactBridge({
        hostWindow: window,
        documentPath: 'dashboards/live/index.html',
        provider: null,
        onNavigatedAway: () => navCount++,
      });
      bridge.attach(iframeWin);

      const parentWin = iframeWin.parent;
      const origParentPost = parentWin.postMessage.bind(parentWin);
      Object.defineProperty(parentWin, 'postMessage', {
        configurable: true,
        value: (data: unknown, _targetOrigin: string, transfer?: Transferable[]) => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: iframeWin,
              origin: 'null',
              data,
              ports: (transfer ?? []) as MessagePort[],
            }),
          );
        },
      });

      try {
        const scriptHtml = buildArtifactBootstrapScript({
          initNonce: bridge.initNonce,
          documentPath: 'dashboards/live/index.html',
          scopePrefix: 'dashboards/live/',
          theme: 'light',
        });
        const scriptBody = scriptHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
        const scriptEl = iframeDoc.createElement('script');
        scriptEl.textContent = scriptBody;
        iframeDoc.head.appendChild(scriptEl);
        await flushMacrotask();
        expect(bridge.isConnected(), c.name).toBe(true);

        // History.prototype methods are locked non-writable / non-configurable.
        const desc = Object.getOwnPropertyDescriptor(
          (iframeWin as unknown as { History: { prototype: History } }).History.prototype,
          'go',
        );
        expect(desc?.writable, c.name).toBe(false);
        expect(desc?.configurable, c.name).toBe(false);

        c.trigger(iframeWin, iframeDoc);
        await flushMacrotask();
        expect(navCount, c.name).toBe(1);
        expect(bridge.isConnected(), c.name).toBe(false);
      } finally {
        Object.defineProperty(parentWin, 'postMessage', { configurable: true, value: origParentPost });
        bridge.destroy();
        iframeEl.remove();
      }
    }
  });
});
