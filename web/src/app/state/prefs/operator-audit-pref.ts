import { Service } from '@angular/core';
import type { OperatorAuditEntry } from '@domain/browser/operator-requests';
import { STORAGE_PREFIXES } from './storage-names';

const OPERATOR_REQUEST_MAX_HISTORY = 50;
const OPERATOR_REQUEST_HISTORY_TTL_MS = 24 * 60 * 60_000;

function isAuditEntry(value: unknown): value is OperatorAuditEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['requestId'] === 'string' &&
    typeof v['roomId'] === 'string' &&
    typeof v['agentMemberId'] === 'string' &&
    typeof v['agentDeviceId'] === 'string' &&
    typeof v['operatorId'] === 'string' &&
    typeof v['title'] === 'string' &&
    typeof v['summary'] === 'string' &&
    typeof v['requestedAt'] === 'number' &&
    typeof v['expiresAt'] === 'number' &&
    typeof v['receivedAt'] === 'number' &&
    (v['status'] === 'pending' ||
      v['status'] === 'answered' ||
      v['status'] === 'cancelled' ||
      v['status'] === 'expired') &&
    Array.isArray(v['options'])
  );
}

/**
 * Operator's private local audit log persistence on this device only.
 * Never uploaded, never written to shared room audit logs, bounded to 50 entries / 24h.
 */
@Service()
export class OperatorAuditPref {
  read(deviceId: string, now = Date.now()): OperatorAuditEntry[] {
    if (!deviceId) return [];
    try {
      const raw = localStorage.getItem(`${STORAGE_PREFIXES.operatorAudit}${deviceId}`);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return this.prune(parsed.filter(isAuditEntry), now);
    } catch {
      return [];
    }
  }

  write(deviceId: string, entries: readonly OperatorAuditEntry[], now = Date.now()): void {
    if (!deviceId) return;
    const pruned = this.prune(entries, now);
    const key = `${STORAGE_PREFIXES.operatorAudit}${deviceId}`;
    try {
      if (pruned.length === 0) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, JSON.stringify(pruned));
      }
    } catch {
      // Ignore storage quota or private browsing errors.
    }
  }

  clear(deviceId: string): void {
    if (!deviceId) return;
    try {
      localStorage.removeItem(`${STORAGE_PREFIXES.operatorAudit}${deviceId}`);
    } catch {
      // Ignore storage errors.
    }
  }

  private prune(entries: readonly OperatorAuditEntry[], now: number): OperatorAuditEntry[] {
    const byId = new Map<string, OperatorAuditEntry>();
    for (const entry of entries) {
      if (entry.status === 'pending') continue;
      const settledAt = entry.resolvedAt ?? entry.receivedAt;
      if (now - settledAt >= OPERATOR_REQUEST_HISTORY_TTL_MS) continue;
      const prev = byId.get(entry.requestId);
      if (!prev || (entry.resolvedAt ?? entry.receivedAt) >= (prev.resolvedAt ?? prev.receivedAt)) {
        byId.set(entry.requestId, entry);
      }
    }
    return [...byId.values()]
      .sort((a, b) => (b.resolvedAt ?? b.receivedAt) - (a.resolvedAt ?? a.receivedAt))
      .slice(0, OPERATOR_REQUEST_MAX_HISTORY);
  }
}
