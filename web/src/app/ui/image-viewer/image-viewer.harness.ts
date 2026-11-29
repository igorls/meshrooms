import { ComponentHarness, type TestElement } from '@angular/cdk/testing';

export class ImageViewerHarness extends ComponentHarness {
  static hostSelector = 'mr-image-viewer';

  async getTitle(): Promise<string> {
    return (await this.locatorFor('#mr-image-viewer-title')()).text();
  }

  async getImage(): Promise<TestElement> {
    return this.locatorFor('img.mr-image-viewer__img')();
  }

  async getZoomButton(): Promise<TestElement | null> {
    return this.locatorForOptional('button.mr-image-viewer__zoom-btn')();
  }

  async toggleZoom(): Promise<void> {
    const btn = await this.getZoomButton();
    if (!btn) throw new Error('Zoom toggle button not present');
    await btn.click();
  }

  async close(): Promise<void> {
    await (await this.locatorFor('header button[variant="close"], header .mr-btn--close')()).click();
  }
}
