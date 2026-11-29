import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { LayoutState } from '../../../platform/layout-state';
import { Button } from '../../../ui/button/button';
import { DIALOG_DATA, DIALOG_REF, type DialogRef, type DialogService } from '../../../ui/dialog/dialog';
import { Icon } from '../../../ui/icon/icon';
import { TabSwitch } from '../../../ui/tab-switch/tab-switch';
import type { TabSwitchOption } from '../../../ui/tab-switch/tab-switch.model';
import { PhonePairing } from '../../phone/phone';
import { AgentInvite } from './agent-invite';
import { InviteCopy } from './invite-copy';
import { InviteStage } from './invite-stage';
import type { InviteDialogData, InviteDialogResult, InviteTab } from './invite.model';
import { PersonInvite } from './person-invite';

export { AgentInvite } from './agent-invite';
export { InviteCopy } from './invite-copy';
export { InviteStage } from './invite-stage';
export type {
  AgentInviteLink,
  InviteDialogData,
  InviteDialogResult,
  InviteTab,
  PhoneTabData,
} from './invite.model';
export { PersonInvite } from './person-invite';
export { PromptCard } from './prompt-card';

const TAB_ORDER: readonly InviteTab[] = ['person', 'agent', 'phone'];

@Component({
  selector: 'mr-invite-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [InviteCopy],
  imports: [Button, Icon, TabSwitch, InviteStage, PersonInvite, AgentInvite, PhonePairing],
  templateUrl: './invite-dialog.html',
  styleUrl: './invite-dialog.css',
})
export class InviteDialog {
  protected readonly data = inject<InviteDialogData>(DIALOG_DATA);
  private readonly dialogRef = inject<DialogRef<InviteDialogResult>>(DIALOG_REF);
  private readonly layout = inject(LayoutState);
  private readonly copy = inject(InviteCopy);

  protected readonly reducedMotion = this.layout.reducedMotion;
  protected readonly text = this.copy.text;
  protected readonly common = this.copy.common;

  protected readonly tab = signal<InviteTab>(
    this.data.initialTab === 'phone' && !this.data.phone ? 'person' : (this.data.initialTab ?? 'person')
  );

  protected readonly members = computed(
    () => this.data.store?.members() ?? this.data.members ?? []
  );

  protected readonly agentInvites = computed(
    () => this.data.store?.agentInvites() ?? this.data.agentInvites ?? []
  );

  protected readonly dialogClasses = computed(
    () => `mr-invite-dialog is-tone-${this.tab()}${this.reducedMotion() ? ' is-reduced-motion' : ''}`
  );

  protected readonly dialogTitle = computed(() => {
    const t = this.text();
    const roomTitle = this.data.roomTitle || t.titleFallback;
    return this.copy.format(t.title, { title: roomTitle });
  });

  protected readonly dialogSubtitle = computed(() => {
    const t = this.text();
    return this.data.phone ? t.subtitleWithPhone : t.subtitleNoPhone;
  });

  protected readonly tabOptions = computed<readonly TabSwitchOption<InviteTab>[]>(() => {
    const tabs = this.text().tabs;
    const base: TabSwitchOption<InviteTab>[] = [
      {
        value: 'person',
        label: tabs.person.label,
        description: tabs.person.description,
        tone: 'person',
      },
      {
        value: 'agent',
        label: tabs.agent.label,
        description: tabs.agent.description,
        tone: 'agent',
      },
    ];
    if (this.data.phone) {
      base.push({
        value: 'phone',
        label: tabs.phone.label,
        description: tabs.phone.description,
        tone: 'phone',
      });
    }
    return base;
  });

  protected panelClass(panel: InviteTab): string {
    const activeIdx = TAB_ORDER.indexOf(this.tab());
    const panelIdx = TAB_ORDER.indexOf(panel);
    if (panelIdx === activeIdx) return 'mr-invite-stage__panel is-active';
    return panelIdx < activeIdx
      ? 'mr-invite-stage__panel is-before'
      : 'mr-invite-stage__panel is-after';
  }

  protected emitNotice(text: string): void {
    this.data.onNotice?.(text);
  }

  protected openLocalAgents(): void {
    this.data.onOpenLocalAgents?.();
    this.dialogRef.close({ action: 'local-agents' });
  }

  protected usePhoneCode(): void {
    this.data.phone?.onUseCode?.();
    this.data.onNavigatePhoneCode?.();
    this.dialogRef.close({ action: 'phone-code' });
  }

  protected close(action: InviteDialogResult['action']): void {
    this.dialogRef.close({ action });
  }
}

export function openInviteDialog(
  dialogs: DialogService,
  data: InviteDialogData
): DialogRef<InviteDialogResult> {
  return dialogs.open<InviteDialog, InviteDialogData, InviteDialogResult>(InviteDialog, {
    data,
    size: 'invite',
    presentation: 'sheet-compact',
    labelledBy: 'mr-invite-dialog-title',
  });
}
