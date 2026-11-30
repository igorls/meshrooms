import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The scratch folder of one scripted agent. Its agent folder (MESHROOMS_AGENT_HOME) is not enough on its own: `connect`
 * records that folder in the machine's agent registry (~/.meshrooms/agent-homes.json), and the machine's daemon looks
 * after every folder on it. The daemon then starts runners in the test's folder that outlive the test, hold its files
 * open on Windows so the folder can't be removed, and keep trying a room service that is gone. Giving the agent a
 * registry, daemon folder and person home of its own keeps a test run off the real ones, as a machine with no daemon
 * (CI) already is.
 */
export interface AgentSandbox {
  /** Everything the agent writes is under this folder: remove it once the agent has stopped. */
  readonly root: string;
  /** The agent folder (MESHROOMS_AGENT_HOME). */
  readonly homeDir: string;
  /** Laid over process.env for every agent CLI command. */
  readonly env: Readonly<Record<string, string>>;
}

export function agentSandbox(prefix: string): AgentSandbox {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(root, 'agents');
  mkdirSync(homeDir);
  return {
    root,
    homeDir,
    env: {
      MESHROOMS_AGENT_HOME: homeDir,
      MESHROOMS_AGENT_REGISTRY: join(root, 'agent-homes.json'),
      // Both follow the registry's folder by default; set as well, so a value left in the developer's shell can't
      // point the agent back at the real ones.
      MESHROOMS_DAEMON_DIR: join(root, 'daemon'),
      MESHROOMS_PERSON_HOME: join(root, 'person'),
    },
  };
}
