import { ComponentHarness } from '@angular/cdk/testing';

export class CountHarness extends ComponentHarness {
  static hostSelector = 'span[mrCount]';

  async getText(): Promise<string> {
    return (await (await this.host()).text()).trim();
  }

  async hasTone(tone: 'accent' | 'neutral' | 'warn' | 'mention'): Promise<boolean> {
    return (await this.host()).hasClass(`mr-count--${tone}`);
  }
}
