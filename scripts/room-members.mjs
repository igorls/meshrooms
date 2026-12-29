/** Opens Room settings on Members (the header's Members button) and returns the dialog. */
export async function openRoomMembers(page) {
  await page.locator('mr-room-header [data-room-members]').click();
  const dialog = page.locator('mr-room-settings-dialog');
  await dialog.waitFor();
  return dialog;
}
