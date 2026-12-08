/** Join through the link shown to a person, including the host's pin used by the desktop runner. */
export async function personInvite(page, until) {
  const dialog = page.locator('dialog[mrDialog]').filter({ has: page.locator('mr-invite-dialog') });
  // The first room opens this dialog as its page is being mounted.
  await dialog.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});
  return until(async () => {
    if (!await dialog.isVisible()) await page.locator('mr-room-header button.mr-room-header__invite').click();
    const link = new URL(await dialog.locator('#mr-person-invite-url').inputValue());
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    const fragment = new URLSearchParams(link.hash.slice(1));
    return fragment.has('k') && fragment.has('h') && link.href;
  }, 'the host to offer its room invitation');
}

/** Admission reaches the service before the local runner receives the host-signed roster listing it. */
export async function waitForVerifiedMember(api, proof, roomId, until) {
  return until(async () => {
    const response = await fetch(`http://127.0.0.1:${api.port}/api/local/rooms/${roomId}/status`, {
      headers: { Authorization: `Bearer ${proof}` },
    });
    if (!response.ok) throw new Error(`Could not read the person's room status (HTTP ${response.status}).`);
    const { status } = await response.json();
    return status?.trust?.ownMember && status.trust.ownMember === status.memberId;
  }, 'the host-signed roster to list the person device', 90_000);
}
