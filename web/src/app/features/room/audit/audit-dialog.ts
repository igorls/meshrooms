import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import {
  AUDIT_CATEGORIES,
  buildAuditTrail,
  exportAuditCsv,
  exportAuditJsonl,
  type AuditCategory,
  type AuditEntry,
  type AuditRoomInput,
  type AuditTrailResult,
  type AuditVerification,
} from '@domain/browser/audit-trail';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Formatters } from '../../../platform/i18n/formatters';
import { Button } from '../../../ui/button/button';
import { CheckboxRow } from '../../../ui/checkbox-row/checkbox-row';
import { DIALOG_DATA, DIALOG_REF, DialogService, type DialogRef } from '../../../ui/dialog/dialog';
import { Icon } from '../../../ui/icon/icon';
import { SegmentedToggle, type SegmentedToggleOption } from '../../../ui/segmented-toggle/segmented-toggle';
import { AuditCopy } from './audit-copy';

export interface AuditDialogData {
  readonly roomId: string;
  readonly roomTitle?: string;
  readonly onNotice?: (message: string) => void;
}

export type AuditRoleFilter = 'all' | 'human' | 'agent';
export type AuditCategoryFilter = 'all' | AuditCategory;

export function openAuditDialog(
  dialogs: DialogService,
  data: AuditDialogData
): DialogRef<undefined> {
  return dialogs.open<AuditDialog, AuditDialogData, undefined>(AuditDialog, {
    data,
    size: 'mesh',
    presentation: 'sheet-compact',
    labelledBy: 'mr-audit-title',
    describedBy: 'mr-audit-disclaimer',
  });
}

@Component({
  selector: 'mr-audit-dialog',
  imports: [Button, CheckboxRow, Icon, SegmentedToggle],
  providers: [AuditCopy],
  templateUrl: './audit-dialog.html',
  styleUrl: './audit-dialog.css',
})
export class AuditDialog {
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly plane = inject(DATA_PLANE);
  private readonly formatters = inject(Formatters);
  private readonly auditCopy = inject(AuditCopy);
  private readonly ref = inject<DialogRef<undefined>>(DIALOG_REF);
  private readonly data = inject<AuditDialogData | undefined>(DIALOG_DATA, { optional: true });
  private readonly blobUrls: string[] = [];

  protected readonly t = this.auditCopy.text;

  protected readonly loading = signal(true);
  protected readonly exporting = signal(false);
  protected readonly loadError = signal(false);
  protected readonly exportError = signal(false);

  protected readonly includeMessages = signal(false);
  protected readonly includeProofs = signal(false);
  protected readonly categoryFilter = signal<AuditCategoryFilter>('all');
  protected readonly roleFilter = signal<AuditRoleFilter>('all');
  protected readonly searchQuery = signal('');

  private readonly snapshot = signal<AuditRoomInput | undefined>(undefined);
  protected readonly trail = signal<AuditTrailResult | undefined>(undefined);

  private buildToken = 0;

  protected readonly roleOptions = computed<readonly SegmentedToggleOption<AuditRoleFilter>[]>(() => {
    const t = this.t();
    return [
      { value: 'all', label: t.roleAll },
      { value: 'human', label: t.roleHuman },
      { value: 'agent', label: t.roleAgent },
    ];
  });

  protected readonly categoryOptions = computed<readonly { readonly id: AuditCategoryFilter; readonly label: string }[]>(() => {
    const labels = this.t().categories;
    const includeMsgs = this.includeMessages();
    const list: { readonly id: AuditCategoryFilter; readonly label: string }[] = [
      { id: 'all', label: labels.all },
    ];
    for (const cat of AUDIT_CATEGORIES) {
      if (cat === 'messages' && !includeMsgs) continue;
      list.push({ id: cat, label: labels[cat] });
    }
    return list;
  });

  protected readonly canSignExport = computed(() => {
    // Re-evaluate once the room snapshot (and any lazy session binding) finishes loading.
    this.snapshot();
    const roomId = this.data?.roomId;
    if (!roomId) return false;
    if (typeof this.plane.canSignAudit === 'function') {
      return this.plane.canSignAudit(roomId);
    }
    return typeof this.plane.signAudit === 'function';
  });

