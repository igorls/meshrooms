import { ComponentHarness } from '@angular/cdk/testing';

export class StatusDotHarness extends ComponentHarness {
  static hostSelector = 'span[mrStatusDot]';

  async isHiddenFromAria(): Promise<boolean> {
    return (await (await this.host()).getAttribute('aria-hidden')) === 'true';
  }

  async hasState(state: 'online' | 'idle' | 'working' | 'offline'): Promise<boolean> {
    return (await this.host()).hasClass(`mr-status-dot--${state}`);
  }

  async isQuiet(): Promise<boolean> {
    return (await this.host()).hasClass('mr-status-dot--quiet');
  }
}
