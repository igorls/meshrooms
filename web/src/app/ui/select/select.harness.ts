import { ComboboxHarness } from '@angular/aria/combobox/testing';
import { ListboxHarness } from '@angular/aria/listbox/testing';
import { ComponentHarness } from '@angular/cdk/testing';

export class SelectHarness extends ComponentHarness {
  static hostSelector = 'mr-select';

  private readonly getCombobox = this.locatorFor(ComboboxHarness);

  async getTriggerText(): Promise<string> {
    return (await this.locatorFor('.mr-select__value')()).text();
  }

  async isExpanded(): Promise<boolean> {
    return (await this.getCombobox()).isOpen();
  }

  async isDisabled(): Promise<boolean> {
    return (await this.getCombobox()).isDisabled();
  }

  async open(): Promise<void> {
    await (await this.getCombobox()).open();
  }

  async close(): Promise<void> {
    await (await this.getCombobox()).close();
  }

  async getOptionTexts(): Promise<string[]> {
    await this.open();
    const listbox = await (await this.getCombobox()).getPopupWidget(ListboxHarness);
    const options = await listbox.getOptions();
    return Promise.all(options.map(opt => opt.getText()));
  }

  async selectByText(label: string): Promise<void> {
    await this.open();
    const listbox = await (await this.getCombobox()).getPopupWidget(ListboxHarness);
    const matches = await listbox.getOptions({ text: label });
    const exact = matches.at(0);
    if (exact) {
      await exact.click();
      return;
    }
    const all = await listbox.getOptions();
    for (const opt of all) {
      if ((await opt.getText()).trim().includes(label)) {
        await opt.click();
        return;
      }
    }
    throw new Error(`Option "${label}" not found`);
  }
}
