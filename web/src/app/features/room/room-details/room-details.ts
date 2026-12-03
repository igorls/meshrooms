import { Tab, TabContent, TabList, TabPanel, Tabs } from '@angular/aria/tabs';
import { Component, computed, inject, input, output } from '@angular/core';
import type { DetailsTab } from '@domain/browser/work-stream';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { PaneCopy } from '../side-pane/shared/shared';
import type { ReplyAuthorLink } from './agent-row';
import { MembersTab } from './members-tab';
import { RulesTab } from './rules-tab';
import { SharedTab, type SharedMessageSource } from './shared-tab';
import { YouTab } from './you-tab';

export { AgentRename } from './agent-rename';
export { AgentRow, type AgentWorkDetail, type ReplyAuthorLink } from './agent-row';
export { FloorControl } from './floor-control';
export { MembersTab } from './members-tab';
export { NotificationLevel } from './notification-level';
export { PersonRow } from './person-row';
export { RulesTab } from './rules-tab';
export { SharedTab, type SharedFileItem, type SharedMessageSource } from './shared-tab';
export { YouTab } from './you-tab';

interface DetailsTabItem {
  readonly id: DetailsTab;
  readonly label: string;
}

@Component({
  selector: 'mr-room-details',
  imports: [Tabs, TabList, Tab, TabPanel, TabContent, MembersTab, SharedTab, RulesTab, YouTab],
  templateUrl: './room-details.html',
  styleUrl: './room-details.css',
})
export class RoomDetails {
  private readonly paneCopy = inject(PaneCopy);
  private readonly sidePanel = inject(SidePanelStore, { optional: true });

  protected readonly t = this.paneCopy.text;

  readonly roomIdInput = input<string | undefined>(undefined);
  readonly tabOverride = input<DetailsTab | undefined>(undefined);
  readonly active = input<boolean>(true);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly replyAuthorsByMember = input<Readonly<Record<string, readonly ReplyAuthorLink[]>>>({});
  readonly sharedMessagesOverride = input<readonly SharedMessageSource[] | null>(null);

  readonly tabChanged = output<DetailsTab>();
  readonly connectAgent = output();
  readonly connectPhone = output();
  readonly desktopPairingActiveChange = output<boolean>();
  readonly openTask = output<string>();
  readonly showMessage = output<string>();
  readonly openSessions = output<string>();
  readonly openAudit = output();
  readonly notice = output<string>();

  protected readonly activeTab = computed<DetailsTab>(
    () => this.tabOverride() ?? this.sidePanel?.panel().tab ?? 'members'
  );

  protected readonly tabs = computed<readonly DetailsTabItem[]>(() => {
    const labels = this.t().roomDetails.tabs;
    return [
      { id: 'members', label: labels.members },
      { id: 'shared', label: labels.shared },
      { id: 'rules', label: labels.rules },
      { id: 'you', label: labels.you },
    ];
  });

  protected onTabChange(next: string | undefined): void {
    if (next === 'members' || next === 'shared' || next === 'rules' || next === 'you') {
      this.tabChanged.emit(next);
      if (this.tabOverride() === undefined) {
        this.sidePanel?.setDetailsTab(next);
      }
    }
  }
}
