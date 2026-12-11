import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserAgent, sendThreadFields } from './browser-agent';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const TASK_ID = '44444444-4444-4444-8444-444444444444';

describe('sendThreadFields thread inheritance', () => {
  test('inherits threadId when replying to a message inside a thread without --thread', () => {
    const fields = sendThreadFields(UUID_2, UUID_1, {}, `message:${UUID_3}`);
    expect(fields).toEqual({ threadId: `message:${UUID_3}` });
  });

  test('inherits task threadId for --outcome instead of spawning a new message sub-thread', () => {
    const fields = sendThreadFields(UUID_2, UUID_1, { surface: 'outcome' }, `task:${TASK_ID}`);
    expect(fields).toEqual({ threadId: `task:${TASK_ID}`, surface: 'outcome' });
  });

  test('explicit --thread takes precedence over replyTargetThreadId', () => {
    const fields = sendThreadFields(UUID_2, UUID_1, { threadId: `task:${TASK_ID}` }, `message:${UUID_3}`);
    expect(fields).toEqual({ threadId: `task:${TASK_ID}` });
  });

  test('top-level reply without --thread or surface stays top-level', () => {
    const fields = sendThreadFields(UUID_2, UUID_1, {}, undefined);
    expect(fields).toEqual({});
  });

  test('top-level --outcome reply still defaults to message:<replyTo>', () => {
    const fields = sendThreadFields(UUID_2, UUID_1, { surface: 'outcome' }, undefined);
    expect(fields).toEqual({ threadId: `message:${UUID_1}`, surface: 'outcome' });
  });
});

describe('BrowserAgent.view thread metadata', () => {
  test('exposes threadId and surface on stored messages in view()', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr-thread-view-'));
    try {
      const agent = new BrowserAgent(dir, 'http://127.0.0.1:1', UUID_1, { mkdir: true });
      mkdirSync(agent.dir, { recursive: true });
      writeFileSync(
        join(agent.dir, 'members.json'),
        JSON.stringify({
          memberId: UUID_2,
          members: [
            { id: UUID_2, name: 'Scout', role: 'agent' },
            { id: UUID_3, name: 'Igor', role: 'human' },
          ],
          devices: [],
        }),
      );
      writeFileSync(
        join(agent.dir, 'messages.json'),
        JSON.stringify([
          {
            packet: {
              body: {
                kind: 'message',
                roomId: UUID_1,
                id: UUID_3,
                deviceId: 'dev-human',
                memberId: UUID_3,
                text: '@Scout check this inside the thread',
                at: 1_700_000_000_000,
                threadId: `task:${TASK_ID}`,
                surface: 'needs-human',
              },
              signature: 'sig',
            },
            receipts: [],
          },
        ]),
      );

      const view = agent.view();
      expect(view.messages).toHaveLength(1);
      expect(view.messages[0]?.threadId).toBe(`task:${TASK_ID}`);
      expect(view.messages[0]?.surface).toBe('needs-human');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
