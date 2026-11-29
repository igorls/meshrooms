import { ComponentHarness } from '@angular/cdk/testing';

export class QrCodeHarness extends ComponentHarness {
  static hostSelector = 'svg[mrQrCode]';

  async getLabel(): Promise<string | null> {
    return (await this.host()).getAttribute('aria-label');
  }

  async getViewBox(): Promise<string | null> {
    return (await this.host()).getAttribute('viewBox');
  }
}
