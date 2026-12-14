/**
 * How a Codex binding's wakes are delivered, and who chooses it.
 *
 * - `headless`, the default on every platform: each wake tries `codex exec resume`. An explicit writer conflict
 *   before a turn starts can use one room-only `codex exec --ephemeral` instead. Both use the bridge's own permission
 *   profile (no network, no web search, no MCP servers, secrets unreadable, writes only in the room's wake folders),
 *   with the bridge's wake guard on.
 * - `desktop`: room work goes into the operator's existing Codex desktop chat, which handles it with that chat's own
 *   model, tools, sandbox and approval settings. None of the above applies there, so a binding gets it only when its
 *   operator chose it for that binding: `bind --codex-delivery desktop` with CODEX_DESKTOP_FLAG, or the Meshrooms app's
 *   approval of that binding. The choice is recorded in the binding (`unsandboxedDesktop`), which is part of its digest,
 *   so a wake that writes it into watch.json makes the binding untrusted rather than unconfined.
 *
 * A Codex app preference (Agent apps) or the platform never picks desktop on its own. A binding that names desktop
 * without the recorded choice (one made before it was needed) runs headless, and says how to choose desktop again.
 */
import { wakeDir, type WatchConfig } from './agent-watch';
import { resolveHarnessProgram } from './detectors/harnesses';
import type { CodexDelivery } from '../src/browser/agent-app-listing';

/** The flag an operator passes to bind a Codex chat with desktop delivery anyway. */
export const CODEX_DESKTOP_FLAG = '--unsandboxed-desktop';
/** What desktop delivery means, said at bind time and in watch-status and bindings. */
export const CODEX_DESKTOP_RISK = 'Codex desktop delivery is not sandboxed: room messages go into your existing Codex desktop chat, which acts on them '
  + 'with that chat\'s own model, tools, sandbox and approval settings (often full access, with network), not the confined wake profile, and the bridge\'s '
  + 'wake guard does not apply there. Anyone who can address the agent in the room can try to talk it into running commands, reading files or using the '
  + 'network on this computer.';
/** Said to the operator about a binding that names desktop delivery without the recorded choice, which runs headless. */
export const CODEX_DESKTOP_FALLBACK = 'This Codex binding was set to deliver into the desktop chat, which is not sandboxed, but desktop delivery was never '
  + `chosen for it with ${CODEX_DESKTOP_FLAG}, so its wakes now run headless under Codex's sandbox. To deliver into the desktop chat again, bind it again `
  + `with --codex-delivery desktop ${CODEX_DESKTOP_FLAG}; to keep headless and drop this notice, bind it again with --codex-delivery headless.`;

type DeliveryFields = Pick<WatchConfig, 'harness' | 'codexDelivery' | 'unsandboxedDesktop'>;
/** Desktop delivery its operator chose for this binding. */
export const desktopChosen = (config: Partial<DeliveryFields>) => config.harness === 'codex' && config.codexDelivery === 'desktop' && config.unsandboxedDesktop === true;
/** A binding that names desktop delivery that no one chose for it: it runs headless (deliveredConfig). */
export const desktopUnchosen = (config: Partial<DeliveryFields>) => config.harness === 'codex' && config.codexDelivery === 'desktop' && config.unsandboxedDesktop !== true;
/** How a Codex binding's wakes are delivered now; undefined for other harnesses. */
export const effectiveDelivery = (config: Partial<DeliveryFields>): CodexDelivery | undefined =>
  config.harness !== 'codex' ? undefined : desktopChosen(config) ? 'desktop' : 'headless';

/**
 * Which delivery `bind`/`watch` records for a Codex binding. Only `--codex-delivery desktop` with CODEX_DESKTOP_FLAG gives
 * desktop; anything else is headless, whatever the Agent apps preference says (a note says so) and on every platform.
 */
export function codexDeliveryChoice(values: Record<string, string | undefined>, preference: { codexDelivery?: CodexDelivery }, platform: NodeJS.Platform = process.platform):
  { delivery: CodexDelivery; unsandboxedDesktop?: true; note?: string } {
  const asked = values['--codex-delivery'], acknowledged = values[CODEX_DESKTOP_FLAG] !== undefined;
  if (asked !== undefined && asked !== 'desktop' && asked !== 'headless') throw new Error('Use --codex-delivery desktop or headless.');
  if (acknowledged && asked !== 'desktop') throw new Error(`${CODEX_DESKTOP_FLAG} is for --codex-delivery desktop.`);
  if (asked === 'desktop') {
    if (platform === 'win32') throw new Error('Codex desktop delivery is not yet supported on Windows. Pass --codex-delivery headless (or switch Codex delivery to headless in Agent apps).');
    if (!acknowledged) throw new Error(`${CODEX_DESKTOP_RISK} To bind it anyway, run the same command with ${CODEX_DESKTOP_FLAG}.`);
    return { delivery: 'desktop', unsandboxedDesktop: true };
  }
  return { delivery: 'headless', ...(asked === undefined && preference.codexDelivery === 'desktop'
    ? { note: `Agent apps prefers desktop delivery, but it is not sandboxed, so it is chosen per binding: this binding runs headless. For the desktop chat, bind with --codex-delivery desktop ${CODEX_DESKTOP_FLAG}.` } : {}) };
}

/** The Codex program a headless wake of a former desktop binding runs: on PATH, or the one the Codex app ships (macOS). */
function codexProgram(platform: NodeJS.Platform) {
  try { const found = resolveHarnessProgram('codex', { platform }); return found.prefix.length ? undefined : found.file; } catch { return undefined; }
}
/**
 * The binding as its watcher runs it. One that names desktop delivery no one chose runs headless: in the room's wake
 * folder (a headless Codex wake always works there), with the Codex program found now when the binding names none
 * (desktop bindings record none); a wake that finds no Codex fails and leaves its work for the next one.
 */
export function deliveredConfig(config: WatchConfig, platform: NodeJS.Platform = process.platform, locate: (platform: NodeJS.Platform) => string | undefined = codexProgram): WatchConfig {
  if (!desktopUnchosen(config)) return config;
  const program = config.program ?? locate(platform);
  return { ...config, codexDelivery: 'headless', cwd: wakeDir(config), ...(program ? { program } : {}) };
}

/** What `watch-status` and `bindings` say about a Codex binding's delivery. */
export function deliveryFacts(config: Partial<WatchConfig> | undefined): { codexDelivery?: CodexDelivery; risk?: string; notice?: string } {
  if (!config || config.harness !== 'codex') return {};
  return desktopChosen(config) ? { codexDelivery: 'desktop', risk: CODEX_DESKTOP_RISK }
    : desktopUnchosen(config) ? { codexDelivery: 'headless', notice: CODEX_DESKTOP_FALLBACK } : { codexDelivery: 'headless' };
}
