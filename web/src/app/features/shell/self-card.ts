import { CdkOverlayOrigin } from '@angular/cdk/overlay';
import { Component, computed, inject, input, output, signal } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { Avatar, type MemberView } from '../../ui/avatar/avatar';
import { Button } from '../../ui/button/button';
import { Icon } from '../../ui/icon/icon';
import { Popover } from '../../ui/popover/popover';
import { LocalePicker } from './locale-picker';
import { ThemePicker } from './theme-picker';

@Component({
  selector: 'mr-self-card',
  imports: [CdkOverlayOrigin, Popover, Avatar, Button, Icon, LocalePicker, ThemePicker],
  templateUrl: './self-card.html',
  styleUrl: './self-card.css',
  host: {
    class: 'mr-self-card',
    '[class.is-collapsed]': 'collapsed()',
  },
})
export class SelfCard {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('common');

  readonly member = input<MemberView | null>(null);
  readonly fallbackName = input<string>('');
  /** In an open room: the caption names the role there, and the phone pairing it offers. Elsewhere it names this device. */
  readonly inRoom = input<boolean>(true);
  readonly isHost = input<boolean>(false);
  readonly isLocal = input<boolean>(false);
  readonly collapsed = input<boolean>(false);

  readonly connectPhone = output();

  protected readonly prefsOpen = signal(false);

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
    return this.isHost() ? t.roomHost : t.roomMember;
  });

  protected togglePrefs(): void {
    this.prefsOpen.update(open => !open);
  }

  protected closePrefs(): void {
    this.prefsOpen.set(false);
  }
}
