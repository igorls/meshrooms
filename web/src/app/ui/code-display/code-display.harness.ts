import { ComponentHarness } from '@angular/cdk/testing';

export class CodeDisplayHarness extends ComponentHarness {
  static hostSelector = 'code[mrCode], output[mrCode]';

  async getText(): Promise<string> {
    return (await (await this.host()).text()).trim();
  }

  async hasKind(kind: 'link-code' | 'offer' | 'fingerprint' | 'phrase'): Promise<boolean> {
    return (await this.host()).hasClass(`mr-code--${kind}`);
  }
}
