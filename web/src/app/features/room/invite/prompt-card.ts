import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import type { AgentLinkState } from '@domain/browser/invite-state';
import { Button } from '../../../ui/button/button';
import { Countdown } from '../../../ui/countdown/countdown';
import { Icon } from '../../../ui/icon/icon';
import { InviteCopy } from './invite-copy';

@Component({
  selector: 'mr-prompt-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Countdown, Icon],
  templateUrl: './prompt-card.html',
  styleUrl: './prompt-card.css',
})
export class PromptCard {
  private readonly copy = inject(InviteCopy);

  readonly name = input.required<string>();
  readonly linkOnly = input<boolean>(false);
  readonly state = input.required<AgentLinkState>();
  readonly preview = input.required<string>();
  readonly secretText = input<string | undefined>(undefined);
  readonly expiresAt = input<number | undefined>(undefined);

  protected readonly text = this.copy.text;
  protected readonly expanded = signal(false);

  protected readonly spent = computed(() => {
    const s = this.state();
    return s === 'used' || s === 'joined' || s === 'expired';
  });

  protected readonly cardClass = computed(() =>
    this.spent() ? 'mr-prompt-card is-spent' : 'mr-prompt-card'
  );

  protected readonly cardTitle = computed(() => {
    const a = this.text().agent;
    return this.copy.format(this.linkOnly() ? a.cardTitleLink : a.cardTitlePrompt, {
      name: this.name(),
    });
  });

  protected readonly cardSubtitle = computed(() => {
    const a = this.text().agent;
    return this.linkOnly() ? a.cardSubtitleLink : a.cardSubtitlePrompt;
  });

  protected readonly pillClass = computed(() => {
    const s = this.state();
    if (s === 'expired') return 'mr-pill mr-pill--warn';
    if (s === 'used' || s === 'joined') return 'mr-pill mr-pill--accent';
    return 'mr-pill';
  });

  protected readonly pillIcon = computed<'clock' | 'check' | 'info'>(() => {
    const s = this.state();
    if (s === 'expired') return 'clock';
    if (s === 'used' || s === 'joined') return 'check';
    return 'info';
  });

  protected readonly pillLabel = computed(() => {
    const a = this.text().agent;
    const s = this.state();
    if (s === 'expired') return a.pillExpired;
    if (s === 'used' || s === 'joined') return a.pillUsed;
    return a.pillSecret;
  });

  protected readonly displayedCode = computed(() => {
    const full = this.secretText();
    if (this.expanded() && full) return full;
    return this.preview();
  });

  protected readonly toggleLabel = computed(() => {
    const a = this.text().agent;
    if (this.linkOnly()) {
      return this.expanded() ? a.hideFullLink : a.showFullLink;
    }
    return this.expanded() ? a.hideFullPrompt : a.showFullPrompt;
  });

  protected toggleExpand(): void {
    this.expanded.update(v => !v);
  }
}
