import { AGENT_MARKS, agentMarkFor } from './agent-marks';

/**
 * The marks are third-party artwork drawn through attribute bindings. Each value is held to the shape the build's
 * allow-list produced, so a hand edit cannot slip markup, a script URL or an outside reference into the page.
 */
const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\-\s]+$/;
const HEX = /^#[0-9A-F]{6}$/;
const VIEW_BOX = /^-?\d+(\.\d+)? -?\d+(\.\d+)? \d+(\.\d+)? \d+(\.\d+)?$/;

describe('AGENT_MARKS', () => {
  it.each(Object.entries(AGENT_MARKS))('%s holds only path data, colours and in-range gradient refs', (_, mark) => {
    expect(Object.keys(mark).sort()).toEqual(['gradients', 'paths', 'viewBox']);
    expect(mark.viewBox).toMatch(VIEW_BOX);
    expect(mark.paths.length).toBeGreaterThan(0);
    for (const path of mark.paths) {
      expect(Object.keys(path).every(key => ['d', 'fill', 'gradient', 'evenodd'].includes(key))).toBe(true);
      expect(path.d).toMatch(PATH_DATA);
      if (path.gradient === undefined) {
        expect(path.fill === 'currentColor' || HEX.test(path.fill ?? '')).toBe(true);
      } else {
        expect(path.fill).toBeUndefined();
        expect(Number.isInteger(path.gradient)).toBe(true);
        expect(mark.gradients[path.gradient]).toBeDefined();
      }
    }
    for (const gradient of mark.gradients) {
      expect(Object.keys(gradient).sort()).toEqual(['stops', 'x1', 'x2', 'y1', 'y2']);
      for (const value of [gradient.x1, gradient.y1, gradient.x2, gradient.y2]) {
        expect(Number.isFinite(value)).toBe(true);
      }
      for (const stop of gradient.stops) {
        expect(stop.color).toMatch(HEX);
        expect(stop.offset).toBeGreaterThanOrEqual(0);
        expect(stop.offset).toBeLessThanOrEqual(1);
        if (stop.opacity !== undefined) expect(stop.opacity >= 0 && stop.opacity <= 1).toBe(true);
      }
    }
  });
});

describe('agentMarkFor', () => {
  it.each([
    ['claude', 'claude'],
    ['Claude Code', 'claude'],
    ['Claude Code (VS Code)', 'claude'],
    ['codex', 'codex'],
    ['codexApp', 'codex'],
    ['Codex CLI', 'codex'],
    ['Codex app', 'codex'],
    ['agy', 'agy'],
    ['Antigravity', 'agy'],
    ['hermes', 'hermes'],
    ['Hermes Agent', 'hermes'],
    ['grok', 'grok'],
    ['Grok Bot', 'grok'],
    ['dsh', 'deepseek'],
    ['DeepSeek Harness', 'deepseek'],
    ['bentokit', 'bentokit'],
    ['BentoKit', 'bentokit'],
    ['copilot', 'copilot'],
    ['GitHub Copilot', 'copilot'],
    ['Copilot CLI', 'copilot'],
    ['cursor', 'cursor'],
    ['Cursor Agent', 'cursor'],
    ['opencode', 'opencode'],
    ['OpenCode', 'opencode'],
    ['goose', 'goose'],
    ['Goose', 'goose'],
    ['cline', 'cline'],
    ['Cline', 'cline'],
  ])('%s → %s', (name, mark) => {
    expect(agentMarkFor(name)).toBe(mark);
  });

  it.each(['exec', 'Custom command', 'other', 'Windsurf', 'Claude Desktop', 'my-codex-wrapper', 'GitHub', '', '   ', null, undefined])(
    'leaves %s as text',
    name => {
      expect(agentMarkFor(name)).toBeNull();
    }
  );
});
