/**
 * Agent bridge versions (npm package `@wormdb/meshrooms`), shared by the bridge (server/agent-install.ts) and the room
 * page: their order, and how an operator moves an agent's computer to a newer one.
 */

const SEMVER = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
export const isVersion = (value: unknown): value is string => typeof value === 'string' && SEMVER.test(value);

/** Semantic version order, prereleases included: 0.2.0-beta.1 < 0.2.0-beta.2 < 0.2.0-rc.1 < 0.2.0 < 0.10.0. */
export function compareVersions(a: string, b: string): number {
  const left = SEMVER.exec(a), right = SEMVER.exec(b);
  if (!left || !right) throw new Error(`Not a version: ${left ? b : a}`);
  for (let i = 1; i <= 3; i++) if (Number(left[i]) !== Number(right[i])) return Math.sign(Number(left[i]) - Number(right[i]));
  if (!left[4] || !right[4]) return left[4] ? -1 : right[4] ? 1 : 0;
  const x = left[4].split('.'), y = right[4].split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined || y[i] === undefined) return x[i] === undefined ? -1 : 1;
    const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
    if (xn && yn && Number(x[i]) !== Number(y[i])) return Math.sign(Number(x[i]) - Number(y[i]));
    if (xn !== yn) return xn ? -1 : 1;
    if (!xn && x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

/** Whether `running` is older than `current`; false when either isn't a version (nothing to say then). */
export const bridgeOutdated = (running: unknown, current: unknown): boolean =>
  isVersion(running) && isVersion(current) && compareVersions(running, current) < 0;

/**
 * What the operator runs on the agent's computer to move it to `version`: the machine's daemon restarts on it (its
 * runners with it), or, with no daemon there, that version is installed and the agent's next command runs on it.
 */
export const bridgeUpdateCommand = (version: string) => `bun x @wormdb/meshrooms@${version} daemon restart`;
