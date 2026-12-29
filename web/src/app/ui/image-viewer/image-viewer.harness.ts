import { ComponentHarness, type TestElement } from '@angular/cdk/testing';

export class ImageViewerHarness extends ComponentHarness {
  static hostSelector = 'mr-image-viewer';

  async getTitle(): Promise<string> {
    return (await this.locatorFor('#mr-image-viewer-title')()).text();
  }

  /** The image shown, not the ones waiting on either side of it. */
  async getImage(): Promise<TestElement> {
    return this.locatorFor('img.mr-image-viewer__img.is-current')();
  }

  /** What the bar says the image is drawn at, such as "68%". */
  async getZoom(): Promise<string> {
    return (await this.locatorFor('.mr-image-viewer__percent')()).text();
  }

  async isZoomed(): Promise<boolean> {
    return (await this.locatorFor('.mr-image-viewer__stage')()).hasClass('is-zoomed');
  }

  async toggleZoom(): Promise<void> {
    await (await this.locatorFor('.mr-image-viewer__percent')()).click();
  }

  async close(): Promise<void> {
    await (await this.locatorFor('.mr-image-viewer__close')()).click();
  }
}
