import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { Clock } from '../../../platform/clock';
import { Button } from '../../../ui/button/button';
import { LocalCopy } from './local-copy';
import type { HarnessSession, SessionListing } from './local-agents.model';

@Component({
  selector: 'mr-sessions-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button],
  templateUrl: './sessions-list.html',
  styleUrl: './sessions-list.css',
})
export class SessionsList {
  private readonly copy = inject(LocalCopy);
  private readonly clock = inject(Clock);

  readonly harnessLabel = input.required<string>();
  readonly listing = input<SessionListing | null>(null);
  readonly loading = input<boolean>(false);
  readonly busy = input<boolean>(false);

  readonly pickSession = output<HarnessSession>();

  protected readonly text = this.copy.text;

  protected readonly groupLabel = computed(() =>
    this.copy.format(this.text().sessionsGroupLabel, { label: this.harnessLabel() })
  );

  protected readonly readingLabel = computed(() =>
    this.copy.format(this.text().readingSessions, { label: this.harnessLabel() })
  );

  protected readonly emptyLabel = computed(() =>
    this.copy.format(this.text().noSessionsYet, { label: this.harnessLabel() })
  );

  protected readonly unavailableLabel = computed(() => {
    const t = this.text();
    const reason = this.copy.reasonText(this.listing()?.reason);
    return reason
      ? this.copy.format(t.sessionsUnavailableReason, { label: this.harnessLabel(), reason })
      : this.copy.format(t.sessionsUnavailable, { label: this.harnessLabel() });
  });

  protected readonly truncatedLabel = computed(() =>
    this.copy.format(this.text().sessionsTruncated, {
      n: this.listing()?.sessions.length ?? 0,
    })
  );

  protected metaLine(session: HarnessSession): string {
    const parts: string[] = [];
    if (session.folder) parts.push(session.folder);
    const active = this.copy.lastActive(session, this.clock.minute());
    if (active) parts.push(active);
    return parts.join(' · ');
  }

  protected useAria(session: HarnessSession): string {
    const t = this.text();
    return this.copy.format(t.useSessionAria, {
      title: session.title || t.untitledSession,
    });
  }
}
