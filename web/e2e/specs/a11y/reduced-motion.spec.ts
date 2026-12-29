import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { InviteDialogPageObject } from '../../pages/invite.page';
import { MeshDialogPageObject } from '../../pages/mesh.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { TranscriptPage } from '../../pages/transcript.page';

async function assertReducedMotionAnimations(page: import('@playwright/test').Page): Promise<void> {
  const badAnimations = await page.evaluate(() => {
    const allowedProps = new Set([
      'opacity',
      'color',
      'background-color',
      'border-color',
      'border-top-color',
      'border-right-color',
      'border-bottom-color',
      'border-left-color',
      'outline-color',
    ]);
    const hits: string[] = [];
    for (const anim of document.getAnimations()) {
      const playState = anim.playState;
      if (playState === 'finished' || playState === 'idle') continue;
      const transitionProp = (anim as CSSTransition).transitionProperty;
      if (transitionProp) {
        if (!allowedProps.has(transitionProp)) {
          hits.push(`CSSTransition:${transitionProp}`);
        }
        const target = (anim.effect as KeyframeEffect | null)?.target as Element | null;
        if (target?.closest('mr-needs-you, mr-invite-dialog, mr-this-work, mr-mesh-dialog')) {
          hits.push(`DesignPRSurface:${transitionProp}`);
        }
      } else {
        // A keyframe animation may fade or recolour, like a transition; anything it moves or resizes is a hit.
        const animName = (anim as CSSAnimation).animationName || 'Element.animate';
        const meta = new Set(['offset', 'computedOffset', 'easing', 'composite']);
        const animated = new Set<string>();
        for (const frame of (anim.effect as KeyframeEffect | null)?.getKeyframes() ?? []) {
          for (const key of Object.keys(frame)) {
            if (!meta.has(key)) animated.add(key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`));
          }
        }
        const moved = [...animated].filter(prop => !allowedProps.has(prop));
        if (animated.size === 0 || moved.length > 0) hits.push(`Animation:${animName}${moved.length ? `(${moved.join(',')})` : ''}`);
      }
    }
    return hits;
  });
  expect(badAnimations, 'Unexpected animations under prefers-reduced-motion: reduce').toEqual([]);
}

test.describe('M6 A11y prefers-reduced-motion @F1 @F7 @F10 @mobile', () => {
  test.use({ contextOptions: { reducedMotion: 'reduce' } });

  test('zeroes spatial motion tokens and finishes state transitions cleanly without non-opacity/design-PR animations', async ({
    page,
    coordinator,
  }) => {
    test.setTimeout(60_000);
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const pane = new SidePanePage(page);
    const invite = new InviteDialogPageObject(page);
    const mesh = new MeshDialogPageObject(page);
    const transcript = new TranscriptPage(page);
    const agents = new AgentFactory();

    try {
      await home.goto(coordinator.origin);

      const reducedTokens = await page.evaluate(() => {
        const cs = getComputedStyle(document.documentElement);
        return {
          matchesMedia: matchMedia('(prefers-reduced-motion: reduce)').matches,
          durGlide: cs.getPropertyValue('--dur-glide').trim(),
          durLayout: cs.getPropertyValue('--dur-layout').trim(),
          durOverlay: cs.getPropertyValue('--dur-overlay').trim(),
          durSheet: cs.getPropertyValue('--dur-sheet').trim(),
          durBump: cs.getPropertyValue('--dur-bump').trim(),
          durArrival: cs.getPropertyValue('--dur-arrival').trim(),
          durDraw: cs.getPropertyValue('--dur-draw').trim(),
          shift1: cs.getPropertyValue('--shift-1').trim(),
          shiftView: cs.getPropertyValue('--shift-view').trim(),
          shift2: cs.getPropertyValue('--shift-2').trim(),
          slide: cs.getPropertyValue('--slide').trim(),
        };
      });

      expect(reducedTokens.matchesMedia).toBe(true);
      expect(reducedTokens.durGlide).toBe('0ms');
      expect(reducedTokens.durLayout).toBe('0ms');
      expect(reducedTokens.durOverlay).toBe('0ms');
      expect(reducedTokens.durSheet).toBe('0ms');
      expect(reducedTokens.durBump).toBe('0ms');
      expect(reducedTokens.durArrival).toBe('0ms');
      expect(reducedTokens.durDraw).toBe('0ms');
      expect(reducedTokens.shift1).toBe('0px');
      expect(reducedTokens.shiftView).toBe('0px');
      expect(reducedTokens.shift2).toBe('0px');
      expect(reducedTokens.slide).toBe('0px');

      await home.createRoom('Ada', 'Reduced Motion Room');
      await expect(room.title()).toHaveText('Reduced Motion Room');
      await assertReducedMotionAnimations(page);

      // InviteDialog tab switches reach identical end state without running height/slide animations
      await room.inviteButton().click();
      await expect(invite.dialog()).toBeVisible();
      await invite.selectTab(/AI agent|Agente/i);
      await expect(invite.agentPanel()).toBeVisible();
      await assertReducedMotionAnimations(page);

      const link = await invite.createAgentInvite('QuietBot');
      const match = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(link);
      expect(match).toBeTruthy();
      await invite.close();

      // Connect agent -> NeedsYou + Mesh + Zoom glider
      const scripted = agents.create();
      await scripted.connect(match![0]);
      const admit = room.admitButton().first();
      if (await admit.isVisible().catch(() => false)) {
        await admit.click();
      }
      await scripted.send('@Ada Reduced motion check');
      await expect(transcript.messageByText('Reduced motion check')).toBeVisible({ timeout: 15_000 });
      await assertReducedMotionAnimations(page);

      // Toggle zoom switch glider
      await transcript.zoomOption('full').click();
      await expect(transcript.zoomOption('full')).toHaveAttribute('aria-pressed', 'true');
      await assertReducedMotionAnimations(page);

      // Open MeshDialog
      await room.openMesh();
      await expect(mesh.dialog()).toBeVisible();
      await assertReducedMotionAnimations(page);
      await mesh.close();

      // Open the Work panel, then one of its sections
      await room.openWork();
      await expect(pane.home()).toBeVisible();
      await assertReducedMotionAnimations(page);
      await room.openTasks();
      await expect(room.sidePanel()).toBeVisible();
      await assertReducedMotionAnimations(page);

      await expectAccessible(page);
      await guards.assertClean();
    } finally {
      agents.stopAll();
    }
  });
});
