import { Component, computed, inject, input, output, signal } from '@angular/core';
import { Button } from '../../ui/button/button';
import { Notice } from '../../ui/notice/notice';
import { Select } from '../../ui/select/select';
import type { SelectOption } from '../../ui/select/select.model';
import { DevicesCopy } from './devices-copy';
import type {
  HarnessSession,
  HermesBindRequest,
  HermesControlRequest,
  HermesRemoteAgent,
} from './devices.model';

/**
 * Room-scoped Hermes automatic-reply controls inside a linked machine screen.
 * Defaults to a new room-only session, offers existing-session opt-in with an explicit transcript warning,
 * routes every bind request through the target machine's native Approvals window, and surfaces lifecycle
 * states (Awaiting approval, Starting, Ready, Paused, Off, Error), Pause / Turn off, and mention-handled checks.
 */
@Component({
  selector: 'mr-hermes-auto-bind',
  imports: [Button, Notice, Select],
  templateUrl: './hermes-auto-bind.html',
  styleUrl: './hermes-auto-bind.css',
})
export class HermesAutoBind {
  private readonly devicesCopy = inject(DevicesCopy);

  readonly machineDevice = input.required<string>();
  readonly machineName = input.required<string>();
  readonly agents = input<readonly HermesRemoteAgent[]>([]);
  readonly sessions = input<readonly HarnessSession[]>([]);
  readonly busy = input<boolean>(false);

  readonly refresh = output<string>();
  readonly bindAgent = output<{ readonly machineDevice: string; readonly request: HermesBindRequest }>();
  readonly controlAgent = output<{ readonly machineDevice: string; readonly request: HermesControlRequest }>();

  protected readonly t = this.devicesCopy.text;

  /** Which room agent currently has its bind chooser open (`${identityId}:${roomId}`), if any. */
  protected readonly openKey = signal<string | null>(null);
  protected readonly bindMode = signal<'new' | 'existing'>('new');
  protected readonly selectedSessionId = signal<string | null>(null);

  protected readonly sessionOptions = computed<readonly SelectOption[]>(() => {
    const untitled = this.t().machines.untitledSession;
    return this.sessions().map(session => ({
      value: session.id,
      label: session.folder
        ? `${session.title || untitled} (${session.folder})`
        : (session.title || untitled),
    }));
  });

  protected readonly existingWarningText = computed(() =>
    this.devicesCopy.format(this.t().hermesAutoBind.modeExistingWarning, { machine: this.machineName() })
  );

  protected readonly awaitingApprovalText = computed(() =>
    this.devicesCopy.format(this.t().hermesAutoBind.awaitingApprovalNotice, { machine: this.machineName() })
  );

  protected agentKey(agent: HermesRemoteAgent): string {
    return `${agent.identityId}:${agent.roomId}`;
  }

  protected roomLabel(agent: HermesRemoteAgent): string {
    return agent.roomTitle || this.devicesCopy.format(this.t().hermesAutoBind.roomFallback, {
      id: agent.roomId.slice(0, 8),
    });
  }

  protected stateLabel(agent: HermesRemoteAgent): string {
    const s = this.t().hermesAutoBind.state;
    switch (agent.state) {
      case 'unbound':
        return s.unbound;
      case 'awaiting-approval':
        return s.awaitingApproval;
      case 'starting':
        return s.starting;
      case 'ready':
        return s.ready;
      case 'paused':
        return s.paused;
      case 'off':
        return s.off;
      case 'error':
        return s.error;
    }
  }

  protected mentionLabel(agent: HermesRemoteAgent): string {
    const m = this.t().hermesAutoBind.mention;
    switch (agent.mention.status) {
      case 'handled':
        return agent.mention.handledCount > 0
          ? this.devicesCopy.format(m.handledCount, { n: agent.mention.handledCount })
          : m.handled;
      case 'pending':
        return m.pending;
      case 'no-mentions':
        return m.noMentions;
      case 'not-listening':
        return m.notListening;
    }
  }

  protected bindingKindLabel(agent: HermesRemoteAgent): string | null {
    const k = this.t().hermesAutoBind.bindingKind;
    if (agent.bindingKind === 'new') return k.new;
    if (agent.bindingKind === 'existing') return k.existing;
    return null;
  }

  protected isChooserOpen(agent: HermesRemoteAgent): boolean {
    return this.openKey() === this.agentKey(agent);
  }

  protected canSubmitBind(): boolean {
    if (this.busy()) return false;
    if (this.bindMode() === 'existing') {
      return !!this.selectedSessionId();
    }
    return true;
  }

  protected openChooser(agent: HermesRemoteAgent): void {
    this.openKey.set(this.agentKey(agent));
    this.bindMode.set('new');
    this.selectedSessionId.set(this.sessions()[0]?.id ?? null);
  }

  protected closeChooser(): void {
    this.openKey.set(null);
  }

  protected setMode(mode: 'new' | 'existing'): void {
    this.bindMode.set(mode);
    if (mode === 'existing' && !this.selectedSessionId()) {
      this.selectedSessionId.set(this.sessions()[0]?.id ?? null);
    }
  }

  protected onSessionSelect(value: string | null): void {
    this.selectedSessionId.set(value);
  }

  protected submitBind(agent: HermesRemoteAgent): void {
    const mode = this.bindMode();
    const sessionId = this.selectedSessionId() ?? undefined;
    if (mode === 'existing' && !sessionId) return;
    this.openKey.set(null);
    this.bindAgent.emit({
      machineDevice: this.machineDevice(),
      request: {
        roomId: agent.roomId,
        identityId: agent.identityId,
        mode,
        ...(mode === 'existing' ? { sessionId } : {}),
      },
    });
  }

  protected onControl(agent: HermesRemoteAgent, action: HermesControlRequest['action']): void {
    this.controlAgent.emit({
      machineDevice: this.machineDevice(),
      request: {
        roomId: agent.roomId,
        identityId: agent.identityId,
        action,
      },
    });
  }

  protected onRefresh(): void {
    this.refresh.emit(this.machineDevice());
  }
}
