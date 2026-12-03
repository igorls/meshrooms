import { Component, computed, inject, input, output } from '@angular/core';
import { deviceFingerprint, type BrowserMember, type JoinRequest } from '@domain/browser/protocol';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';
import { CodeDisplay } from '../../../ui/code-display/code-display';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export interface JoinRequestDecision {
  readonly requestId: string;
  readonly admit: boolean;
  readonly block?: boolean;
}

@Component({
  selector: 'mr-join-requests',
  imports: [Button, CodeDisplay, Tooltip],
  templateUrl: './join-requests.html',
  styleUrl: './join-requests.css',
})
export class JoinRequests {
  private readonly copy = inject(Copy);

  protected readonly text = this.copy.select('room');

  readonly isHost = input<boolean>(false);
  readonly requests = input<readonly JoinRequest[]>([]);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly busy = input<boolean>(false);

  readonly decide = output<JoinRequestDecision>();

  protected readonly liveText = computed(() => {
    if (!this.isHost()) return '';
    const count = this.requests().length;
    if (count === 0) return '';
    return this.copy.plural(this.text().requests.liveCount, count);
  });

  protected displayName(req: JoinRequest): string {
    if (req.linkedMemberId) {
      return this.members().find(m => m.id === req.linkedMemberId)?.name || req.name;
    }
    return req.name;
  }

  protected kindLabel(req: JoinRequest): string {
    const r = this.text().requests;
    if (req.kind === 'person') return r.newPerson;
    if (req.kind === 'agent') {
      const operator =
        this.members().find(m => m.id === req.operatorId)?.name || r.formerMember;
      return this.copy.format(r.agentOperatedBy, { operator });
    }
    return req.linkedMemberId ? r.confirmedCompanion : r.waitingConfirmation;
  }

  protected keyLabel(req: JoinRequest): string {
    return this.copy.format(this.text().requests.keyLabel, {
      fingerprint: deviceFingerprint(req.device.id),
    });
  }

  protected keyTitle(req: JoinRequest): string {
    return this.copy.format(this.text().requests.keyTitle, {
      fingerprint: deviceFingerprint(req.device.id),
    });
  }
}
