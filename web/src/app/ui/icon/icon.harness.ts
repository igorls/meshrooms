import { ComponentHarness } from '@angular/cdk/testing';

export class IconHarness extends ComponentHarness {
  static hostSelector = 'svg[mrIcon]';

  async getName(): Promise<string | null> {
    return (await this.host()).getAttribute('data-icon');
  }

  async isMirrored(): Promise<boolean> {
    return (await this.host()).hasClass('mr-icon--mirrored');
  }

  async getSize(): Promise<string | null> {
    return (await this.host()).getAttribute('width');
  }
}
