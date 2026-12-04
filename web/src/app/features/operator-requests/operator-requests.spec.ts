import { Component, signal, type Provider } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { vi } from 'vitest';
import type {
  OperatorAuditEntry,
  OperatorRequestPacket,
  OperatorRequestRecord,
  OperatorRequestSnapshot,
  OperatorResponsePacket,
} from '@domain/browser/operator-requests';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import type { DataEvent, OperatorRequestsApi } from '../../data-plane/protocol.model';
import { Clock } from '../../platform/clock';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { OperatorAuditPref } from '../../state/prefs/operator-audit-pref';
import {
  OperatorRequestsStore,
  type OperatorRequestView,
} from '../../state/rooms/operator-requests-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { DIALOG_DATA, DIALOG_REF, DialogService } from '../../ui/dialog/dialog';
import { OperatorRequestDialog } from './operator-request-dialog';
import { OperatorRequestToast } from './operator-request-toast';
import { OperatorRequestsInboxDialog } from './operator-requests-inbox-dialog';

const ROOM_A = '11111111-1111-4111-8111-111111111111';
const ROOM_B = '22222222-2222-4222-8222-222222222222';
const AGENT_ID = '33333333-3333-4333-8333-333333333333';
const OPERATOR_ID = '44444444-4444-4444-8444-444444444444';
const AGENT_DEV = 'a'.repeat(64);
const OWN_DEV = 'b'.repeat(64);
const OTHER_DEV = 'c'.repeat(64);

function makeRequest(overrides: Partial<OperatorRequestPacket> = {}): OperatorRequestPacket {
  const now = Date.now();
  return {
    kind: 'operator-request',
    roomId: ROOM_A,
    requestId: overrides.requestId ?? '55555555-5555-4555-8555-555555555555',
    agentMemberId: AGENT_ID,
    agentDeviceId: AGENT_DEV,
    operatorId: OPERATOR_ID,
    requestKind: 'approval',
    risk: 'high',
    title: 'Approve production Nginx reload',
    summary: 'Reload nginx after updating routes.',
    command: 'sudo nginx -t && sudo systemctl reload nginx',
    options: [
      { id: 'approve', label: 'Approve', tone: 'primary' },
      { id: 'deny', label: 'Deny', tone: 'danger' },
    ],
    allowReply: true,
    at: now - 5_000,
    expiresAt: now + 10 * 60_000,
    signature: 'sig',
    ...overrides,
  };
}

function makeRecord(
  req: OperatorRequestPacket,
  overrides: Partial<OperatorRequestRecord> = {}
): OperatorRequestRecord {
  return {
    request: req,
    status: 'pending',
    receivedAt: req.at + 50,
    ...overrides,
  };
}

