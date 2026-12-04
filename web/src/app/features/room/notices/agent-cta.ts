import { Component, computed, inject, input, linkedSignal, output } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { Button } from '../../../ui/button/button';

@Component({
  selector: 'mr-agent-cta',
  imports: [Button],
  templateUrl: './agent-cta.html',
  styleUrl: './agent-cta.css',
})
export class AgentCta {
  private readonly copy = inject(Copy);
  private readonly prefs = inject(PrefsStore);

  protected readonly text = this.copy.select('room');

  readonly roomId = input.required<string>();
  readonly admitted = input<boolean>(false);
  readonly selfIsHuman = input<boolean>(false);
  readonly hasAgentInvite = input<boolean>(false);
  readonly hasOwnAgent = input<boolean>(false);
  /** An empty room already offers to connect an agent in its own empty state, so the banner waits for the first message. */
  readonly hasMessages = input<boolean>(false);
  /** Needs you or Since you were away is showing: those come first, and the banner waits until they are cleared. */
  readonly attentionShown = input<boolean>(false);

  readonly connectAgent = output();

  private readonly dismissed = linkedSignal({
    source: this.roomId,
    computation: id => Boolean(this.prefs.readLocalPref(`agent-cta-dismissed:${id}`)),
  });

  protected readonly shown = computed(
    () =>
      this.admitted() &&
      this.hasMessages() &&
      !this.attentionShown() &&
      this.selfIsHuman() &&
      !this.dismissed() &&
      !this.hasAgentInvite() &&
      !this.hasOwnAgent()
  );

  protected dismiss(): void {
    this.dismissed.set(true);
    this.prefs.writeLocalPref(`agent-cta-dismissed:${this.roomId()}`, true);
  }
}
