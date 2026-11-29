import { Component, computed, inject, input, output } from '@angular/core';
import type { AgentAppEntry, CodexDelivery } from '@domain/browser/agent-app-listing';
import { CheckboxRow } from '../../ui/checkbox-row/checkbox-row';
import { Disclosure } from '../../ui/disclosure/disclosure';
import { Facts } from '../../ui/facts/facts';
import { Notice } from '../../ui/notice/notice';
import { Select } from '../../ui/select/select';
import type { SelectOption } from '../../ui/select/select.model';
import { DevicesCopy } from './devices-copy';
import type { HarnessId } from './devices.model';

@Component({
  selector: 'mr-agent-app-card',
  imports: [CheckboxRow, Disclosure, Facts, Notice, Select],
  templateUrl: './agent-app-card.html',
  styleUrl: './agent-app-card.css',
})
export class AgentAppCard {
  private readonly devicesCopy = inject(DevicesCopy);

  readonly app = input.required<AgentAppEntry>();
  readonly busy = input<boolean>(false);

  readonly configure = output<{
    readonly id: HarnessId;
    readonly enabled: boolean;
    readonly codexDelivery?: CodexDelivery;
  }>();

  protected readonly t = this.devicesCopy.text;

  protected readonly isDesktopCodex = computed(() => {
    const entry = this.app();
    return entry.id === 'codex' && entry.codexDelivery === 'desktop';
  });

  protected readonly isDetected = computed(() => {
    const entry = this.app();
    return this.isDesktopCodex() ? !!entry.desktop?.available : !!entry.scan?.detected;
  });

  protected readonly glyph = computed(() => {
    switch (this.app().id) {
      case 'codex':
        return 'C';
      case 'claude':
        return '✳';
      case 'hermes':
        return 'H';
      case 'agy':
        return 'A';
      case 'exec':
        return '›_';
    }
  });

  protected readonly statusLabel = computed(() => {
    const entry = this.app();
    const copy = this.t().localMachine.appStatus;
    if (!entry.enabled) return copy.disabled;
    if (entry.id === 'exec') return copy.customSetup;
    if (this.isDetected()) {
      return this.isDesktopCodex() ? copy.desktopAvailable : copy.detected;
    }
    return copy.setupNeeded;
  });

  protected readonly subtitle = computed(() => {
    const entry = this.app();
    const copy = this.t().localMachine;
    if (entry.scan?.version) {
      return this.devicesCopy.format(copy.versionLabel, { version: entry.scan.version });
    }
    if (entry.id === 'exec') return copy.customHarnessHint;
    if (this.isDesktopCodex() && this.isDetected()) return copy.desktopConnectionHint;
    return copy.noVersionHint;
  });

  protected readonly enableAriaLabel = computed(() =>
    this.devicesCopy.format(this.t().localMachine.enableLabel, { label: this.app().label })
  );

  protected readonly deliveryOptions = computed<readonly SelectOption<CodexDelivery>[]>(() => {
    const copy = this.t().localMachine;
    return [
      { value: 'desktop', label: copy.deliveryDesktop },
      { value: 'headless', label: copy.deliveryHeadless },
    ];
  });

  protected onToggleEnabled(enabled: boolean): void {
    const entry = this.app();
    this.configure.emit({
      id: entry.id,
      enabled,
      ...(entry.id === 'codex' ? { codexDelivery: entry.codexDelivery ?? 'desktop' } : {}),
    });
  }

  protected onCodexDeliveryChange(mode: CodexDelivery | null): void {
    if (!mode) return;
    const entry = this.app();
    this.configure.emit({
      id: entry.id,
      enabled: entry.enabled,
      codexDelivery: mode,
    });
  }
}
