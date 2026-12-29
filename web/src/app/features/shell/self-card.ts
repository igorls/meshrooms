import { Component, computed, inject, input, output } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { PwaService } from '../../platform/pwa.service';
import { Avatar, type MemberView } from '../../ui/avatar/avatar';
import { Button } from '../../ui/button/button';
import { Icon } from '../../ui/icon/icon';
import { Tooltip } from '../../ui/tooltip/tooltip';

@Component({
  selector: 'mr-self-card',
  imports: [Avatar, Button, Icon, Tooltip],
  templateUrl: './self-card.html',
  styleUrl: './self-card.css',
  host: {
    class: 'mr-self-card',
    '[class.is-collapsed]': 'collapsed()',
  },
})
export class SelfCard {
  private readonly copy = inject(Copy);
  protected readonly pwa = inject(PwaService);
  protected readonly text = this.copy.select('common');

  readonly member = input<MemberView | null>(null);
  readonly fallbackName = input<string>('');
  /** In an open room: the caption names the role there, and the phone pairing it offers. Elsewhere it names this device. */
  readonly inRoom = input<boolean>(true);
  readonly canConnectPhone = input<boolean>(false);
  readonly isHost = input<boolean>(false);
  readonly isAdmin = input<boolean>(false);
  readonly isLocal = input<boolean>(false);
  readonly collapsed = input<boolean>(false);

  readonly connectPhone = output();
  /** Settings were asked for: the shell opens them. */
  readonly settings = output();

  protected readonly displayMember = computed<MemberView>(() => {
    const m = this.member();
    if (m) return m;
    return {
      id: 'self',
      name: this.fallbackName() || this.text().notices.someone,
      role: 'human',
    };
  });

  protected readonly caption = computed(() => {
    const t = this.text().shell;
    if (!this.inRoom()) return this.isLocal() ? t.selfLocal : t.selfHosted;
    if (this.isHost()) return t.roomHost;
    return this.isAdmin() ? t.roomAdmin : t.roomMember;
  });

  protected readonly showInstall = computed(
    () => !this.isLocal() && !this.collapsed() && this.pwa.canInstall()
  );

  protected installApp(): void {
    void this.pwa.promptInstall();
  }

  protected dismissInstall(): void {
    this.pwa.dismissInstall();
  }
}
