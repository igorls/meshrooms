import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { LayoutState } from '../../../platform/layout-state';
import { Button } from '../../../ui/button/button';
import { DIALOG_DATA, DIALOG_REF, type DialogRef, type DialogService } from '../../../ui/dialog/dialog';
import { Icon } from '../../../ui/icon/icon';
import { TabSwitch } from '../../../ui/tab-switch/tab-switch';
import type { TabSwitchOption } from '../../../ui/tab-switch/tab-switch.model';
import { AgentInvite } from './agent-invite';
import { InviteCopy } from './invite-copy';
import { InviteMesh } from './invite-mesh';
import { InviteStage } from './invite-stage';
import type { InviteAgentSeat, InviteDialogData, InviteDialogResult, InviteTab } from './invite.model';
import { PersonInvite } from './person-invite';

export { AgentInvite } from './agent-invite';
export { InviteCopy } from './invite-copy';
export { InviteStage } from './invite-stage';
export type {
  AgentInviteLink,
  InviteDialogData,
  InviteDialogResult,
  InviteTab,
} from './invite.model';
export { PersonInvite } from './person-invite';
export { PromptCard } from './prompt-card';

const TAB_ORDER: readonly InviteTab[] = ['person', 'agent'];

@Component({
  selector: 'mr-invite-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [InviteCopy],
  imports: [Button, Icon, TabSwitch, InviteStage, InviteMesh, PersonInvite, AgentInvite],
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

  protected readonly tab = signal<InviteTab>(this.data.replace ? 'agent' : (this.data.initialTab ?? 'person'));

  /** The agent link being followed, for the room map's seat. */
  protected readonly agentSeat = signal<InviteAgentSeat | null>(null);
  /** Counts room-link copies: each one sends a burst along the room map's link. */
  protected readonly sends = signal(0);

  protected readonly members = computed(
    () => this.data.store?.members() ?? this.data.members ?? []
  );

  protected readonly agentInvites = computed(
    () => this.data.store?.agentInvites() ?? this.data.agentInvites ?? []
  );

  protected readonly handoffs = computed(
    () => this.data.store?.handoffs() ?? this.data.handoffs ?? []
  );

  /** The host chooses whether the agent gets the room's documents and canvas, where not everyone does. */
  protected readonly offerShare = computed(() => this.data.host && !!this.data.store?.canOfferWorkspace());
  /** Likewise its earlier messages, tasks and decisions. */
  protected readonly offerHistory = computed(() => this.data.host && !!this.data.store?.canOfferHistory());

  /** The agent being replaced, when the dialog was opened from Room settings, Members → Replace agent. */
  protected readonly replace = computed(() => {
    const target = this.data.replace;
    if (!target) return undefined;
    // Its current name: the operator may have renamed it while the dialog was open.
    const name = this.members().find(m => m.id === target.memberId)?.name ?? target.name;
    return { memberId: target.memberId, name };
  });

  protected readonly dialogClasses = computed(
    () => `mr-invite-dialog is-tone-${this.tab()}${this.reducedMotion() ? ' is-reduced-motion' : ''}`
  );

  protected readonly dialogTitle = computed(() => {
    const t = this.text();
    const replace = this.replace();
    if (replace) return this.copy.format(t.replace.title, { name: replace.name });
    const roomTitle = this.data.roomTitle || t.titleFallback;
    return this.copy.format(t.title, { title: roomTitle });
  });

  protected readonly dialogSubtitle = computed(() =>
    this.replace() ? this.text().replace.subtitle : this.text().subtitle
  );

  protected readonly tabOptions = computed<readonly TabSwitchOption<InviteTab>[]>(() => {
    const tabs = this.text().tabs;
    return [
      {
        value: 'person',
        label: tabs.person.label,
        compactLabel: tabs.person.compactLabel,
        description: tabs.person.description,
        icon: 'person-add',
        tone: 'person',
      },
      {
        value: 'agent',
        label: tabs.agent.label,
        compactLabel: tabs.agent.compactLabel,
        description: tabs.agent.description,
        icon: 'terminal',
        tone: 'agent',
      },
    ];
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

  protected personCopied(text: string): void {
    this.emitNotice(text);
    if (text === this.text().person.copiedStatus) this.sends.update(n => n + 1);
  }

  protected openLocalAgents(): void {
    this.data.onOpenLocalAgents?.();
    this.dialogRef.close({ action: 'local-agents' });
  }

  protected connectPhone(): void {
    this.data.onConnectPhone?.();
    this.dialogRef.close({ action: 'connect-phone' });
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