  protected readonly statusSummaryText = computed(() => {
    if (this.loading()) return this.t().loading;
    if (this.loadError()) return '';
    return this.countSummaryText();
  });

  protected readonly filteredEntries = computed<readonly AuditEntry[]>(() => {
    const current = this.trail();
    if (!current) return [];
    const cat = this.categoryFilter();
    const role = this.roleFilter();
    const q = this.searchQuery().trim().toLowerCase();

    const matched: AuditEntry[] = [];
    for (let i = current.entries.length - 1; i >= 0; i--) {
      const entry = current.entries[i];
      if (cat !== 'all' && entry.category !== cat) continue;
      if (role !== 'all' && entry.actorRole !== role) continue;
      if (q) {
        const localized = this.entrySummary(entry);
        const actor = this.entryActorName(entry);
        const operator = this.entryOperatorName(entry) ?? '';
        const hay = `${actor} ${operator} ${entry.action} ${entry.category} ${localized} ${entry.summary} ${entry.deviceFingerprint ?? ''} ${entry.targetLabel ?? ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      matched.push(entry);
    }
    return matched;
  });

  protected readonly rosterCoverageText = computed(() => {
    const count = this.trail()?.coverage.rosterSnapshots ?? 0;
    if (count === 0) return this.t().rosterCoverageEmpty;
    return this.auditCopy.plural(this.t().rosterCoverage, count, { n: count });
  });

  protected readonly countSummaryText = computed(() => {
    const total = this.trail()?.entries.length ?? 0;
    const shown = this.filteredEntries().length;
    if (shown === 0) return this.t().countSummaryEmpty;
    return this.auditCopy.plural(this.t().countSummary, total, { shown, total });
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      for (const url of this.blobUrls) {
        URL.revokeObjectURL(url);
      }
      this.blobUrls.length = 0;
    });

    void this.loadSnapshot();

    effect(() => {
      const snap = this.snapshot();
      const incMsgs = this.includeMessages();
      const incProofs = this.includeProofs();
      if (!incMsgs && this.categoryFilter() === 'messages') {
        this.categoryFilter.set('all');
      }
      if (!snap) return;
      const token = ++this.buildToken;
      this.loading.set(true);
      void buildAuditTrail(snap, {
        includeMessages: incMsgs,
        includeProofs: incProofs,
      })
        .then(result => {
          if (token !== this.buildToken) return;
          this.trail.set(result);
          this.loading.set(false);
        })
        .catch(() => {
          if (token !== this.buildToken) return;
          this.loadError.set(true);
          this.loading.set(false);
        });
    });
  }

  private async loadSnapshot(): Promise<void> {
    const data = this.data;
    const roomId = data?.roomId;
    if (!roomId || !this.plane.auditSnapshot) {
      this.loadError.set(true);
      this.loading.set(false);
      return;
    }
    try {
      const snap = await this.plane.auditSnapshot(roomId);
      if (!snap) {
        this.loadError.set(true);
        this.loading.set(false);
        return;
      }
      this.snapshot.set(
        data.roomTitle && !snap.roomTitle ? { ...snap, roomTitle: data.roomTitle } : snap
      );
    } catch {
      this.loadError.set(true);
      this.loading.set(false);
    }
  }

  protected onSearchInput(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    this.searchQuery.set(target?.value ?? '');
  }

  protected onRoleChange(next: AuditRoleFilter): void {
    this.roleFilter.set(next);
  }

  protected onCategoryClick(category: AuditCategoryFilter): void {
    this.categoryFilter.set(category);
  }

  protected onToggleMessages(checked: boolean): void {
    this.includeMessages.set(checked);
  }

  protected onToggleProofs(checked: boolean): void {
    this.includeProofs.set(checked);
  }

  protected formatTimestamp(at: number): string {
    if (!Number.isFinite(at) || at <= 0) return '';
    const date = new Date(at);
    const fmt = this.formatters.current();
    return `${fmt.shortDate.format(date)} · ${fmt.time.format(date)}`;
  }

  protected categoryLabel(category: AuditCategory): string {
    return this.t().categories[category];
  }

  protected verificationLabel(v: AuditVerification): string {
    const labels = this.t().verification;
    if (v === 'chain-verified') return labels.chainVerified;
    if (v === 'verified') return labels.verified;
    return labels.unverified;
  }

  protected operatorLabel(name: string): string {
    return this.auditCopy.format(this.t().operatedBy, { name });
  }

  protected deviceLabel(fp: string): string {
    return this.auditCopy.format(this.t().deviceTag, { fp });
  }

  protected entryActorName(entry: AuditEntry): string {
    if (entry.actorNameFallback) {
      return this.auditCopy.format(this.t().memberFallback, { id: entry.actorId.slice(0, 8) });
    }
    return entry.actorName;
  }

  protected entryOperatorName(entry: AuditEntry): string | undefined {
    if (entry.operatorName) return entry.operatorName;
    if (entry.operatorId) {
      return this.auditCopy.format(this.t().memberFallback, { id: entry.operatorId.slice(0, 8) });
    }
    return undefined;
  }

  private localizeStage(stage: string | number | undefined): string {
    const stages = this.t().stages;
    switch (String(stage ?? '')) {
      case 'todo':
        return stages.todo;
      case 'doing':
        return stages.doing;
      case 'review':
        return stages.review;
      case 'done':
        return stages.done;
      case 'removed':
        return stages.removed;
      default:
        return String(stage ?? '');
    }
  }

  private localizeTargetKind(kind: string | number | undefined): string {
    const kinds = this.t().targetKinds;
    switch (String(kind ?? '')) {
      case 'message':
        return kinds.message;
      case 'task':
        return kinds.task;
      case 'decision':
        return kinds.decision;
      case 'topic':
        return kinds.topic;
      default:
        return String(kind ?? '');
    }
  }

  private localizeUndoScope(scope: string | number | undefined): string {
    const scopes = this.t().undoScopes;
    switch (String(scope ?? '')) {
      case 'assign':
        return scopes.assign;
      case 'merge':
        return scopes.merge;
      default:
        return String(scope ?? '');
    }
  }

  private formatMaybeFallback(
    name: string | number | undefined,
    memberFallbackFlag: string | number | undefined,
    deviceFallbackFlag?: string | number
  ): string {
    const raw = String(name ?? '');
    if (deviceFallbackFlag) return this.auditCopy.format(this.t().deviceFallback, { id: raw });
    if (memberFallbackFlag) return this.auditCopy.format(this.t().memberFallback, { id: raw });
    return raw;
  }

  protected entrySummary(entry: AuditEntry): string {
    const p = entry.params;
    if (!p) return entry.summary;
    const copy = this.t();
    const s = copy.summaries;
    const fmt = (tpl: string, params: Record<string, string | number>) => this.auditCopy.format(tpl, params);
    switch (entry.action) {
      case 'roster.genesis':
      case 'roster.snapshot': {
        const members = Number(p['members'] ?? 0);
        const devices = Number(p['devices'] ?? 0);
        const removed = Number(p['removed'] ?? 0);
        const membersLabel = this.auditCopy.plural(copy.counts.members, members, { n: members });
        const devicesLabel = this.auditCopy.plural(copy.counts.devices, devices, { n: devices });
        if (removed > 0) {
          const removedLabel = this.auditCopy.plural(copy.counts.removed, removed, { n: removed });
          return fmt(s.rosterSignedRemoved, { ...p, membersLabel, devicesLabel, removedLabel });
        }
        return fmt(s.rosterSigned, { ...p, membersLabel, devicesLabel });
      }
      case 'host.transfer':
        return fmt(s.hostTransfer, {
          ...p,
          fromName: this.formatMaybeFallback(p['fromName'], p['fromNameFallback']),
          toName: this.formatMaybeFallback(p['toName'], p['toNameFallback']),
        });
      case 'member.join': {
        const memberName = this.formatMaybeFallback(p['memberName'], p['memberNameFallback']);
        if (p['role'] === 'agent') {
          if (p['operatorName']) {
            const operatorName = this.formatMaybeFallback(p['operatorName'], p['operatorNameFallback']);
            return fmt(s.memberJoinAgentOperated, { ...p, memberName, operatorName });
          }
          return fmt(s.memberJoinAgent, { ...p, memberName });
        }
        return fmt(s.memberJoinPerson, { ...p, memberName });
      }
      case 'device.add':
        return fmt(s.deviceAdd, {
          ...p,
          memberName: this.formatMaybeFallback(p['memberName'], p['memberNameFallback']),
        });
      case 'device.remove':
        return fmt(s.deviceRemove, {
          ...p,
          memberName: this.formatMaybeFallback(p['memberName'], p['memberNameFallback'], p['deviceNameFallback']),
        });
      case 'device.revoke':
        return fmt(s.deviceRevoke, {
          ...p,
          memberName: this.formatMaybeFallback(p['memberName'], p['memberNameFallback'], p['deviceNameFallback']),
        });
      case 'member.remove':
        return fmt(s.memberRemove, {
          ...p,
          memberName: this.formatMaybeFallback(p['memberName'], p['memberNameFallback']),
        });
      case 'task.create': {
        const stageLabel = this.localizeStage(p['stage']);
        if (p['assignee']) {
          const assignee = this.formatMaybeFallback(p['assignee'], p['assigneeFallback']);
          return fmt(s.taskCreateAssigned, { ...p, stageLabel, assignee });
        }
        return fmt(s.taskCreateStage, { ...p, stageLabel });
      }
      case 'task.update': {
        const tc = copy.taskChanges;
        const parts: string[] = [];
        if (p['prevStage'] && p['nextStage']) {
          parts.push(
            fmt(tc.status, {
              from: this.localizeStage(p['prevStage']),
              to: this.localizeStage(p['nextStage']),
            })
          );
        }
        if (p['assigneeCleared']) {
          parts.push(fmt(tc.assignee, { name: tc.unassigned }));
        } else if (p['assigneeChange']) {
          const name = this.formatMaybeFallback(p['assigneeChange'], p['assigneeFallback']);
          parts.push(fmt(tc.assignee, { name }));
        }
        if (p['renamed']) parts.push(tc.renamed);
        if (p['notesEdited']) parts.push(tc.notesEdited);
        if (p['issueChange'] === 'linked') parts.push(tc.issueLinked);
        else if (p['issueChange'] === 'unlinked') parts.push(tc.issueUnlinked);
        if (p['topicCleared']) parts.push(tc.topicCleared);
        else if (p['topicChange']) parts.push(fmt(tc.topicSet, { tag: p['topicChange'] }));
        return parts.length > 0
          ? fmt(s.taskUpdateDetail, { ...p, detail: parts.join(', ') })
          : fmt(s.taskUpdate, p);
      }
      case 'task.remove':
        return fmt(s.taskRemove, p);
      case 'decision.open': {
        const options = Number(p['options'] ?? 0);
        const optionsLabel = this.auditCopy.plural(copy.counts.options, options, { n: options });
        return fmt(s.decisionOpen, { ...p, optionsLabel });
      }
      case 'decision.revise': {
        const options = Number(p['options'] ?? 0);
        const optionsLabel = this.auditCopy.plural(copy.counts.options, options, { n: options });
        return fmt(s.decisionRevise, { ...p, optionsLabel });
      }
      case 'decision.close':
        if (p['result'] === 'decided') return fmt(s.decisionCloseDecided, p);
        if (p['result'] === 'draw') return fmt(s.decisionCloseDraw, p);
        return fmt(s.decisionCloseNoVotes, p);
      case 'decision.withdraw':
        return fmt(s.decisionWithdraw, p);
      case 'decision.vote':
        return p['choice'] ? fmt(s.decisionVote, p) : fmt(s.decisionVoteCleared, p);
      case 'decision.advise':
        return p['choice'] ? fmt(s.decisionAdvise, p) : fmt(s.decisionVoteCleared, p);
      case 'topic.assign': {
        const kindLabel = this.localizeTargetKind(p['targetKind']);
        return p['tag']
          ? fmt(s.topicAssignKind, { ...p, kindLabel })
          : fmt(s.topicClear, { ...p, kindLabel });
      }
      case 'topic.merge':
        return fmt(s.topicMerge, p);
      case 'topic.undo': {
        const scopeLabel = this.localizeUndoScope(p['scope']);
        const kindLabel = this.localizeTargetKind(p['targetKind']);
        return fmt(s.topicUndo, { ...p, scopeLabel, kindLabel });
      }
      case 'doc.create':
        return fmt(s.docCreate, p);
      case 'doc.delete':
        return fmt(s.docDelete, p);
      case 'doc.restore':
        return fmt(s.docRestore, p);
      case 'doc.move':
        return fmt(s.docMove, p);
      case 'doc.commit':
        return p['message'] ? fmt(s.docCommitMessage, p) : fmt(s.docCommit, p);
      case 'doc.revert':
        return p['message'] ? fmt(s.docRevertMessage, p) : fmt(s.docRevert, p);
      case 'message.retract':
        return fmt(s.messageRetract, p);
      case 'security.equivocation':
        return fmt(s.securityEquivocation, p);
      case 'message.post': {
        if (p['preview']) return fmt(s.messagePost, p);
        const attachments = Number(p['attachments'] ?? 0);
        if (attachments > 0) {
          const attachmentsLabel = this.auditCopy.plural(copy.counts.attachments, attachments, { n: attachments });
          return fmt(s.messagePostEmpty, { ...p, attachmentsLabel });
        }
        return s.messagePostEmptyPlain;
      }
      case 'message.retracted-stub':
        return fmt(s.messageRetractedStub, p);
      default:
        return entry.summary;
    }
  }

  protected formatProof(entry: AuditEntry): string {
    return entry.proof ? JSON.stringify(entry.proof) : '';
  }

  protected async downloadJsonl(): Promise<void> {
    const current = this.trail();
    const snap = this.snapshot();
    const data = this.data;
    const roomId = data?.roomId;
    if (!current || !roomId || this.exporting()) return;
    this.exporting.set(true);
    this.exportError.set(false);
    try {
      const signAudit = this.canSignExport() ? this.plane.signAudit?.bind(this.plane) : undefined;
      const signFn = signAudit
        ? async (value: unknown) => {
            const sig = await signAudit(roomId, value);
            if (!sig) throw new Error('Signing failed');
            return sig;
          }
        : undefined;
      // Never silently downgrade to unsigned when signing is available and fails.
      const exported = await exportAuditJsonl(current, {
        exporterDeviceId: snap?.selfDeviceId,
        exporterMemberId: snap?.selfMemberId,
        includeMessages: this.includeMessages(),
        includeProofs: this.includeProofs(),
        rosterChain: this.includeProofs() ? snap?.rosterHistory : undefined,
        ...(signFn ? { sign: signFn } : {}),
      });
      this.triggerDownload(exported.content, this.exportFilename(roomId, 'jsonl'), 'application/x-ndjson;charset=utf-8');
      const noticeTpl = exported.signed ? this.t().exportedJsonlNotice : this.t().exportedJsonlUnsignedNotice;
      data.onNotice?.(this.auditCopy.format(noticeTpl, { count: exported.eventCount }));
    } catch {
      this.exportError.set(true);
    } finally {
      this.exporting.set(false);
    }
  }

  protected downloadCsv(): void {
    const current = this.trail();
    const data = this.data;
    const roomId = data?.roomId;
    if (!current || !roomId || this.exporting()) return;
    this.exporting.set(true);
    this.exportError.set(false);
    try {
      const csv = exportAuditCsv(current, {
        includeMessages: this.includeMessages(),
        includeProofs: this.includeProofs(),
      });
      this.triggerDownload(csv, this.exportFilename(roomId, 'csv'), 'text/csv;charset=utf-8');
      data.onNotice?.(
        this.auditCopy.format(this.t().exportedCsvNotice, { count: current.entries.length })
      );
    } catch {
      this.exportError.set(true);
    } finally {
      this.exporting.set(false);
    }
  }

  protected close(): void {
    this.ref.close();
  }

  private exportFilename(roomId: string, ext: 'jsonl' | 'csv'): string {
    const stamp = new Date().toISOString().slice(0, 10);
    return `room-audit-${roomId.slice(0, 8)}-${stamp}.${ext}`;
  }

  private triggerDownload(content: string, filename: string, mimeType: string): void {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    this.blobUrls.push(url);
    const link = this.doc.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    this.doc.body.appendChild(link);
    link.click();
    link.remove();
  }
}
