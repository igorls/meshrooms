/**
 * A room link with a host pin opened on this device (issue #424): `pin` is its host pin, `at` when it was opened, and
 * `used` once the person vouched for a new host with it. It changes nothing by itself: only the person typing the new
 * host's fingerprint, as the host read it out to them outside the room, and that fingerprint matching `pin`, does
 * (RoomSession.takeNewHost). Used once, within HOST_LINK_MS of being opened.
 */
export type HostLink = { pin: string; at: number; used?: boolean };
export const HOST_LINK_MS = 10 * 60_000;

/** Whether `link` can still be used to vouch for a new host at `now`. */
export const freshHostLink = (link: HostLink | undefined, now: number) => !!link && !link.used && now - link.at <= HOST_LINK_MS;
