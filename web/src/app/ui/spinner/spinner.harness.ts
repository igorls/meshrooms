import { ComponentHarness } from '@angular/cdk/testing';

export class SpinnerHarness extends ComponentHarness {
  static hostSelector = 'span[mrSpinner]';

  async isPaused(): Promise<boolean> {
    return (await this.host()).hasClass('mr-spinner--paused');
  }

  async isHiddenFromAria(): Promise<boolean> {
    return (await (await this.host()).getAttribute('aria-hidden')) === 'true';
  }
}
