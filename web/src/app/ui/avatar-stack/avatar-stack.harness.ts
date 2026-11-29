import { ComponentHarness } from '@angular/cdk/testing';
import { AvatarHarness } from '../avatar/avatar.harness';

export class AvatarStackHarness extends ComponentHarness {
  static hostSelector = 'mr-avatar-stack';

  async getFaces(): Promise<AvatarHarness[]> {
    return this.locatorForAll(AvatarHarness)();
  }

  async getOverflowText(): Promise<string | null> {
    const more = await this.locatorForOptional('.mr-avatar-stack__more')();
    return more ? (await more.text()).trim() : null;
  }
}
