import { ComponentHarness } from '@angular/cdk/testing';

export class ResizeHandleHarness extends ComponentHarness {
  static hostSelector = 'div[mrResizeHandle]';

  async getValueNow(): Promise<number> {
    const raw = await (await this.host()).getAttribute('aria-valuenow');
    return Number(raw ?? 0);
  }

  async getControls(): Promise<string | null> {
    return (await this.host()).getAttribute('aria-controls');
  }
}
