import { Component, inject, input, output } from '@angular/core';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { Avatar } from '../../../ui/avatar/avatar';
import { Button } from '../../../ui/button/button';
import { StatusDot } from '../../../ui/status-dot/status-dot';
import { AgentStripCopy } from './agent-strip-copy';
import type { AgentCardView } from './agent-strip.model';
import { Tooltip } from '../../../ui/tooltip/tooltip';

@Component({
  selector: 'mr-agent-card',
  imports: [AgentMark, Avatar, Button, StatusDot, Tooltip],
  templateUrl: './agent-card.html',
  styleUrl: './agent-card.css',
  host: {
    class: 'mr-agent-card is-working',
    '[attr.title]': 'card().title',
  },
})
export class AgentCard {
  private readonly stripCopy = inject(AgentStripCopy);

  protected readonly t = this.stripCopy.text;

  readonly card = input.required<AgentCardView>();
  readonly compact = input<boolean>(false);

  readonly openTask = output<string>();
  readonly openMessage = output<string>();
}
