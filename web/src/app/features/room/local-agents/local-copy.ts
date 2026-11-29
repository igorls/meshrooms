import { Injectable, inject } from '@angular/core';
import type { TranslationNamespaces } from '@angular-translation-service/core';
import { Copy } from '../../../platform/i18n/copy';
import type {
  AgentBinding,
  AgentRoom,
  HarnessScan,
  HarnessSession,
} from './local-agents.model';

export type LocalText = TranslationNamespaces['local'];

const REASON_MAP: Readonly<Partial<Record<string, keyof LocalText['reason']>>> = {
  'not-found': 'notFound',
  'version-command-failed': 'versionCommandFailed',
  'unsupported-version': 'unsupportedVersion',
  'listing-command-failed': 'listingCommandFailed',
  'unsupported-schema': 'unsupportedSchema',
};

@Injectable()
export class LocalCopy {
  private readonly copy = inject(Copy);

  readonly common = this.copy.select('common');
  readonly text = this.copy.select('local');

  format(template: string, params: Record<string, string | number>): string {
    return this.copy.format(template, params);
  }

  plural(
    forms: { readonly '=0'?: string; readonly one?: string; readonly many?: string; readonly other: string },
    count: number,
    params: Record<string, string | number> = {}
  ): string {
    return this.copy.plural(forms, count, params);
  }

  reasonText(reason: string | undefined): string | undefined {
    if (!reason) return undefined;
    const key = REASON_MAP[reason];
    return key ? this.text().reason[key] : reason;
  }

  harnessOption(h: HarnessScan): string {
    const t = this.text();
    if (h.harness === 'exec') return this.format(t.harnessInApp, { label: h.label });
    if (!h.detected) return this.format(t.harnessNotFound, { label: h.label });
    if (h.enabled === false) return this.format(t.harnessNotAvailable, { label: h.label });
    if (!h.sessionsAvailable && h.reason) {
      return this.format(t.harnessWithReason, {
        label: h.label,
        reason: this.reasonText(h.reason) ?? h.reason,
      });
    }
    return h.label;
  }

  roomStateLine(room: AgentRoom): string {
    const r = this.text().roomState;
    if (room.state === 'waiting') return r.waiting;
    if (room.state === 'closed') return r.closed;
    if (room.state === 'removed') return r.removed;
    if (room.runner === 'down') return r.connecting;
    return r.inRoom;
  }

  bindingLines(binding: AgentBinding): readonly string[] {
    const b = this.text().binding;
    if (binding.state === 'starting') return [b.starting];
    if (binding.state === 'failed') {
      const primary =
        binding.reason === 'bootstrap-failed'
          ? b.bootstrapFailed
          : binding.reason === 'bind-refused'
            ? b.bindRefused
            : b.notFinished;
      return binding.error ? [primary, binding.error] : [primary];
    }
    if (binding.wakes === 'unbound') return [b.unbound];
    if (binding.wakes === 'on') {
      const line =
        binding.delivery === 'desktop'
          ? b.onDesktop
          : binding.kind === 'existing'
            ? b.onExisting
            : b.onNew;
      return binding.session ? [line, binding.session] : [line];
    }
    if (binding.wakes === 'paused') {
      return binding.session ? [b.paused, binding.session] : [b.paused];
    }
    if (binding.wakes === 'halted') {
      const note = binding.error ?? binding.session;
      return note ? [b.halted, note] : [b.halted];
    }
    const note = binding.offReason ?? binding.session;
    return note ? [b.off, note] : [b.off];
  }

  lastActive(session: HarnessSession, now: number): string | undefined {
    const t = this.text();
    if (session.lastActiveAt) {
      const at = Date.parse(session.lastActiveAt);
      if (Number.isFinite(at)) {
        const ms = Math.max(0, now - at);
        if (ms < 60_000) return t.activeJustNow;
        const minutes = Math.round(ms / 60_000);
        const age =
          minutes < 60
            ? this.format(t.durationMinutes, { n: minutes })
            : Math.round(minutes / 60) < 48
              ? this.format(t.durationHours, { n: Math.round(minutes / 60) })
              : this.format(t.durationDays, { n: Math.round(minutes / 1440) });
        return this.format(t.activeAgo, { age });
      }
    }
    return session.lastActiveLabel ? this.format(t.activeLabel, { label: session.lastActiveLabel }) : undefined;
  }
}