function createFakePlane() {
  let snapshot: OperatorRequestSnapshot = { pending: [], history: [] };
  let auditEntries: OperatorAuditEntry[] = [];
  const subListeners = new Set<(snap: OperatorRequestSnapshot) => void>();
  const eventListeners = new Set<(batch: readonly DataEvent[]) => void>();
  const respondCalls: Array<{ roomId: string; requestId: string; optionId: string | null; note?: string }> = [];
  let clearCalls = 0;

  const operatorRequests: OperatorRequestsApi = {
    snapshot: () => snapshot,
    subscribe: listener => {
      subListeners.add(listener);
      return () => {
        subListeners.delete(listener);
      };
    },
    respond: async (roomId, requestId, response) => {
      respondCalls.push({ roomId, requestId, optionId: response.optionId, note: response.note });
      const rec = snapshot.pending.find(r => r.request.requestId === requestId);
      const now = Date.now();
      const packet: OperatorResponsePacket = {
        kind: 'operator-response',
        roomId,
        requestId,
        agentDeviceId: rec?.request.agentDeviceId ?? AGENT_DEV,
        operatorId: rec?.request.operatorId ?? OPERATOR_ID,
        responderDeviceId: OWN_DEV,
        optionId: response.optionId,
        ...(response.note ? { note: response.note } : {}),
        at: now,
        signature: 'resp-sig',
      };
      if (rec) {
        const optLabel = rec.request.options.find(o => o.id === response.optionId)?.label;
        const settled: OperatorRequestRecord = {
          ...rec,
          status: 'answered',
          resolution: {
            status: 'answered',
            at: now,
            optionId: response.optionId,
            ...(optLabel ? { optionLabel: optLabel } : {}),
            ...(response.note ? { note: response.note } : {}),
            responderDeviceId: OWN_DEV,
          },
        };
        snapshot = {
          pending: snapshot.pending.filter(r => r.request.requestId !== requestId),
          history: [settled, ...snapshot.history],
        };
        auditEntries = [
          {
            requestId: rec.request.requestId,
            roomId: rec.request.roomId,
            roomTitle: 'Deploy ops',
            agentMemberId: rec.request.agentMemberId,
            agentName: 'OpsBot',
            agentDeviceId: rec.request.agentDeviceId,
            operatorId: rec.request.operatorId,
            requestKind: rec.request.requestKind,
            risk: rec.request.risk,
            title: rec.request.title,
            summary: rec.request.summary,
            command: rec.request.command,
            options: rec.request.options,
            allowReply: rec.request.allowReply,
            requestedAt: rec.request.at,
            expiresAt: rec.request.expiresAt,
            receivedAt: rec.receivedAt,
            status: 'answered',
            optionId: response.optionId,
            optionLabel: optLabel,
            note: response.note,
            responderDeviceId: OWN_DEV,
            resolvedAt: now,
          },
          ...auditEntries.filter(e => e.requestId !== requestId),
        ];
        for (const l of subListeners) l(snapshot);
      }
      return packet;
    },
    clearHistory: async () => {
      clearCalls++;
      snapshot = { pending: snapshot.pending, history: [] };
      auditEntries = [];
      for (const l of subListeners) l(snapshot);
    },
    auditLog: () => auditEntries,
    exportAuditJsonl: () => auditEntries.map(e => JSON.stringify(e)).join('\n') + (auditEntries.length ? '\n' : ''),
  };

  const plane: DataPlane = {
    isLocal: false,
    label: 'Meshrooms',
    start: async () => ({
      deviceId: OWN_DEV,
      recent: [
        { id: ROOM_A, title: 'Deploy ops' },
        { id: ROOM_B, title: 'Design review' },
      ],
      name: 'Bob',
    }),
    health: async () => ({}),
    roomInfo: async () => ({ title: 'Deploy ops' }),
    roomOrigin: () => 'http://localhost',
    open: async () => undefined,
    close: async () => undefined,
    leave: () => undefined,
    forget: async () => [],
    setView: () => undefined,
    page: async () => ({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
    command: async () => ({}),
    session: async () => undefined as never,
    avatars: { acquire: () => '', release: () => undefined },
    operatorRequests,
    livePort: async () => new MessageChannel().port1,
    setVisibility: () => undefined,
    events: listener => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
  };

  return {
    plane,
    respondCalls,
    getClearCalls: () => clearCalls,
    pushSnapshot(next: OperatorRequestSnapshot, nextAudit?: OperatorAuditEntry[]) {
      snapshot = next;
      if (nextAudit) auditEntries = nextAudit;
      for (const l of subListeners) l(next);
    },
    emitEvents(batch: readonly DataEvent[]) {
      for (const l of eventListeners) l(batch);
    },
  };
}

@Component({
  imports: [OperatorRequestToast],
  template: `
    <mr-operator-request-toast
      (review)="reviewed.push($event)"
      (openInbox)="inboxOpened = inboxOpened + 1"
    />
  `,
})
class ToastHost {
  readonly reviewed: OperatorRequestView[] = [];
  inboxOpened = 0;
}

describe('OperatorRequestsStore & UI components', () => {
  async function setup(fake = createFakePlane(), extraProviders: Provider[] = []) {
    const fakeNow = signal(Date.now());
    const fakeClock = {
      second: fakeNow.asReadonly(),
      minute: fakeNow.asReadonly(),
      acquireSecond: () => () => undefined,
      acquireMinute: () => () => undefined,
    };

    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: fake.plane },
        { provide: Clock, useValue: fakeClock },
        ...extraProviders,
      ],
    });

    TestBed.inject(OperatorAuditPref).clear(OWN_DEV);

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'requests']);
    const rooms = TestBed.inject(RoomsStore);
    await rooms.ensureStarted();
    const store = TestBed.inject(OperatorRequestsStore);
    store.registerRoomContext(ROOM_A, {
      title: 'Deploy ops',
      members: [
        { id: OPERATOR_ID, name: 'Bob', role: 'human' },
        { id: '99999999-9999-4999-8999-999999999999', name: 'Alice', role: 'human' },
        { id: AGENT_ID, name: 'OpsBot', role: 'agent', operatorId: OPERATOR_ID },
      ],
    });
    return { fake, store, rooms, fakeNow, i18n };
  }

  it('orders high-risk pending requests first, prunes expired entries on clock tick, and updates PWA app badge', async () => {
    const badgeCalls: Array<number | 'clear'> = [];
    const nav = navigator as Navigator & {
      setAppBadge?: (n?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    const hadSet = 'setAppBadge' in nav;
    const hadClear = 'clearAppBadge' in nav;
    const origSetDesc = Object.getOwnPropertyDescriptor(nav, 'setAppBadge');
    const origClearDesc = Object.getOwnPropertyDescriptor(nav, 'clearAppBadge');
    Object.defineProperty(nav, 'setAppBadge', {
      configurable: true,
      writable: true,
      value: async (n?: number) => {
        badgeCalls.push(n ?? 0);
      },
    });
    Object.defineProperty(nav, 'clearAppBadge', {
      configurable: true,
      writable: true,
      value: async () => {
        badgeCalls.push('clear');
      },
    });

    try {
      const { fake, store, fakeNow } = await setup();
      const now = fakeNow();
      const normalReq = makeRequest({
        requestId: '55555555-5555-4555-8555-000000000001',
        risk: 'normal',
        title: 'Run tests?',
        at: now - 1_000,
        expiresAt: now + 60_000,
      });
      const highReq = makeRequest({
        requestId: '55555555-5555-4555-8555-000000000002',
        risk: 'high',
        title: 'Reload production nginx',
        at: now - 5_000,
        expiresAt: now + 120_000,
      });

      fake.pushSnapshot({
        pending: [makeRecord(normalReq), makeRecord(highReq)],
        history: [],
      });
      TestBed.tick();

      expect(store.pendingCount()).toBe(2);
      expect(store.hasHighRiskPending()).toBe(true);
      expect(store.pending().map(p => p.requestId)).toEqual([highReq.requestId, normalReq.requestId]);
      expect(store.topPending()?.requestId).toBe(highReq.requestId);
      expect(badgeCalls.at(-1)).toBe(2);

      // Advance clock past normalReq expiry
      fakeNow.set(now + 65_000);
      TestBed.tick();
      expect(store.pendingCount()).toBe(1);
      expect(store.pending()[0].requestId).toBe(highReq.requestId);
      expect(badgeCalls.at(-1)).toBe(1);

      // Advance clock past highReq expiry -> clears badge
      fakeNow.set(now + 125_000);
      TestBed.tick();
      expect(store.pendingCount()).toBe(0);
      expect(badgeCalls.at(-1)).toBe('clear');
    } finally {
      if (origSetDesc) Object.defineProperty(nav, 'setAppBadge', origSetDesc);
      else if (!hadSet) Reflect.deleteProperty(nav, 'setAppBadge');
      if (origClearDesc) Object.defineProperty(nav, 'clearAppBadge', origClearDesc);
      else if (!hadClear) Reflect.deleteProperty(nav, 'clearAppBadge');
    }
  });

  it('persists private operator audit log locally on device, exports JSONL, and clears cleanly', async () => {
    const { fake, store } = await setup();
    const req = makeRequest({ requestId: '55555555-5555-4555-8555-000000000010' });
    fake.pushSnapshot({ pending: [makeRecord(req)], history: [] });

    await store.respond(ROOM_A, req.requestId, { optionId: 'approve', note: 'Verified config' });

    expect(fake.respondCalls).toEqual([
      { roomId: ROOM_A, requestId: req.requestId, optionId: 'approve', note: 'Verified config' },
    ]);
    expect(store.pendingCount()).toBe(0);
    expect(store.auditLog()).toHaveLength(1);
    expect(store.auditLog()[0].optionId).toBe('approve');
    expect(store.auditLog()[0].note).toBe('Verified config');

    // Persisted locally in OperatorAuditPref
    const pref = TestBed.inject(OperatorAuditPref);
    expect(pref.read(OWN_DEV)).toHaveLength(1);

    // JSONL export is valid NDJSON
    const jsonl = store.exportAuditJsonl();
    const lines = jsonl.trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as OperatorAuditEntry;
    expect(parsed.requestId).toBe(req.requestId);
    expect(parsed.optionLabel).toBe('Approve');

    // Clear removes from both plane and local device storage
    await store.clearAuditLog();
    expect(fake.getClearCalls()).toBe(1);
    expect(store.auditLog()).toHaveLength(0);
    expect(pref.read(OWN_DEV)).toHaveLength(0);
  });

  it('renders persistent high-alert toast and disappears instantly on multi-device resolution', async () => {
    const { fake, store } = await setup();
    const fixture = TestBed.createComponent(ToastHost);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-operator-request-toast]')).toBeNull();

    const req = makeRequest({ requestId: '55555555-5555-4555-8555-000000000020' });
    fake.pushSnapshot({ pending: [makeRecord(req)], history: [] });
    fixture.detectChanges();

    const toast = fixture.nativeElement.querySelector('[data-operator-request-toast]') as HTMLElement;
    expect(toast).not.toBeNull();
    expect(toast.textContent).toContain('Private · Only visible to you');
    expect(toast.textContent).toContain('High risk');
    expect(toast.textContent).toContain('OpsBot');
    expect(toast.textContent).toContain('Deploy ops');
    expect(toast.textContent).toContain(req.title);

    const reviewBtn = toast.querySelector('[data-operator-toast-review]') as HTMLButtonElement;
    reviewBtn.click();
    expect(fixture.componentInstance.reviewed).toHaveLength(1);
    expect(fixture.componentInstance.reviewed[0].requestId).toBe(req.requestId);

    // Multi-device resolution dismisses toast immediately
    fake.pushSnapshot({
      pending: [],
      history: [
        makeRecord(req, {
          status: 'answered',
          resolution: {
            status: 'answered',
            at: Date.now(),
            optionId: 'approve',
            optionLabel: 'Approve',
            responderDeviceId: OTHER_DEV,
          },
        }),
      ],
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-operator-request-toast]')).toBeNull();
    expect(store.pendingCount()).toBe(0);
  });

  it('submits response with reply note in OperatorRequestDialog and shows multi-device resolved state', async () => {
    const req = makeRequest({ requestId: '55555555-5555-4555-8555-000000000030' });
    const closed: Array<string | undefined> = [];
    const { fake } = await setup(createFakePlane(), [
      { provide: DIALOG_DATA, useValue: { requestId: req.requestId } },
      {
        provide: DIALOG_REF,
        useValue: {
          close: (v?: string) => closed.push(v),
          afterClosed: () => Promise.resolve(undefined),
        },
      },
    ]);
    fake.pushSnapshot({ pending: [makeRecord(req)], history: [] });

    const fixture = TestBed.createComponent(OperatorRequestDialog);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-operator-caution]')?.textContent).toContain('shared room');
    expect(el.querySelector('[data-operator-command]')?.textContent).toContain('nginx');

    const textarea = el.querySelector('[data-operator-reply-input]') as HTMLTextAreaElement;
    textarea.value = 'Go ahead';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const approveBtn = el.querySelector('[data-operator-option="approve"]') as HTMLButtonElement;
    approveBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(fake.respondCalls).toHaveLength(1);
    expect(fake.respondCalls[0]).toMatchObject({ optionId: 'approve', note: 'Go ahead' });
    expect(el.querySelector('[data-operator-settled]')?.textContent).toContain('Response sent');
    expect(closed).toEqual([]);
  });

  it('switches tabs, exports JSONL, and confirms clear log in OperatorRequestsInboxDialog', async () => {
    const { fake, store } = await setup(createFakePlane(), [
      { provide: DIALOG_DATA, useValue: { initialTab: 'audit' } },
      {
        provide: DIALOG_REF,
        useValue: { close: () => undefined, afterClosed: () => Promise.resolve(undefined) },
      },
      { provide: DialogService, useValue: { open: () => undefined } },
    ]);
    const req = makeRequest({ requestId: '55555555-5555-4555-8555-000000000040' });
    fake.pushSnapshot({ pending: [makeRecord(req)], history: [] });
    await store.respond(ROOM_A, req.requestId, { optionId: 'deny', note: 'Wait for window' });

    const revoked: string[] = [];
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:operator-audit-test');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revoked.push(url);
    });

    try {
      const fixture = TestBed.createComponent(OperatorRequestsInboxDialog);
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelectorAll('[data-operator-audit-item]')).toHaveLength(1);
      expect(el.textContent).toContain('Wait for window');

      // Export JSONL
      (el.querySelector('[data-export-operator-audit]') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(el.querySelector('[data-operator-inbox-notice]')?.textContent).toContain('Exported');

      // Two-step clear log confirmation
      (el.querySelector('[data-clear-operator-audit]') as HTMLButtonElement).click();
      fixture.detectChanges();
      (el.querySelector('[data-confirm-clear-operator-audit]') as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(el.querySelectorAll('[data-operator-audit-item]')).toHaveLength(0);
      expect(el.querySelector('[data-operator-audit-empty]')).not.toBeNull();

      fixture.destroy();
      expect(revoked).toContain('blob:operator-audit-test');
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });
});
