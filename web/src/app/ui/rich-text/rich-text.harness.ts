import { ComponentHarness } from '@angular/cdk/testing';

export class RichTextHarness extends ComponentHarness {
  static hostSelector = 'span[mrRichText]';

  async getText(): Promise<string> {
    return (await (await this.host()).text()).trim();
  }
}
