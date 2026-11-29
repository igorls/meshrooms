import { ComponentHarness } from '@angular/cdk/testing';

export class WordmarkHarness extends ComponentHarness {
  static hostSelector = 'mr-wordmark';

  async getText(): Promise<string> {
    return (await this.locatorFor('.mr-wordmark__text')()).text();
  }

  async isCompact(): Promise<boolean> {
    return (await this.host()).hasClass('mr-wordmark--compact');
  }
}
