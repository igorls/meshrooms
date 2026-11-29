import { type BaseHarnessFilters, ComponentHarness, HarnessPredicate } from '@angular/cdk/testing';

export interface ButtonHarnessFilters extends BaseHarnessFilters {
  text?: string | RegExp;
}

export class ButtonHarness extends ComponentHarness {
  static hostSelector = 'button[mrButton], a[mrButton]';

  static with(options: ButtonHarnessFilters = {}): HarnessPredicate<ButtonHarness> {
    return new HarnessPredicate(ButtonHarness, options).addOption('text', options.text, (h, text) =>
      HarnessPredicate.stringMatches(h.getText(), text)
    );
  }

  async getText(): Promise<string> {
    return (await this.host()).text();
  }

  async click(): Promise<void> {
    return (await this.host()).click();
  }

  async isDisabled(): Promise<boolean> {
    const host = await this.host();
    return host.getProperty<boolean>('disabled');
  }

  async isBusy(): Promise<boolean> {
    return (await (await this.host()).getAttribute('aria-busy')) === 'true';
  }
}
