import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { AuditRoomInput } from '@domain/browser/audit-trail';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { DIALOG_DATA, DIALOG_REF, type DialogRef } from '../../../ui/dialog/dialog';
import { AuditDialog, type AuditDialogData } from './audit-dialog';

describe('mr-audit-dialog', () => {
  const roomId = '11111111-1111-4111-8111-111111111111';
  const aliceId = '22222222-2222-4222-8222-222222222222';
  const botId = '44444444-4444-4444-8444-444444444444';
  const aliceDevId = 'a'.repeat(64);
  const botDevId = 'b'.repeat(64);

  function sampleSnapshot(): AuditRoomInput {
    return {
      roomId,
      roomTitle: 'Audit Room',
      selfDeviceId: aliceDevId,
      selfMemberId: aliceId,
      ownerId: aliceId,
      members: [
        { id: aliceId, name: 'Alice', role: 'human' },
        { id: botId, name: 'HelperBot', role: 'agent', operatorId: aliceId },
      ],
      taskOps: [
        {
          body: {
            kind: 'task',
            roomId,
            id: 'aaaa0001-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            deviceId: aliceDevId,
            memberId: aliceId,
            at: 1_700_000_010_000,
            taskId: 'aaaa0002-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            revision: 1,
            title: 'Verify audit export',
            notes: '',
            status: 'todo',
            assigneeId: botId,
          },
        },
      ],
      topicCurationOps: [
        {
          body: {
            kind: 'topic-assign',
            roomId,
            id: 'cccc0001-cccc-4ccc-8ccc-cccccccccccc',
            deviceId: botDevId,
            memberId: botId,
            at: 1_700_000_020_000,
            targetKind: 'task',
            targetId: 'aaaa0002-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            topicTag: 'security',
            revision: 1,
          },
        },
      ],
      messages: [
        {
          packet: {
            body: {
              kind: 'message',
              roomId,
              id: 'ffff0001-ffff-4fff-8fff-ffffffffffff',
              deviceId: aliceDevId,
              memberId: aliceId,
              text: 'Chat message hidden by default',
              at: 1_700_000_030_000,
              seq: 1,
            },
            signature: '',
          },
        },
      ],
    };
  }

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 12; i++) {
      await Promise.resolve();
    }
  }

  async function setup(options: {
    lang?: 'en' | 'pt-BR';
    signAudit?: DataPlane['signAudit'] | null;
    canSignAudit?: DataPlane['canSignAudit'];
    snapshot?: AuditRoomInput;
  } = {}) {
    const lang = options.lang ?? 'en';
    const notices: string[] = [];
    const closeSpy = vi.fn();
    const auditSnapshotSpy = vi.fn(async () => options.snapshot ?? sampleSnapshot());
    const signAuditSpy = vi.fn(async () => 'A'.repeat(88));
    const plane = {
      isLocal: false,
      label: 'browser',
      auditSnapshot: auditSnapshotSpy,
      ...(options.canSignAudit ? { canSignAudit: options.canSignAudit } : {}),
      ...(options.signAudit === null
        ? {}
        : { signAudit: options.signAudit ?? signAuditSpy }),
      events: () => () => {},
    } as unknown as DataPlane;
    const dialogRef: DialogRef<undefined> = {
      close: closeSpy,
      afterClosed: () => Promise.resolve(undefined),
    };
    const dialogData: AuditDialogData = {
      roomId,
      roomTitle: 'Audit Room',
      onNotice: message => notices.push(message),
    };

    TestBed.configureTestingModule({
      imports: [AuditDialog],
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        { provide: DIALOG_REF, useValue: dialogRef },
        { provide: DIALOG_DATA, useValue: dialogData },
        provideTranslation({
          defaultLang: lang,
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });

    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pane']);

    const fixture = TestBed.createComponent(AuditDialog);
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    return { fixture, notices, closeSpy, signAuditSpy };
  }

  test('renders disclaimer, excludes chat messages by default, and filters by role, category, and search', async () => {
    const { fixture } = await setup();
    const el: HTMLElement = fixture.nativeElement;

    expect(el.querySelector('.mr-audit-dialog__disclaimer')?.textContent).toContain('Local E2EE coverage');
    expect(el.querySelectorAll('.mr-audit-dialog__item').length).toBe(2);
    expect(el.textContent).not.toContain('Chat message hidden by default');
    expect(el.textContent).toContain('Verify audit export');
    expect(el.textContent).toContain('HelperBot');
    expect(el.textContent).toContain('operated by Alice');

    // Filter to Agents only
    const roleBtns = [...el.querySelectorAll<HTMLButtonElement>('mr-segmented-toggle button')];
    const agentBtn = roleBtns.find(b => b.textContent?.trim() === 'Agents');
    expect(agentBtn).toBeDefined();
    agentBtn!.click();
    fixture.detectChanges();
    expect(el.querySelectorAll('.mr-audit-dialog__item').length).toBe(1);
    expect(el.textContent).toContain('topic.assign');

    // Reset role to All and search for "export"
    const allRoleBtn = roleBtns.find(b => b.textContent?.trim() === 'All');
    allRoleBtn!.click();
    fixture.detectChanges();
    const search = el.querySelector<HTMLInputElement>('.mr-audit-dialog__search')!;
    search.value = 'export';
    search.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(el.querySelectorAll('.mr-audit-dialog__item').length).toBe(1);
    expect(el.textContent).toContain('Verify audit export');
  });

  test('toggles includeMessages and includeProofs, and exports signed JSONL and CSV', async () => {
    const { fixture, notices, signAuditSpy } = await setup();
    const el: HTMLElement = fixture.nativeElement;

    const checkboxes = [...el.querySelectorAll<HTMLInputElement>('.mr-audit-dialog__toggles input[type="checkbox"]')];
    expect(checkboxes.length).toBe(2);

    // Enable includeMessages
    checkboxes[0]!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelectorAll('.mr-audit-dialog__item').length).toBe(3);
    });
    expect(el.textContent).toContain('Chat message hidden by default');

    // Enable includeProofs
    checkboxes[1]!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelectorAll('.mr-audit-dialog__proof').length).toBe(3);
    });

    // Spy on URL.createObjectURL & anchor click
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:audit-test');
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      const exportBtns = [...el.querySelectorAll<HTMLButtonElement>('.mr-audit-dialog__export-actions button')];
      exportBtns[0]!.click(); // Download JSONL
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(notices.some(n => n.includes('JSONL'))).toBe(true);
      });
      expect(signAuditSpy).toHaveBeenCalledTimes(1);

      exportBtns[1]!.click(); // Download CSV
      fixture.detectChanges();
      expect(notices.some(n => n.includes('CSV'))).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(2);
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
      clickSpy.mockRestore();
    }
  });

  test('renders localized pt-BR event summaries and live status region, and refuses silent unsigned downgrade on sign failure', async () => {
    const { fixture } = await setup({
      lang: 'pt-BR',
      signAudit: async () => {
        throw new Error('key unavailable');
      },
    });
    const el: HTMLElement = fixture.nativeElement;

    // pt-BR localized summaries (zero English stage/kind/fallback fragments)
    expect(el.textContent).toContain('Tarefa “Verify audit export” criada [A fazer] → HelperBot');
    expect(el.textContent).toContain('Atribuiu tópico #security em tarefa aaaa0002');
    expect(el.textContent).not.toContain('Created task');
    expect(el.textContent).not.toContain('[todo]');
    expect(el.textContent).not.toContain('a task ');
    expect(el.querySelector('.mr-audit-dialog__status')?.getAttribute('role')).toBe('status');
    expect(el.querySelector('.mr-audit-dialog__status')?.getAttribute('aria-live')).toBe('polite');

    // Signing error surfaces alert instead of silently downloading unsigned
    const exportBtns = [...el.querySelectorAll<HTMLButtonElement>('.mr-audit-dialog__export-actions button')];
    exportBtns[0]!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.mr-audit-dialog__error[role="alert"]')).not.toBeNull();
    });
  });

  test('explicitly reports unsigned mode when canSignAudit returns false even if signAudit method exists', async () => {
    const { fixture, notices, signAuditSpy } = await setup({ canSignAudit: () => false });
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.mr-audit-dialog__disclaimer')?.textContent).toContain('without a device signature');

    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unsigned-can');
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      const exportBtns = [...el.querySelectorAll<HTMLButtonElement>('.mr-audit-dialog__export-actions button')];
      exportBtns[0]!.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(notices.some(n => n.includes('unsigned audit trail'))).toBe(true);
      });
      expect(signAuditSpy).not.toHaveBeenCalled();
    } finally {
      createUrlSpy.mockRestore();
      clickSpy.mockRestore();
    }
  });

  test('explicitly reports unsigned mode when signAudit is absent', async () => {
    const { fixture, notices } = await setup({ signAudit: null });
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.mr-audit-dialog__disclaimer')?.textContent).toContain('without a device signature');

    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unsigned');
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      const exportBtns = [...el.querySelectorAll<HTMLButtonElement>('.mr-audit-dialog__export-actions button')];
      exportBtns[0]!.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(notices.some(n => n.includes('unsigned audit trail'))).toBe(true);
      });
    } finally {
      createUrlSpy.mockRestore();
      clickSpy.mockRestore();
    }
  });
});
