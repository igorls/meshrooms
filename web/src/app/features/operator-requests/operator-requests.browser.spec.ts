import { Component, inject } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type {
  OperatorAuditEntry,
  OperatorRequestPacket,
  OperatorRequestRecord,
  OperatorRequestSnapshot,
  OperatorResponsePacket,
} from '@domain/browser/operator-requests';
import axe from 'axe-core';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import type { OperatorRequestsApi } from '../../data-plane/protocol.model';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { OperatorAuditPref } from '../../state/prefs/operator-audit-pref';
import {
  OperatorRequestsStore,
  type OperatorRequestView,
} from '../../state/rooms/operator-requests-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { DialogService } from '../../ui/dialog/dialog';
import { OperatorRequestToast } from './operator-request-toast';
import {
  openOperatorRequestDialog,
  openOperatorRequestsInboxDialog,
} from './operator-requests-dialog';

const ROOM_A = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = '33333333-3333-4333-8333-333333333333';
const OPERATOR_ID = '44444444-4444-4444-8444-444444444444';
const AGENT_DEV = 'a'.repeat(64);
const OWN_DEV = 'b'.repeat(64);

function makeHighRiskRequest(id: string): OperatorRequestPacket {
  const now = Date.now();
  return {
    kind: 'operator-request',
    roomId: ROOM_A,
    requestId: id,
    agentMemberId: AGENT_ID,
    agentDeviceId: AGENT_DEV,
    operatorId: OPERATOR_ID,
    requestKind: 'approval',
    risk: 'high',
    title: 'Approve production Nginx reload',
    summary: 'Alice’s agent asked to reload nginx on prod-1 after updating routes.',
    command: 'sudo nginx -t && sudo systemctl reload nginx',
    options: [
      { id: 'approve', label: 'Approve', tone: 'primary' },
      { id: 'deny', label: 'Deny', tone: 'danger' },
    ],
    allowReply: true,
    at: now - 3_000,
    expiresAt: now + 15 * 60_000,
    signature: 'sig',
  };
}

function createBrowserFakePlane() {
  let snapshot: OperatorRequestSnapshot = { pending: [], history: [] };
  let auditEntries: OperatorAuditEntry[] = [];
  const listeners = new Set<(snap: OperatorRequestSnapshot) => void>();
  const respondCalls: Array<{ roomId: string; requestId: string; optionId: string | null; note?: string }> = [];

  const operatorRequests: OperatorRequestsApi = {
    snapshot: () => snapshot,
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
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
            roomTitle: 'Core Ops',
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
        for (const l of listeners) l(snapshot);
      }
      return packet;
    },
    clearHistory: async () => {
      snapshot = { pending: snapshot.pending, history: [] };
      auditEntries = [];
      for (const l of listeners) l(snapshot);
    },
    auditLog: () => auditEntries,
    exportAuditJsonl: () => auditEntries.map(e => JSON.stringify(e)).join('\n') + (auditEntries.length ? '\n' : ''),
  };

  const plane: DataPlane = {
    isLocal: false,
    label: 'Meshrooms',
    start: async () => ({
      deviceId: OWN_DEV,
      recent: [{ id: ROOM_A, title: 'Core Ops' }],
      name: 'Bob',
    }),
    health: async () => ({}),
    roomInfo: async () => ({ title: 'Core Ops' }),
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
    events: () => () => undefined,
  };

  return {
    plane,
    respondCalls,
    pushSnapshot(next: OperatorRequestSnapshot) {
      snapshot = next;
      for (const l of listeners) l(next);
    },
  };
}

@Component({
  imports: [OperatorRequestToast],
  template: `
    <main class="test-room">
      <label for="chat-composer">Message</label>
      <textarea id="chat-composer" data-chat-composer></textarea>
      <mr-operator-request-toast
        (review)="openReview($event)"
        (openInbox)="openInbox()"
      />
    </main>
  `,
})
class BrowserHost {
  private readonly dialogs = inject(DialogService);

  openReview(req: OperatorRequestView): void {
    openOperatorRequestDialog(this.dialogs, { requestId: req.requestId, initial: req });
  }

  openInbox(initialTab: 'pending' | 'audit' = 'pending'): void {
    openOperatorRequestsInboxDialog(this.dialogs, { initialTab });
  }
}

async function assertAxeClean(root: Element): Promise<void> {
  await Promise.allSettled(
    document
      .getAnimations()
      .filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
      .map(a => a.finished)
  );
  const results = await axe.run(root);
  const serious = results.violations.filter(
    v => v.impact === 'serious' || v.impact === 'critical'
  );
  expect(serious).toEqual([]);
}

