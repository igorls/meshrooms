import { ComponentHarness, type TestElement } from '@angular/cdk/testing';

export class MarkdownHarness extends ComponentHarness {
  static hostSelector = 'div[mrMarkdown]';

  async getText(): Promise<string> {
    return (await this.host()).text();
  }

  async getHeadings(): Promise<TestElement[]> {
    return this.locatorForAll('p.md-heading')();
  }

  async getCodeBlocks(): Promise<TestElement[]> {
    return this.locatorForAll('figure.md-code')();
  }

  async getTables(): Promise<TestElement[]> {
    return this.locatorForAll('div.md-table[role="region"][tabindex="0"]')();
  }

  async getLinks(): Promise<TestElement[]> {
    return this.locatorForAll('a')();
  }

  async getRepoRefs(): Promise<TestElement[]> {
    return this.locatorForAll('a.md-ref')();
  }

  async getMentions(): Promise<TestElement[]> {
    return this.locatorForAll('.mention')();
  }
}
