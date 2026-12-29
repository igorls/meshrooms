import { expect, type Page } from '@playwright/test';

/**
 * Waits for what is moving to come to rest (an arriving dialog or sheet, a closing panel), for checks that measure
 * where things are. Endless animations (spinners, signals) are not waited for.
 */
export async function expectAtRest(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const pending = document
      .getAnimations()
      .filter(anim => anim.effect?.getComputedTiming().iterations !== Infinity)
      .map(anim => anim.finished.catch(() => undefined));
    if (pending.length > 0) {
      await Promise.race([Promise.all(pending), new Promise<void>(resolve => setTimeout(resolve, 1000))]);
    }
  });
}

export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

export async function expectTouchTargets(page: Page, minPx = 44): Promise<void> {
  const undersized = await page.evaluate((min) => {
    const openDialogs = Array.from(document.querySelectorAll('dialog[open]'));
    const scope: ParentNode = openDialogs.at(-1) ?? document;
    const sidePane = openDialogs.length === 0 ? document.querySelector('.mr-room-workspace aside:not([hidden]), #browser-work:not([hidden])') : null;
    const sidePaneBox =
      sidePane && getComputedStyle(sidePane).position === 'fixed' ? sidePane.getBoundingClientRect() : null;
    const els = Array.from(
      scope.querySelectorAll(
        'button, a[href], summary, [role="button"], [role="tab"], [role="combobox"], [role="menuitem"], [role="option"]'
      )
    );
    const bad: string[] = [];
    for (const el of els) {
      if (el.closest('[inert], [hidden], [aria-hidden="true"]')) continue;
      const closedDetails = el.closest('details:not([open])');
      if (closedDetails && !el.closest('summary')) continue;
      if (el.tagName.toLowerCase() === 'a' && el.closest('.mr-markdown, p')) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (
        sidePaneBox &&
        sidePaneBox.width > 0 &&
        !sidePane!.contains(el) &&
        rect.right > sidePaneBox.left &&
        rect.left < sidePaneBox.right &&
        rect.bottom > sidePaneBox.top &&
        rect.top < sidePaneBox.bottom
      ) {
        continue;
      }

      let hitW = rect.width;
      let hitH = rect.height;
      const after = getComputedStyle(el, '::after');
      if (after.content && after.content !== 'none' && after.position === 'absolute') {
        const afterRect = {
          top: parseFloat(after.top),
          bottom: parseFloat(after.bottom),
          left: parseFloat(after.left),
          right: parseFloat(after.right),
        };
        if (Number.isFinite(afterRect.top) && afterRect.top < 0) hitH -= afterRect.top;
        if (Number.isFinite(afterRect.bottom) && afterRect.bottom < 0) hitH -= afterRect.bottom;
        if (Number.isFinite(afterRect.left) && afterRect.left < 0) hitW -= afterRect.left;
        if (Number.isFinite(afterRect.right) && afterRect.right < 0) hitW -= afterRect.right;
      }
      if (hitW < min - 0.5 || hitH < min - 0.5) {
        const label =
          el.getAttribute('aria-label') ||
          (el.textContent || '').trim().slice(0, 30) ||
          el.className;
        bad.push(`${el.tagName.toLowerCase()} (${Math.round(hitW)}x${Math.round(hitH)}): ${label}`);
      }
    }
    return bad;
  }, minPx);
  expect(undersized, 'Touch targets below 44px').toEqual([]);
}

export async function expectTypeScaleFloor(page: Page, minPx = 11): Promise<void> {
  const tooSmall = await page.evaluate((floor) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const violations: string[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = node.textContent?.trim();
      if (!text) continue;
      const el = node.parentElement;
      if (!el) continue;
      if (el.closest('.sr-only, [aria-hidden="true"], svg, [inert], [hidden]')) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const size = parseFloat(style.fontSize);
      if (Number.isFinite(size) && size < floor - 0.05) {
        violations.push(`${el.tagName.toLowerCase()}.${el.className}: ${size}px ("${text.slice(0, 24)}")`);
      }
    }
    return violations;
  }, minPx);
  expect(tooSmall, `Text smaller than ${minPx}px`).toEqual([]);
}

export async function expectNestedCardAudit(page: Page): Promise<void> {
  const unexpected = await page.evaluate(() => {
    const allowSelectors = [
      'article[mrDecisionCard]',
      'dl[mrFacts]',
      '.mr-prompt-card',
      '.mr-prompt-card__code',
      'li[mrTaskCard]',
      '.mr-stack-card__pin',
      '.mr-shared-tab__badge',
      '.mr-device-card',
      '.mr-session-pane__turn',
      '.mr-enrol__controller-row',
      '.mr-you-tab__device-row',
      '.mr-local-agent-row',
      'mr-local-agent-row',
      '.mr-composer-core__form',
    ];
    const containerTags = new Set(['SECTION', 'ARTICLE', 'ASIDE', 'DL', 'UL', 'LI', 'DIV', 'FIGURE']);
    const hasBorderOrShadow = (cs: CSSStyleDeclaration) => {
      const bw =
        parseFloat(cs.borderTopWidth) +
        parseFloat(cs.borderRightWidth) +
        parseFloat(cs.borderBottomWidth) +
        parseFloat(cs.borderLeftWidth);
      return bw > 0 || (cs.boxShadow !== 'none' && cs.boxShadow !== '');
    };
    const hasRadius = (cs: CSSStyleDeclaration) => parseFloat(cs.borderTopLeftRadius) > 0;
    const isCardLike = (el: Element) => {
      if (!containerTags.has(el.tagName)) return false;
      if (el.classList.contains('mr-scroll-y') || el.classList.contains('mr-scroll-x')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      return hasBorderOrShadow(cs) && hasRadius(cs);
    };

    const hits: string[] = [];
    for (const el of Array.from(document.querySelectorAll('*'))) {
      if (!isCardLike(el)) continue;
      if (el.closest('[inert], [hidden]')) continue;
      if (allowSelectors.some(sel => el.matches(sel))) continue;

      const landmark = el.closest('main, aside, section, dialog');
      let parent = el.parentElement;
      while (parent && parent !== document.body) {
        if (landmark && parent === landmark && parent.tagName !== 'DIALOG') break;
        if (isCardLike(parent)) {
          hits.push(`${el.tagName.toLowerCase()}.${el.className} inside ${parent.tagName.toLowerCase()}.${parent.className}`);
          break;
        }
        if (parent.tagName === 'DIALOG') break;
        parent = parent.parentElement;
      }
    }
    return hits;
  });
  expect(unexpected, 'Unexpected nested cards outside P-34..P-37 allowlist').toEqual([]);
}
