import { ComponentHarness } from '@angular/cdk/testing';

export class AvatarHarness extends ComponentHarness {
  static hostSelector = 'mr-avatar';

  async hasImage(): Promise<boolean> {
    return (await this.locatorForOptional('img')()) !== null;
  }

  async getImageSrc(): Promise<string | null> {
    const img = await this.locatorForOptional('img')();
    return img ? img.getAttribute('src') : null;
  }

  async getInitial(): Promise<string> {
    const el = await this.locatorForOptional('.mr-avatar__initial')();
    if (!el) return '';
    return ((await el.getAttribute('data-initial')) ?? (await el.text())).trim();
  }

  async isAgent(): Promise<boolean> {
    return (await this.host()).hasClass('mr-avatar--agent');
  }
}
