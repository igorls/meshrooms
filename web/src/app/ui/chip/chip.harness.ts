import { type BaseHarnessFilters, ComponentHarness, HarnessPredicate } from '@angular/cdk/testing';

export interface ChipHarnessFilters extends BaseHarnessFilters {
  text?: string | RegExp;
}

export class ChipHarness extends ComponentHarness {
  static hostSelector = 'button[mrChip]';

  static with(options: ChipHarnessFilters = {}): HarnessPredicate<ChipHarness> {
    return new HarnessPredicate(ChipHarness, options).addOption('text', options.text, (h, text) =>
      HarnessPredicate.stringMatches(h.getText(), text)
    );
  }

  async getText(): Promise<string> {
    return (await (await this.host()).text()).trim();
  }

  async click(): Promise<void> {
    return (await this.host()).click();
  }

  async isSelected(): Promise<boolean> {
    return (await this.host()).hasClass('is-selected');
  }

  async getAriaPressed(): Promise<string | null> {
    return (await this.host()).getAttribute('aria-pressed');
  }
}
