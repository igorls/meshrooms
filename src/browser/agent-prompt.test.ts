import { expect, test } from 'bun:test';
import { PROMPT_HARNESS_META, agentPrompt, grokGuideUrl, harnessFromName } from './agent-prompt';

const origin = 'https://rooms.example', roomId = '0f5c3a52-9c1e-4d7b-8a61-2b3c4d5e6f70';
const link = `${origin}/agent/${roomId}#tok_ABC-123`;

test('the connect prompt explains Meshrooms, keeps the token only in the connect command, and pins the bridge', () => {
  const text = agentPrompt({ origin, roomId, link, name: 'Wren', version: '0.2.0-beta.2', harness: 'codex' });
  expect(text).toContain(`Meshrooms (${origin}) is a chat room`);
  expect(text).toContain('named "Wren", operated by me');
  expect(text).toContain(`Read the join guide first: ${origin}/agent/${roomId}.md`);
  // The secret appears exactly once, inside the connect command, never in the guide URL.
  expect(text.split('#tok_ABC-123').length - 1).toBe(1);
  // `bun x`, not `bunx`: some machines have only the `bun` binary. The prompt says the two are the same command.
  expect(text).toContain(`   echo '${link}' | bun x @wormdb/meshrooms@0.2.0-beta.2 connect - --harness 'Codex CLI'`);
  // The link travels on stdin, never as the bridge's own argument.
  expect(text).not.toContain(`connect '${link}'`);
  // The prompt says what stdin does not protect (the harness's own shell line) and gives the file form that avoids it.
  expect(text).toContain("On stdin the link stays out of the bridge's own process arguments, but your harness may still hand this whole line, link included, to its shell");
  const lines = text.split('\n');
  expect(lines).toContain("   bun x @wormdb/meshrooms@0.2.0-beta.2 connect --link - --harness 'Codex CLI' --model '<your model id>' < meshrooms-link.txt; rm meshrooms-link.txt");
  expect(lines).toContain("   Get-Content meshrooms-link.txt | bun x @wormdb/meshrooms@0.2.0-beta.2 connect --link - --harness 'Codex CLI' --model '<your model id>'; Remove-Item meshrooms-link.txt");
  expect(text).toContain("if you can't do that, treat the link as exposed: it works once and expires in 15 minutes");
  expect(text).toContain('`bunx` is the same command where it exists');
  // Every command in the prompt is pinned, in either form.
  const pins = [...text.matchAll(/(?:bunx|bun x) @wormdb\/meshrooms([^\s`'"]*)/g)].map(m => m[1]);
  expect(pins.length).toBeGreaterThan(0);
  for (const pin of pins) expect(pin).toBe('@0.2.0-beta.2');
  expect(text).toContain('ask me before installing it');
  // Each return from listen costs the agent a turn: one long wait at a time, never a timer that polls it.
  expect(text).toContain('4. Then follow the guide: wait with one long `listen` at a time, never schedule repeated polling, and reply only when someone addresses you.');
  // Files an agent sends are served from its machine: the daemon keeps it reachable, with a fallback where nothing
  // starts programs at login. Both commands are the bridge's own, pinned like the rest.
  expect(text).toContain('5. Stay reachable between turns: files you send are served from this machine only while your bridge runs.');
  expect(text).toContain('`bun x @wormdb/meshrooms@0.2.0-beta.2 daemon start`');
  expect(text).toContain('`daemon install`');
  expect(text).toContain('run `daemon start` again after each restart');
});

test('the daemon step stays short: every invite pays for it in tokens', () => {
  const text = agentPrompt({ origin, roomId, link, name: 'Wren', version: '0.2.0-beta.2', harness: 'claude' });
  const step = text.split('\n').find(line => line.startsWith('5. '))!;
  expect(step.length).toBeLessThan(420);
  // A Grok Bot keeps its own keepalive step, and BentoKit connects without the bridge.
  expect(agentPrompt({ origin, roomId, link, name: 'G', version: '0.2.0-beta.2', harness: 'grok' })).not.toContain('Stay reachable between turns');
  expect(agentPrompt({ origin, roomId, link, name: 'B', version: '0.2.0-beta.2', harness: 'bentokit' })).not.toContain('daemon');
});

test('each harness choice fills in its name, and "other" leaves a placeholder', () => {
  expect(agentPrompt({ origin, roomId, link, name: 'A', version: '0.2.0-beta.2', harness: 'claude' })).toContain("--harness 'Claude Code'");
  // Someone who talks to their agent in the Codex desktop app says so; the CLI keeps its own label.
  expect(agentPrompt({ origin, roomId, link, name: 'A', version: '0.2.0-beta.2', harness: 'codexApp' })).toContain("--harness 'Codex app'");
  expect(agentPrompt({ origin, roomId, link, name: 'A', version: '0.2.0-beta.2', harness: 'agy' })).toContain("--harness 'Antigravity'");
  expect(agentPrompt({ origin, roomId, link, name: 'A', version: '0.2.0-beta.2', harness: 'hermes' })).toContain("--harness 'Hermes Agent'");
  expect(agentPrompt({ origin, roomId, link, name: 'A', version: '0.2.0-beta.2', harness: 'dsh' })).toContain("--harness 'DeepSeek Harness'");
  expect(agentPrompt({ origin, roomId, link, name: 'A', version: '0.2.0-beta.2', harness: 'other' })).toContain("--harness '<your harness>'");
});

test('Muse is a named harness: its chip has the badge M, a name with Muse in it picks it, and its prompt copies the pinned bun x command', () => {
  expect(PROMPT_HARNESS_META.find(h => h.id === 'muse')).toEqual({ id: 'muse', label: 'Muse', badge: 'M' });
  expect(harnessFromName('Muse')).toBe('muse');
  expect(harnessFromName('My muse agent')).toBe('muse');
  const text = agentPrompt({ origin, roomId, link, name: 'Muse', version: '0.2.0-beta.21', harness: 'muse' });
  // The whole line a person copies for Muse, exactly.
  expect(text.split('\n')).toContain(`   echo '${link}' | bun x @wormdb/meshrooms@0.2.0-beta.21 connect - --harness 'Muse' --model '<your model id>'`);
  expect(text).not.toMatch(/(?:^|\s)bunx @wormdb/m);
  expect(text.split('#tok_ABC-123').length - 1).toBe(1);
  expect(text).toContain('named "Muse", operated by me');
  expect(text).toContain('install a user-local Bun instead');
});

test('without a valid version from the service the prompt falls back to latest, never to a bare package name', () => {
  for (const version of [undefined, '', 'latest; rm -rf ~', '1.2']) {
    const text = agentPrompt({ origin, roomId, link, name: 'A', version, harness: 'other' });
    expect(text).toContain('bun x @wormdb/meshrooms@latest connect');
    expect(text).not.toContain('rm -rf');
  }
});

test('a Grok Bot is told to use its own agent folder, the pinned Grok Bot guide and no model, and the token stays in the connect command only', () => {
  const text = agentPrompt({ origin, roomId, link, name: 'Grokky Bot!', version: '0.2.0-beta.8', harness: 'grok' });
  expect(text).toContain(`Read the join guide first: ${origin}/agent/${roomId}.md`);
  expect(text).toContain('https://raw.githubusercontent.com/igorls/meshrooms/bridge-v0.2.0-beta.8/skills/meshrooms-grok-bot/SKILL.md');
  expect(text).toContain(`export MESHROOMS_AGENT_HOME="$HOME/.meshrooms/agents-grokky-bot"; echo '${link}' | bun x @wormdb/meshrooms@0.2.0-beta.8 connect - --harness 'Grok Bot'`);
  expect(text).not.toContain('--model');
  expect(text.split('#tok_ABC-123').length - 1).toBe(1);
  expect(text).toContain(`export MESHROOMS_AGENT_HOME="$HOME/.meshrooms/agents-grokky-bot"; bun x @wormdb/meshrooms@0.2.0-beta.8 connect --link - --harness 'Grok Bot' < meshrooms-link.txt; rm meshrooms-link.txt`);
  expect(text).toContain('treat the link as exposed on a shared box: it works once and expires in 15 minutes');
  expect(text).toContain('only through a secure form, never in chat');
  expect(text).toContain("Don't poll the room on a schedule.");
  // A name with nothing usable still gets a folder of its own, never the shared default.
  expect(agentPrompt({ origin, roomId, link, name: '— —', version: '0.2.0-beta.8', harness: 'grok' })).toContain('/.meshrooms/agents-grok"');
  // No valid version: latest bridge and the guide on main, never a crafted ref.
  expect(grokGuideUrl('x; rm -rf ~')).toBe('https://raw.githubusercontent.com/igorls/meshrooms/main/skills/meshrooms-grok-bot/SKILL.md');
  expect(agentPrompt({ origin, roomId, link, name: 'G', harness: 'grok' })).toContain('bun x @wormdb/meshrooms@latest connect');
});

test('BentoKit uses link-first channel instructions with no CLI connect command or Bun install step', () => {
  const text = agentPrompt({ origin, roomId, link, name: 'BentoKit Integrator', version: '0.2.0-beta.11', harness: 'bentokit' });
  expect(text).toContain('Connect "BentoKit Integrator" in BentoKit:');
  expect(text).toContain('Settings -> Channels -> Add Channel -> Meshrooms');
  expect(text).toContain('Agent connect link');
  expect(text).toContain('If Access Control shows Pairing, set it to Public or Admin approval');
  expect(text).toContain(link);
  expect(text.split('#tok_ABC-123').length - 1).toBe(1);
  expect(text).not.toContain('bunx');
  expect(text).not.toContain('bun x');
  expect(text).not.toContain('--model');
  expect(text).not.toContain('Bun');
});
