import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

export async function expectAccessible(
  page: Page,
  options: { include?: string[]; exclude?: string[] } = {}
): Promise<void> {
  await page.evaluate(async () => {
    const pending = document
      .getAnimations()
      .filter(anim => anim.effect?.getComputedTiming().iterations !== Infinity)
      .map(anim => anim.finished.catch(() => undefined));
    if (pending.length > 0) {
      await Promise.race([Promise.all(pending), new Promise<void>(resolve => setTimeout(resolve, 1000))]);
    }
  });
  let builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']);
  if (options.include) {
    for (const sel of options.include) builder = builder.include(sel);
  }
  if (options.exclude) {
    for (const sel of options.exclude) builder = builder.exclude(sel);
  }
  const results = await builder.analyze();
  const serious = results.violations.filter(v => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, `Accessibility violations:\n${JSON.stringify(serious, null, 2)}`).toEqual([]);
}
