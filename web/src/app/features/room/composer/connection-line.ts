import { Component, computed, inject, input } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';

@Component({
  selector: 'mr-connection-line',
  templateUrl: './connection-line.html',
  styleUrl: './connection-line.css',
})
export class ConnectionLine {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly connectedCount = input<number>(0);
  readonly syncPaused = input(false);
  readonly deviceCount = input<number>(0);
  readonly connectionProblem = input<boolean>(false);
  readonly signInRequired = input<boolean>(false);
  readonly upgradeRequired = input<boolean>(false);

  protected readonly isAlert = computed(() => this.upgradeRequired() || this.connectionProblem() || this.syncPaused());

  protected readonly isConnected = computed(
    () => !this.isAlert() && this.connectedCount() > 0
  );

  protected readonly label = computed(() => {
    const c = this.text().composer;
    if (this.upgradeRequired()) return c.connectionUpgrade;
    if (this.connectionProblem()) {
      return this.signInRequired() ? c.connectionSignIn : c.connectionReconnecting;
    }
    if (this.syncPaused()) return c.connectionPaused;
    const n = this.connectedCount();
    if (n > 0) return this.copy.plural(c.connectionConnected, n);
    if (this.deviceCount() > 1) return c.connectionWaiting;
    return c.connectionFirst;
  });
}
