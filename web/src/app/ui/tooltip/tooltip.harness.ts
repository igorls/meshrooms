import { ComponentHarness } from '@angular/cdk/testing';

/** The tooltip on the page, if one is open. Tooltips live in the overlay layer, so this is looked up from the root. */
export class TooltipHarness extends ComponentHarness {
  static hostSelector = 'mr-tooltip-bubble';

  async getText(): Promise<string> {
    return (await (await this.locatorFor('.mr-tooltip__text')()).text()).trim();
  }

  async getKeys(): Promise<string | null> {
    const keys = await this.locatorForOptional('.mr-tooltip__keys')();
    return keys ? (await keys.text()).trim() : null;
  }

  async getSide(): Promise<string | null> {
    return (await this.locatorFor('.mr-tooltip')()).getAttribute('data-side');
  }
}

/** What an element's tooltip says, without opening it: `mrTooltip` describes its trigger through a hidden element. */
export function tooltipOf(el: Element | null | undefined): string | null {
  const id = el?.getAttribute('aria-describedby')?.split(' ')[0];
  return (id && el?.ownerDocument.getElementById(id)?.textContent) || null;
}
