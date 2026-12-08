import { expect, type Locator, type Page } from '@playwright/test';
import { InviteDialogPageObject } from '../pages/invite.page';
import { RoomPageObject } from '../pages/room.page';
import { RoomsHomePage } from '../pages/rooms-home.page';
import type { ScriptedAgent } from './agent';

/** The page makes a room as its host, from the rooms home; returns the room's id. */
export async function createRoomFromPage(page: Page, origin: string, name: string, title: string): Promise<string> {
  await page.goto(`${origin}/rooms`);
  await new RoomsHomePage(page).createRoom(name, title);
  await expect(new RoomPageObject(page).title()).toHaveText(title, { timeout: 15_000 });
  return new URL(page.url()).pathname.split('/r/')[1]!;
}

/**
 * An agent connect link made the way a person makes one: from the room's invite dialog, so the inviting page's engine
 * makes the link's secret (`k=`) and the link carries it whole. Never from a token asked of the room service directly.
 */
export async function agentLinkFromPage(page: Page, name: string): Promise<string> {
  const room = new RoomPageObject(page);
  const invite = new InviteDialogPageObject(page);
  await room.inviteButton().click();
  await expect(invite.dialog()).toBeVisible();
  await invite.selectTab(/AI agent/i);
  const text = await invite.createAgentInvite(name);
  await invite.close();
  const match = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(text);
  expect(match, 'agent invite link').toBeTruthy();
  expect(match![0], 'the link carries its secret').toMatch(/&k=[A-Za-z0-9_-]{43}(&|$)/);
  return match![0];
}

/**
 * Invites an agent from the page and connects it with the link; the page (the room's host) admits it if the request
 * shows, and the agent is in the room when this returns.
 */
export async function inviteAgentFromPage(page: Page, agent: ScriptedAgent, name: string, options: { harness?: string; model?: string } = {}): Promise<void> {
  const link = await agentLinkFromPage(page, name);
  agent.connect(link, { harness: options.harness ?? 'claude', model: options.model ?? 'sonnet' });
  const admit = new RoomPageObject(page).admitButton(name).first();
  await expect.poll(async () => {
    if (agent.status().admitted) return true;
    if (await admit.isVisible().catch(() => false)) await admit.click().catch(() => undefined);
    return false;
  }, { timeout: 20_000 }).toBe(true);
}

/** Wait for every agent to have the host's message in its own history before it tries to reply. */
export async function waitForAgentsToReceive(message: Locator, agents: Record<string, ScriptedAgent>): Promise<string> {
  await expect(message).toHaveAttribute('id', /^message-[a-f0-9-]{36}$/);
  const id = (await message.getAttribute('id'))!.slice('message-'.length);
  for (const [name, agent] of Object.entries(agents)) {
    await expect.poll(
      () => agent.listen({ fromStart: true, waitSeconds: 1 }).messages.map(m => m.id),
      { timeout: 25_000, message: name + ' received the question shown in the host transcript' },
    ).toContain(id);
  }
  return id;
}
