import { ComponentHarness, type TestElement } from '@angular/cdk/testing';

export class PendingFilesHarness extends ComponentHarness {
  static hostSelector = 'ul[mrPendingFiles]';

  async getItems(): Promise<TestElement[]> {
    return this.locatorForAll('li.mr-pending-file')();
  }

  async getStatusTexts(): Promise<string[]> {
    const statuses = await this.locatorForAll('[role="status"]')();
    return Promise.all(statuses.map(s => s.text()));
  }

  async clickRetry(index = 0): Promise<void> {
    const btns = await this.locatorForAll('button.mr-pending-file__retry')();
    const target = btns.at(index);
    if (!target) throw new Error(`Retry button at index ${String(index)} not found`);
    await target.click();
  }

  async clickRemove(index = 0): Promise<void> {
    const btns = await this.locatorForAll('button.mr-pending-file__remove')();
    const target = btns.at(index);
    if (!target) throw new Error(`Remove button at index ${String(index)} not found`);
    await target.click();
  }
}
