import { ComponentHarness, type TestElement } from '@angular/cdk/testing';

export class AttachmentsHarness extends ComponentHarness {
  static hostSelector = 'mr-attachments';

  async getImageButtons(): Promise<TestElement[]> {
    return this.locatorForAll('button.mr-attachments__image')();
  }

  async getWaitingPlaceholders(): Promise<TestElement[]> {
    return this.locatorForAll('.mr-attachments__image--waiting')();
  }

  async getFileItems(): Promise<TestElement[]> {
    return this.locatorForAll('.mr-attachments__file')();
  }
}