describe('Operator Requests (Chromium + axe light/dark)', () => {
  let fixture: ComponentFixture<BrowserHost>;

  beforeEach(async () => {
    document.documentElement.removeAttribute('data-theme');
  });

  afterEach(() => {
    fixture?.destroy();
    (fixture?.nativeElement as HTMLElement | undefined)?.remove();
    document.querySelectorAll('dialog').forEach(el => el.remove());
    document.documentElement.removeAttribute('data-theme');
  });

  it('keeps chat focus on high-risk toast arrival, submits approval dialog, exports/clears private audit log, and passes light + dark axe', async () => {
    const fake = createBrowserFakePlane();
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
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'requests']);
    TestBed.inject(OperatorAuditPref).clear(OWN_DEV);
    const rooms = TestBed.inject(RoomsStore);
    await rooms.ensureStarted();
    const store = TestBed.inject(OperatorRequestsStore);
    store.registerRoomContext(ROOM_A, {
      title: 'Core Ops',
      members: [
        { id: OPERATOR_ID, name: 'Bob', role: 'human' },
        { id: '99999999-9999-4999-8999-999999999999', name: 'Alice', role: 'human' },
        { id: AGENT_ID, name: 'OpsBot', role: 'agent', operatorId: OPERATOR_ID },
      ],
    });

    fixture = TestBed.createComponent(BrowserHost);
    document.body.appendChild(fixture.nativeElement);
    await fixture.whenStable();

    // 1. Focus the chat composer (simulating typing in a shared room)
    const composer = fixture.nativeElement.querySelector('[data-chat-composer]') as HTMLTextAreaElement;
    composer.focus();
    expect(document.activeElement).toBe(composer);

    // 2. High-risk operator request arrives -> persistent toast renders WITHOUT stealing focus or auto-opening modal
    const req = makeHighRiskRequest('66666666-6666-4666-8666-000000000001');
    fake.pushSnapshot({
      pending: [{ request: req, status: 'pending', receivedAt: req.at + 20 }],
      history: [],
    });
    await fixture.whenStable();

    const toast = fixture.nativeElement.querySelector('[data-operator-request-toast]') as HTMLElement;
    expect(toast).not.toBeNull();
    expect(toast.textContent).toContain('Private · Only visible to you');
    expect(toast.textContent).toContain('High risk');
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(document.activeElement).toBe(composer);

    // Axe check on persistent toast in light and dark mode
    await assertAxeClean(fixture.nativeElement as HTMLElement);
    document.documentElement.setAttribute('data-theme', 'dark');
    await fixture.whenStable();
    await assertAxeClean(fixture.nativeElement as HTMLElement);
    document.documentElement.removeAttribute('data-theme');
    await fixture.whenStable();

    // 3. Click Review -> focused approval dialog opens with caution banner & command preview
    (toast.querySelector('[data-operator-toast-review]') as HTMLButtonElement).click();
    await fixture.whenStable();

    const dialogEl = document.querySelector<HTMLElement>('[data-operator-request-dialog]')!;
    expect(dialogEl).not.toBeNull();
    expect(dialogEl.querySelector('[data-operator-caution]')?.textContent).toContain('shared room');
    expect(dialogEl.querySelector('[data-operator-command]')?.textContent).toContain('nginx');

    // Axe check on approval dialog in light and dark mode
    const openDialog = document.querySelector<HTMLElement>('dialog[open]')!;
    await assertAxeClean(openDialog);
    document.documentElement.setAttribute('data-theme', 'dark');
    await fixture.whenStable();
    await assertAxeClean(openDialog);
    document.documentElement.removeAttribute('data-theme');
    await fixture.whenStable();

    // 4. Add optional reply note and click Approve
    const replyInput = dialogEl.querySelector<HTMLTextAreaElement>('[data-operator-reply-input]')!;
    replyInput.value = 'Checked staging first';
    replyInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    dialogEl.querySelector<HTMLButtonElement>('[data-operator-option="approve"]')!.click();
    await expect.poll(() => fake.respondCalls.length).toBe(1);
    expect(fake.respondCalls[0]).toMatchObject({
      roomId: ROOM_A,
      requestId: req.requestId,
      optionId: 'approve',
      note: 'Checked staging first',
    });
    await fixture.whenStable();

    // Toast automatically disappears once answered
    expect(fixture.nativeElement.querySelector('[data-operator-request-toast]')).toBeNull();
    expect(dialogEl.querySelector('[data-operator-settled]')?.textContent).toContain('Response sent');

    // Close approval dialog
    dialogEl.querySelector<HTMLButtonElement>('button[variant="close"], .mr-btn--close')!.click();
    await expect.poll(() => document.querySelector('dialog[open]')).toBeNull();

    // 5. Open Cross-Room Requests Inbox -> Private Audit Log tab -> verify light + dark axe, export JSONL, and clear log
    fixture.componentInstance.openInbox('audit');
    await fixture.whenStable();

    const inboxEl = document.querySelector<HTMLElement>('[data-operator-requests-inbox]')!;
    expect(inboxEl).not.toBeNull();
    expect(inboxEl.querySelectorAll('[data-operator-audit-item]')).toHaveLength(1);
    expect(inboxEl.textContent).toContain('Approve production Nginx reload');
    expect(inboxEl.textContent).toContain('Checked staging first');

    const inboxDialog = document.querySelector<HTMLElement>('dialog[open]')!;
    await assertAxeClean(inboxDialog);
    document.documentElement.setAttribute('data-theme', 'dark');
    await fixture.whenStable();
    await assertAxeClean(inboxDialog);
    document.documentElement.removeAttribute('data-theme');
    await fixture.whenStable();

    // Export JSONL
    inboxEl.querySelector<HTMLButtonElement>('[data-export-operator-audit]')!.click();
    await fixture.whenStable();
    expect(inboxEl.querySelector('[data-operator-inbox-notice]')?.textContent).toContain('Exported');

    // Clear private audit log
    inboxEl.querySelector<HTMLButtonElement>('[data-clear-operator-audit]')!.click();
    await fixture.whenStable();
    inboxEl.querySelector<HTMLButtonElement>('[data-confirm-clear-operator-audit]')!.click();
    await expect.poll(() => inboxEl.querySelectorAll('[data-operator-audit-item]').length).toBe(0);
    expect(inboxEl.querySelector('[data-operator-audit-empty]')).not.toBeNull();

    // 6. Verify pt-BR localization renders cleanly
    await i18n.setLang('pt-BR');
    await fixture.whenStable();
    expect(inboxEl.textContent).toContain('Solicitações');
    expect(inboxEl.textContent).toContain('Privado · Visível apenas para você');
  });

  it('scrolls long approval bodies and keeps the note box and action buttons visible even when resizing the note', async () => {
    const fake = createBrowserFakePlane();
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
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'requests']);
    const rooms = TestBed.inject(RoomsStore);
    await rooms.ensureStarted();
    const store = TestBed.inject(OperatorRequestsStore);
    store.registerRoomContext(ROOM_A, {
      title: 'Core Ops',
      members: [
        { id: OPERATOR_ID, name: 'Bob', role: 'human' },
        { id: '99999999-9999-4999-8999-999999999999', name: 'Alice', role: 'human' },
        { id: AGENT_ID, name: 'OpsBot', role: 'agent', operatorId: OPERATOR_ID },
      ],
    });

    fixture = TestBed.createComponent(BrowserHost);
    document.body.appendChild(fixture.nativeElement);
    await fixture.whenStable();

    const longReq: OperatorRequestPacket = {
      ...makeHighRiskRequest('66666666-6666-4666-8666-000000000465'),
      title: 'Approve multi-step rollout plan',
      summary: Array.from(
        { length: 40 },
        (_, i) => `${String(i + 1)}. Verify cluster node ${String(i + 1)} health checks, drain connections, apply updated routes, and confirm zero error spike.`
      ).join('\n'),
      options: [
        { id: 'approve-all', label: 'Approve all steps', tone: 'primary' },
        { id: 'approve-canary', label: 'Approve canary only' },
        { id: 'reject', label: 'Reject', tone: 'danger' },
      ],
    };
    fake.pushSnapshot({
      pending: [{ request: longReq, status: 'pending', receivedAt: longReq.at + 20 }],
      history: [],
    });
    await fixture.whenStable();

    const toast = fixture.nativeElement.querySelector('[data-operator-request-toast]') as HTMLElement;
    (toast.querySelector('[data-operator-toast-review]') as HTMLButtonElement).click();
    await fixture.whenStable();

    const panel = document.querySelector<HTMLElement>('dialog[open] .mr-dialog__panel')!;
    const body = panel.querySelector<HTMLElement>('.mr-op-req__body')!;
    const replyInput = panel.querySelector<HTMLTextAreaElement>('[data-operator-reply-input]')!;
    const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-operator-option]'));
    expect(buttons).toHaveLength(3);

    // Body scrolls internally rather than pushing buttons off the bottom of the dialog.
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    const panelRect = panel.getBoundingClientRect();
    expect(replyInput.getBoundingClientRect().bottom).toBeLessThanOrEqual(panelRect.bottom + 1);
    for (const btn of buttons) {
      const rect = btn.getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(panelRect.top - 1);
      expect(rect.bottom).toBeLessThanOrEqual(panelRect.bottom + 1);
    }

    // Even if the user drags the textarea resize handle to an extreme height, max-block-size caps it and buttons stay visible.
    replyInput.style.height = '600px';
    await fixture.whenStable();
    const panelRectAfter = panel.getBoundingClientRect();
    expect(replyInput.getBoundingClientRect().height).toBeLessThan(300);
    for (const btn of buttons) {
      const rect = btn.getBoundingClientRect();
      expect(rect.bottom).toBeLessThanOrEqual(panelRectAfter.bottom + 1);
    }
  });
});
