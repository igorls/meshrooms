import { Component, computed, inject, input, linkedSignal } from '@angular/core';
import type { BrowserMember } from '@domain/browser/protocol';
import { bridgeOutdated, bridgeUpdateCommand } from '@domain/browser/versions';
import { Copy } from '../../../platform/i18n/copy';
import { Formatters } from '../../../platform/i18n/formatters';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { Button } from '../../../ui/button/button';
import { CopyField } from '../../../ui/copy-field/copy-field';

/**
 * Tells a person when an agent they operate runs an older bridge than the one the room service names as current (the
 * member's `bridge`, which its runner reports), with the command that updates it on the agent's computer. Only its
 * operator sees it, since only they can run that command; dismissed, it stays away until the next version.
 */
@Component({
  selector: 'mr-bridge-notice',
  imports: [Button, CopyField],
  templateUrl: './bridge-notice.html',
  styleUrl: './bridge-notice.css',
})
export class BridgeNotice {
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);
  private readonly prefs = inject(PrefsStore);

  protected readonly text = this.copy.select('room');

  readonly members = input<readonly BrowserMember[]>([]);
  /** The person looking at the room: only the agents they operate count. */
  readonly selfId = input<string | undefined>(undefined);
  /** The bridge the room service names as current (`currentAgentVersion`). */
  readonly current = input<string | undefined>(undefined);

  protected readonly outdated = computed(() => {
    const me = this.selfId(), current = this.current();
    if (!me || !current) return [];
    return this.members().filter(m => m.role === 'agent' && m.operatorId === me && bridgeOutdated(m.bridge, current));
  });

  private readonly dismissed = linkedSignal({
    source: this.current,
    computation: current => current !== undefined && Boolean(this.prefs.readLocalPref(`bridge-notice-dismissed:${current}`)),
  });

  protected readonly shown = computed(() => this.outdated().length > 0 && !this.dismissed());

  protected readonly title = computed(() => {
    const agents = this.outdated(), list = this.formatters.current().list;
    return this.copy.plural(this.text().notices.bridgeTitle, agents.length, { names: list.format(agents.map(a => a.name)) });
  });

  protected readonly body = computed(() => {
    const agents = this.outdated(), list = this.formatters.current().list;
    const running = [...new Set(agents.map(a => a.bridge as string))];
    return this.copy.plural(this.text().notices.bridgeBody, agents.length, { running: list.format(running), current: this.current() ?? '' });
  });

  protected readonly command = computed(() => bridgeUpdateCommand(this.current() ?? ''));

  protected dismiss(): void {
    const current = this.current();
    if (current === undefined) return;
    this.dismissed.set(true);
    this.prefs.writeLocalPref(`bridge-notice-dismissed:${current}`, true);
  }
}
