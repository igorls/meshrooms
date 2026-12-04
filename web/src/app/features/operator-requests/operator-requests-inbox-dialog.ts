import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import type { OperatorAuditEntry, OperatorRequestStatus } from '@domain/browser/operator-requests';
import { Clock } from '../../platform/clock';
import { Copy } from '../../platform/i18n/copy';
import { Formatters } from '../../platform/i18n/formatters';
import {
  OperatorRequestsStore,
  type OperatorRequestView,
} from '../../state/rooms/operator-requests-store';
import { Avatar, type MemberView } from '../../ui/avatar/avatar';
import { Button } from '../../ui/button/button';
import { DIALOG_DATA, DIALOG_REF, DialogService, type DialogRef } from '../../ui/dialog/dialog';
import { Icon } from '../../ui/icon/icon';
import {
  SegmentedToggle,
  type SegmentedToggleOption,
} from '../../ui/segmented-toggle/segmented-toggle';
import { OperatorRequestDialog, type OperatorRequestDialogData } from './operator-request-dialog';
import { formatOperatorTtl } from './operator-requests-format';

export type RequestsInboxTab = 'pending' | 'audit';

export interface OperatorRequestsInboxData {
  readonly initialTab?: RequestsInboxTab;
}

@Component({
  selector: 'mr-operator-requests-inbox-dialog',
  imports: [Avatar, Button, Icon, SegmentedToggle],
  templateUrl: './operator-requests-inbox-dialog.html',
  styleUrl: './operator-requests-inbox-dialog.css',
})
export class OperatorRequestsInboxDialog {
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly store = inject(OperatorRequestsStore);
  private readonly dialogs = inject(DialogService);
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);
  private readonly ref = inject<DialogRef<undefined>>(DIALOG_REF);
  private readonly data = inject<OperatorRequestsInboxData | undefined>(DIALOG_DATA, {
    optional: true,
  });

  private readonly blobUrls: string[] = [];

  protected readonly t = this.copy.select('requests');
  protected readonly common = this.copy.select('common');

  protected readonly tab = signal<RequestsInboxTab>(this.data?.initialTab ?? 'pending');
  protected readonly confirmingClear = signal(false);
  protected readonly clearing = signal(false);
  protected readonly statusNotice = signal<string | null>(null);

  protected readonly pending = this.store.pending;
  protected readonly auditEntries = this.store.auditLog;

  protected readonly tabOptions = computed<readonly SegmentedToggleOption<RequestsInboxTab>[]>(() => {
    const t = this.t();
    const pCount = this.pending().length;
    const aCount = this.auditEntries().length;
    return [
      {
        value: 'pending',
        label: pCount > 0 ? `${t.tabs.pending} (${String(pCount)})` : t.tabs.pending,
      },
      {
        value: 'audit',
        label: aCount > 0 ? `${t.tabs.audit} (${String(aCount)})` : t.tabs.audit,
      },
    ];
  });

  protected readonly auditCountText = computed(() =>
    this.copy.plural(this.t().auditCount, this.auditEntries().length)
  );

  constructor() {
    const releaseClock = this.clock.acquireSecond();
    this.destroyRef.onDestroy(() => {
      releaseClock();
      for (const url of this.blobUrls) {
        URL.revokeObjectURL(url);
      }
      this.blobUrls.length = 0;
    });
  }

  protected onTabChange(next: RequestsInboxTab): void {
    this.tab.set(next);
    this.confirmingClear.set(false);
  }

  protected memberFor(item: OperatorRequestView): MemberView {
    return {
      id: item.agentMemberId,
      name: item.agentName || this.t().unknownAgent,
      role: 'agent',
    };
  }

  protected ttlFor(expiresAt: number): string {
    return formatOperatorTtl(expiresAt, this.clock.second(), this.copy, this.t());
  }

  protected statusLabel(status: OperatorRequestStatus): string {
    return this.t().status[status];
  }

  protected chosenLabel(entry: OperatorAuditEntry): string {
    const chosen = entry.optionLabel ?? entry.optionId;
    return chosen ? this.copy.format(this.t().chosenOption, { label: chosen }) : '';
  }

  protected deviceLabel(deviceId: string): string {
    return this.copy.format(this.t().responderDevice, { fp: deviceId.slice(0, 8) });
  }

  protected formatTimestamp(at: number): string {
    if (!Number.isFinite(at) || at <= 0) return '';
    const date = new Date(at);
    const fmt = this.formatters.current();
    return `${fmt.shortDate.format(date)} · ${fmt.time.format(date)}`;
  }

  protected reviewRequest(item: OperatorRequestView): void {
    this.dialogs.open<OperatorRequestDialog, OperatorRequestDialogData, string | undefined>(
      OperatorRequestDialog,
      {
        data: { requestId: item.requestId, initial: item },
        size: 'form',
        presentation: 'sheet-compact',
        labelledBy: 'mr-op-req-title',
      }
    );
  }

  protected exportJsonl(): void {
    const entries = this.auditEntries();
    if (entries.length === 0) return;
    const jsonl = this.store.exportAuditJsonl();
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `operator-requests-audit-${stamp}.jsonl`;
    const blob = new Blob([jsonl], { type: 'application/x-ndjson;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    this.blobUrls.push(url);
    const link = this.doc.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    this.doc.body.appendChild(link);
    link.click();
    link.remove();
    this.statusNotice.set(this.t().exportedNotice);
  }

  protected requestClearLog(): void {
    if (this.auditEntries().length === 0) return;
    this.confirmingClear.set(true);
  }

  protected cancelClearLog(): void {
    this.confirmingClear.set(false);
  }

  protected async confirmClearLog(): Promise<void> {
    if (this.clearing()) return;
    this.clearing.set(true);
    try {
      await this.store.clearAuditLog();
      this.confirmingClear.set(false);
      this.statusNotice.set(this.t().clearedNotice);
    } finally {
      this.clearing.set(false);
    }
  }

  protected close(): void {
    this.ref.close();
  }
}
