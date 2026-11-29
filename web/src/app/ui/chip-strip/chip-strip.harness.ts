import { ComponentHarness } from '@angular/cdk/testing';
import { ChipHarness } from '../chip/chip.harness';

export class ChipStripHarness extends ComponentHarness {
  static hostSelector = 'mr-chip-strip';

  async getLabel(): Promise<string | null> {
    return (await this.locatorFor('.mr-chip-strip__track')()).getAttribute('aria-label');
  }

  async getChips(): Promise<ChipHarness[]> {
    return this.locatorForAll(ChipHarness)();
  }
}
