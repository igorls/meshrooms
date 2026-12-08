import { expect, test } from 'bun:test';
import {
  NOTIFY_CATALOG, NOTIFY_KINDS, clockToMinutes, defaultNotifySettings, inQuietHours, minutesToClock, normalizeNotifySettings, notifyAllows, notifyHeld, notifyKindOn,
  notifyKindsFor, notifyLine, notifySilent, pauseUntil,
} from './notify-catalog';

test('the catalogue: every kind has a tier and a default; almost all are on; what guards the computer can\'t be turned off', () => {
  expect(Object.keys(NOTIFY_CATALOG).sort()).toEqual([...NOTIFY_KINDS].sort());
  const off = NOTIFY_KINDS.filter(kind => !NOTIFY_CATALOG[kind].on);
  expect(off).toEqual(['decision-closed', 'member-joined']);
  expect(NOTIFY_KINDS.filter(kind => NOTIFY_CATALOG[kind].locked)).toEqual(['approval', 'agent-security']);
  // Each surface is offered only what it can tell, by tier; a room's own messages have no switch.
  expect(notifyKindsFor('browser')).toEqual({
    urgent: ['agent-request', 'join-request'],
    'for-you': ['mention', 'reply', 'needs-person', 'decision', 'task', 'agent-unreachable', 'admitted'],
    info: ['room-closed'],
  });
  const desktop = notifyKindsFor('desktop');
  expect(desktop.urgent).toEqual(['agent-request', 'join-request', 'approval', 'agent-stopped', 'agent-security']);
  expect(desktop.info).toEqual(['agents-live', 'room-closed', 'remote-control', 'update', 'service', 'decision-closed', 'member-joined']);
  expect(Object.values(desktop).flat()).not.toContain('message');
});

test('settings read from anywhere are cleaned: unknown values fall back, defaults are not stored, locked kinds stay on', () => {
  expect(normalizeNotifySettings(undefined)).toEqual(defaultNotifySettings());
  expect(normalizeNotifySettings('nonsense')).toEqual(defaultNotifySettings());
  const settings = normalizeNotifySettings({ enabled: false, sound: 'none', previews: false, badge: false, kinds: { mention: false, reply: true, approval: false, 'member-joined': true, message: false, made: 'up' },
    quiet: { enabled: true, from: 23 * 60, to: 6 * 60 + 30 }, pausedUntil: 1_800_000_000_000.7 });
  expect(settings).toEqual({ enabled: false, sound: 'none', previews: false, badge: false, kinds: { mention: false, 'member-joined': true }, quiet: { enabled: true, from: 1380, to: 390 }, pausedUntil: 1_800_000_000_000 });
  expect(notifyKindOn(settings, 'mention')).toBe(false);
  expect(notifyKindOn(settings, 'reply')).toBe(true);
  expect(notifyKindOn(settings, 'approval')).toBe(true);
  expect(notifyKindOn(defaultNotifySettings(), 'member-joined')).toBe(false);
  expect(normalizeNotifySettings({ quiet: { enabled: true, from: -1, to: 1440 }, pausedUntil: 'soon' }).quiet).toEqual({ enabled: true, from: 22 * 60, to: 7 * 60 });
});

test('what may be told now: the master switch, a kind\'s own, a pause and quiet hours; who rings', () => {
  const noon = new Date(2026, 0, 5, 12, 0).getTime(), night = new Date(2026, 0, 5, 23, 30).getTime(), on = defaultNotifySettings();
  expect(notifyAllows(on, 'mention', noon)).toBe(true);
  expect(notifyAllows({ ...on, enabled: false }, 'mention', noon)).toBe(false);
  expect(notifyAllows({ ...on, enabled: false }, 'agent-security', noon)).toBe(true);
  expect(notifyAllows({ ...on, kinds: { mention: false } }, 'mention', noon)).toBe(false);
  expect(notifyAllows({ ...on, pausedUntil: noon + 1 }, 'join-request', noon)).toBe(false);
  expect(notifyAllows({ ...on, pausedUntil: noon }, 'join-request', noon)).toBe(true);
  const quiet = { ...on, quiet: { enabled: true, from: 22 * 60, to: 7 * 60 } };
  expect(notifyHeld(quiet, night)).toBe(true);
  expect(notifyHeld(quiet, noon)).toBe(false);
  expect(notifyAllows(quiet, 'approval', night)).toBe(true);
  expect(inQuietHours({ enabled: true, from: 600, to: 600 }, 30)).toBe(true);
  expect([notifySilent(on, 'urgent'), notifySilent(on, 'for-you'), notifySilent(on, 'info')]).toEqual([false, false, true]);
  expect([notifySilent({ ...on, sound: 'urgent' }, 'urgent'), notifySilent({ ...on, sound: 'urgent' }, 'for-you')]).toEqual([false, true]);
  expect(notifySilent({ ...on, sound: 'none' }, 'urgent')).toBe(true);
  expect(pauseUntil('hour', noon)).toBe(noon + 3_600_000);
  const tomorrow = new Date(pauseUntil('tomorrow', night));
  expect([tomorrow.getDate(), tomorrow.getHours(), tomorrow.getMinutes()]).toEqual([6, 8, 0]);
});

test('a time of day and a line of somebody else\'s text', () => {
  expect(minutesToClock(22 * 60 + 5)).toBe('22:05');
  expect(clockToMinutes('07:30')).toBe(450);
  expect([clockToMinutes('24:00'), clockToMinutes('7:30'), clockToMinutes('07:60'), clockToMinutes('')]).toEqual([undefined, undefined, undefined, undefined]);
  expect(notifyLine('Plan‮gnp.exe‬ room\r\nnext line\u0007')).toBe('Plangnp.exe room next line');
  expect(notifyLine('a​b⁦c⁩d')).toBe('abcd');
  expect(Array.from(notifyLine('😀'.repeat(200)))).toHaveLength(80);
  expect(notifyLine('😀'.repeat(200)).endsWith('…')).toBe(true);
  expect(notifyLine(undefined)).toBe('');
  expect(notifyLine('  Core   Team  ', 40)).toBe('Core Team');
});
