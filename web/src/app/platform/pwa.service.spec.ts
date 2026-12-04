import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import {
  PWA_CONFIG,
  PWA_PERSISTENCE,
  PwaService,
  UPDATE_CHECK_INTERVAL_MS,
  type BeforeInstallPromptEvent,
  type PwaConfig,
  type PwaPersistence,
} from './pwa.service';

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<EventListener>>();

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(event: Event): void {
    for (const listener of this.listeners.get(event.type) ?? []) {
      listener(event);
    }
  }
}

class FakeServiceWorker extends FakeEventTarget {
  state: ServiceWorkerState = 'installing';
  readonly postMessage = vi.fn();
}

class FakeRegistration extends FakeEventTarget {
  installing: FakeServiceWorker | null = null;
  waiting: FakeServiceWorker | null = null;
  readonly update = vi.fn(async () => undefined);
}

class FakeServiceWorkerContainer extends FakeEventTarget {
  controller: object | null = {};
  readonly register = vi.fn(async () => this.registration);
  constructor(readonly registration = new FakeRegistration()) {
    super();
  }
}

function createFakeEnvironment(options: {
  userAgent?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  standaloneMedia?: boolean;
  wcoMedia?: boolean;
  withServiceWorker?: boolean;
  isSecureContext?: boolean;
  isLocalMeta?: boolean;
} = {}) {
  const winTarget = new FakeEventTarget();
  const docTarget = new FakeEventTarget();
  const sw = options.withServiceWorker === false ? undefined : new FakeServiceWorkerContainer();
  const reload = vi.fn();
  const mediaListeners = new Map<string, FakeEventTarget>();

  const matchMedia = vi.fn((query: string) => {
    const target = new FakeEventTarget();
    mediaListeners.set(query, target);
    const matches =
      (query === '(display-mode: standalone)' && Boolean(options.standaloneMedia)) ||
      (query === '(display-mode: window-controls-overlay)' && Boolean(options.wcoMedia));
    return {
      matches,
      media: query,
      addEventListener: (t: string, l: EventListener) => target.addEventListener(t, l),
      removeEventListener: (t: string, l: EventListener) => target.removeEventListener(t, l),
    };
  });

  const fakeWin = {
    isSecureContext: options.isSecureContext ?? true,
    navigator: {
      userAgent: options.userAgent ?? 'Mozilla/5.0 (Linux; Android 14) Chrome/126.0 Mobile Safari/537.36',
      maxTouchPoints: options.maxTouchPoints ?? 0,
      standalone: options.standalone,
      ...(sw ? { serviceWorker: sw } : {}),
    },
    location: { reload },
    matchMedia,
    addEventListener: (t: string, l: EventListener) => winTarget.addEventListener(t, l),
    removeEventListener: (t: string, l: EventListener) => winTarget.removeEventListener(t, l),
  };

  let visibilityState: DocumentVisibilityState = 'visible';
  const fakeDoc = {
    defaultView: fakeWin,
    get visibilityState() {
      return visibilityState;
    },
    set visibilityState(next: DocumentVisibilityState) {
      visibilityState = next;
    },
    querySelector: (selector: string) =>
      options.isLocalMeta && selector === 'meta[name="meshrooms-source"][content="local"]'
        ? ({} as Element)
        : null,
    addEventListener: (t: string, l: EventListener) => docTarget.addEventListener(t, l),
    removeEventListener: (t: string, l: EventListener) => docTarget.removeEventListener(t, l),
  };

  return {
    fakeDoc,
    fakeWin,
    winTarget,
    docTarget,
    sw,
    reload,
    mediaListeners,
  };
}

function setupService(options: {
  env?: ReturnType<typeof createFakeEnvironment>;
  config?: PwaConfig;
  persistence?: PwaPersistence;
} = {}) {
  const env = options.env ?? createFakeEnvironment();
  TestBed.configureTestingModule({
    providers: [
      PwaService,
      { provide: DOCUMENT, useValue: env.fakeDoc },
      ...(options.config ? [{ provide: PWA_CONFIG, useValue: options.config }] : []),
      ...(options.persistence ? [{ provide: PWA_PERSISTENCE, useValue: options.persistence }] : []),
    ],
  });
  const service = TestBed.inject(PwaService);
  return { service, env };
}

describe('PwaService', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('never crashes when navigator.serviceWorker is absent or document has no defaultView', () => {
    const env = createFakeEnvironment({ withServiceWorker: false });
    const { service } = setupService({ env, config: { registerServiceWorker: true } });

    expect(service.isStandalone()).toBe(false);
    expect(service.canInstall()).toBe(false);
    expect(service.updateAvailable()).toBe(false);
    expect(() => service.applyUpdate()).not.toThrow();
    expect(env.reload).toHaveBeenCalledTimes(1);

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [PwaService, { provide: DOCUMENT, useValue: { defaultView: null } }],
    });
    const ssrService = TestBed.inject(PwaService);
    expect(ssrService.isStandalone()).toBe(false);
    expect(ssrService.canInstall()).toBe(false);
    expect(ssrService.isIosInstallHint()).toBe(false);
  });

  it('registers /sw.js with scope / and detects waiting and newly installed updates', async () => {
    const env = createFakeEnvironment();
    env.sw!.registration.waiting = new FakeServiceWorker();
    const { service } = setupService({ env, config: { registerServiceWorker: true } });

    await Promise.resolve();
    await Promise.resolve();

    expect(env.sw!.register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
    expect(service.updateAvailable()).toBe(true);

    // Newly found worker transitioning to installed
    TestBed.resetTestingModule();
    const env2 = createFakeEnvironment();
    const { service: service2 } = setupService({ env: env2, config: { registerServiceWorker: true } });
    await Promise.resolve();
    await Promise.resolve();

    expect(service2.updateAvailable()).toBe(false);
    const installing = new FakeServiceWorker();
    env2.sw!.registration.installing = installing;
    env2.sw!.registration.dispatch(new Event('updatefound'));
    expect(service2.updateAvailable()).toBe(false);

    installing.state = 'installed';
    installing.dispatch(new Event('statechange'));
    expect(service2.updateAvailable()).toBe(true);
  });

  it('throttles update checks on focus and visibilitychange to once per 30 minutes', async () => {
    let nowMs = 1_000_000;
    const env = createFakeEnvironment();
    setupService({
      env,
      config: {
        registerServiceWorker: true,
        updateCheckIntervalMs: UPDATE_CHECK_INTERVAL_MS,
        now: () => nowMs,
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    // Immediately after registration: throttled
    env.winTarget.dispatch(new Event('focus'));
    expect(env.sw!.registration.update).toHaveBeenCalledTimes(0);

    // Still inside 30 min window
    nowMs += UPDATE_CHECK_INTERVAL_MS - 1;
    env.fakeDoc.visibilityState = 'visible';
    env.docTarget.dispatch(new Event('visibilitychange'));
    expect(env.sw!.registration.update).toHaveBeenCalledTimes(0);

    // Hidden document does not trigger
    nowMs += 2;
    env.fakeDoc.visibilityState = 'hidden';
    env.docTarget.dispatch(new Event('visibilitychange'));
    expect(env.sw!.registration.update).toHaveBeenCalledTimes(0);

    // Visible past interval triggers once
    env.fakeDoc.visibilityState = 'visible';
    env.docTarget.dispatch(new Event('visibilitychange'));
    expect(env.sw!.registration.update).toHaveBeenCalledTimes(1);

    // Focus right after is throttled again
    env.winTarget.dispatch(new Event('focus'));
    expect(env.sw!.registration.update).toHaveBeenCalledTimes(1);
  });

  it('posts SKIP_WAITING on applyUpdate and reloads once controllerchange fires', async () => {
    const env = createFakeEnvironment();
    const waiting = new FakeServiceWorker();
    env.sw!.registration.waiting = waiting;
    const { service } = setupService({ env, config: { registerServiceWorker: true } });
    await Promise.resolve();
    await Promise.resolve();

    service.applyUpdate();
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(env.reload).not.toHaveBeenCalled();

    env.sw!.dispatch(new Event('controllerchange'));
    expect(env.reload).toHaveBeenCalledTimes(1);
  });

  it('captures beforeinstallprompt, handles prompt outcomes, and persists dismissal', async () => {
    let storedDismissed = false;
    const persistence: PwaPersistence = {
      readDismissed: () => storedDismissed,
      writeDismissed: value => {
        storedDismissed = value;
      },
    };
    const env = createFakeEnvironment();
    const { service } = setupService({ env, config: { registerServiceWorker: false }, persistence });

    expect(service.canInstall()).toBe(false);
    expect(service.canPromptInstall()).toBe(false);

    const promptMock = vi.fn(async () => undefined);
    const event = new Event('beforeinstallprompt', { cancelable: true }) as BeforeInstallPromptEvent & {
      prompt: () => Promise<void>;
      userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
    };
    Object.assign(event, {
      prompt: promptMock,
      userChoice: Promise.resolve({ outcome: 'dismissed' as const, platform: 'web' }),
    });

    env.winTarget.dispatch(event);
    expect(event.defaultPrevented).toBe(true);
    expect(service.canInstall()).toBe(true);
    expect(service.canPromptInstall()).toBe(true);

    // Dismiss hides inline install prompt while Settings can still prompt when captured
    service.dismissInstall();
    expect(storedDismissed).toBe(true);
    expect(service.installDismissed()).toBe(true);
    expect(service.canInstall()).toBe(false);
    expect(service.canPromptInstall()).toBe(true);

    const outcome = await service.promptInstall();
    expect(promptMock).toHaveBeenCalledTimes(1);
    expect(outcome).toBe('dismissed');
    expect(service.canPromptInstall()).toBe(false);

    // Accepted install marks standalone
    const acceptedEvent = new Event('beforeinstallprompt', { cancelable: true });
    Object.assign(acceptedEvent, {
      prompt: vi.fn(async () => undefined),
      userChoice: Promise.resolve({ outcome: 'accepted' as const, platform: 'web' }),
    });
    env.winTarget.dispatch(acceptedEvent);
    expect(await service.promptInstall()).toBe('accepted');
    expect(service.isStandalone()).toBe(true);
    expect(service.canInstall()).toBe(false);
  });

  it('detects standalone mode and iOS Safari non-standalone install hint', () => {
    // Standalone via display-mode media query
    const standaloneEnv = createFakeEnvironment({ standaloneMedia: true });
    const { service: standaloneSvc } = setupService({
      env: standaloneEnv,
      config: { registerServiceWorker: false },
    });
    expect(standaloneSvc.isStandalone()).toBe(true);
    expect(standaloneSvc.isIosInstallHint()).toBe(false);

    // iOS Safari non-standalone -> shows iOS hint
    TestBed.resetTestingModule();
    const iosSafariEnv = createFakeEnvironment({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      standalone: false,
    });
    const { service: iosSafariSvc } = setupService({
      env: iosSafariEnv,
      config: { registerServiceWorker: false },
    });
    expect(iosSafariSvc.isStandalone()).toBe(false);
    expect(iosSafariSvc.isIosInstallHint()).toBe(true);

    // iOS Safari already standalone -> hides iOS hint
    TestBed.resetTestingModule();
    const iosStandaloneEnv = createFakeEnvironment({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      standalone: true,
    });
    const { service: iosStandaloneSvc } = setupService({
      env: iosStandaloneEnv,
      config: { registerServiceWorker: false },
    });
    expect(iosStandaloneSvc.isStandalone()).toBe(true);
    expect(iosStandaloneSvc.isIosInstallHint()).toBe(false);

    // iOS Chrome -> not Safari hint
    TestBed.resetTestingModule();
    const iosChromeEnv = createFakeEnvironment({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.108 Mobile/15E148 Safari/604.1',
    });
    const { service: iosChromeSvc } = setupService({
      env: iosChromeEnv,
      config: { registerServiceWorker: false },
    });
    expect(iosChromeSvc.isIosInstallHint()).toBe(false);
  });
});
