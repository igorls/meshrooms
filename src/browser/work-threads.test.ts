import { describe, expect, test } from 'bun:test';
import {
  MAX_THREAD_ID_LEN,
  THREAD_SURFACES,
  effectiveSurface,
  formatDecisionKeyThreadId,
  formatDecisionThreadId,
  formatMessageThreadId,
  formatTaskThreadId,
  isKnownThreadSurface,
  isValidThreadSurface,
  parseThreadId,
  shortThreadLabel,
  validateThreadFields,
} from './work-threads';

const U1 = '11111111-2222-3333-4444-555555555555';
const U2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

describe('parseThreadId', () => {
  test('parses valid known thread kinds with lowercase UUIDs', () => {
    expect(parseThreadId(formatTaskThreadId(U1))).toEqual({
      kind: 'task',
      taskId: U1,
      raw: `task:${U1}`,
    });
    expect(parseThreadId(formatDecisionThreadId(U1, U2))).toEqual({
      kind: 'decision',
      createdBy: U1,
      decisionId: U2,
      decisionKey: `${U1}:${U2}`,
      raw: `decision:${U1}:${U2}`,
    });
    expect(parseThreadId(formatDecisionKeyThreadId(`${U1}:${U2}`))).toEqual({
      kind: 'decision',
      createdBy: U1,
      decisionId: U2,
      decisionKey: `${U1}:${U2}`,
      raw: `decision:${U1}:${U2}`,
    });
    expect(parseThreadId(formatMessageThreadId(U1))).toEqual({
      kind: 'message',
      messageId: U1,
      raw: `message:${U1}`,
    });
  });

  test('rejects known kinds with bad part counts or non-UUID parts (no unknown fallthrough)', () => {
    expect(parseThreadId('task:not-a-uuid')).toBeNull();
    expect(parseThreadId(`task:${U2.toUpperCase()}`)).toBeNull();
    expect(parseThreadId(`task:${U1}:${U2}`)).toBeNull();
    expect(parseThreadId(`decision:${U1}`)).toBeNull();
    expect(parseThreadId(`decision:${U1}:bad`)).toBeNull();
    expect(parseThreadId(`decision:${U1}:${U2}:${U1}`)).toBeNull();
    expect(parseThreadId('message:short')).toBeNull();
    expect(parseThreadId(`message:${U1}:${U2}`)).toBeNull();
  });

  test('parses forward-compatible unknown kinds within grammar and length limits', () => {
    expect(parseThreadId('file:doc-123:v2')).toEqual({
      kind: 'unknown',
      prefix: 'file',
      parts: ['doc-123', 'v2'],
      raw: 'file:doc-123:v2',
    });
    expect(parseThreadId('canvas-node:a:b:c:d')).toEqual({
      kind: 'unknown',
      prefix: 'canvas-node',
      parts: ['a', 'b', 'c', 'd'],
      raw: 'canvas-node:a:b:c:d',
    });
    // More than 4 segments
    expect(parseThreadId('file:a:b:c:d:e')).toBeNull();
    // Invalid prefix characters / uppercase
    expect(parseThreadId('File:abc')).toBeNull();
    expect(parseThreadId('1file:abc')).toBeNull();
    expect(parseThreadId('file:')).toBeNull();
    expect(parseThreadId('file')).toBeNull();
    // Over MAX_THREAD_ID_LEN (160)
    const longValid = `file:${'a'.repeat(50)}:${'b'.repeat(50)}:${'c'.repeat(50)}`;
    expect(longValid.length).toBeLessThanOrEqual(MAX_THREAD_ID_LEN);
    expect(parseThreadId(longValid)?.kind).toBe('unknown');
    const tooLong = `file:${'a'.repeat(55)}:${'b'.repeat(55)}:${'c'.repeat(55)}`;
    expect(tooLong.length).toBeGreaterThan(MAX_THREAD_ID_LEN);
    expect(parseThreadId(tooLong)).toBeNull();
    // Non-strings
    expect(parseThreadId(null)).toBeNull();
    expect(parseThreadId(123)).toBeNull();
    expect(parseThreadId('')).toBeNull();
  });
});

describe('surface validation & effectiveSurface', () => {
  test('validates surface grammar and distinguishes known vs unknown surfaces', () => {
    expect(THREAD_SURFACES).toEqual(['thread', 'needs-human', 'outcome']);
    for (const s of THREAD_SURFACES) {
      expect(isValidThreadSurface(s)).toBe(true);
      expect(isKnownThreadSurface(s)).toBe(true);
      expect(effectiveSurface(s)).toBe(s);
    }
    expect(effectiveSurface(undefined)).toBe('thread');
    expect(isValidThreadSurface('summary-card')).toBe(true);
    expect(isKnownThreadSurface('summary-card')).toBe(false);
    expect(effectiveSurface('summary-card')).toBe('unknown');

    expect(isValidThreadSurface('')).toBe(false);
    expect(isValidThreadSurface('Needs-Human')).toBe(false);
    expect(isValidThreadSurface('needs_human')).toBe(false);
    expect(isValidThreadSurface('1surface')).toBe(false);
    expect(isValidThreadSurface('a'.repeat(17))).toBe(false);
    expect(isValidThreadSurface(null)).toBe(false);
  });
});

describe('validateThreadFields', () => {
  test('accepts absent fields and valid combinations', () => {
    expect(validateThreadFields({ id: U1 })).toBe(true);
    expect(validateThreadFields({ id: U1, threadId: `task:${U2}` })).toBe(true);
    expect(validateThreadFields({ id: U1, threadId: `task:${U2}`, surface: 'needs-human' })).toBe(true);
    expect(validateThreadFields({ id: U1, threadId: `task:${U2}`, surface: 'future-kind' })).toBe(true);
    expect(validateThreadFields({ id: U1, threadId: `message:${U2}`, surface: 'outcome' })).toBe(true);
  });

  test('refuses surface without threadId', () => {
    expect(validateThreadFields({ id: U1, surface: 'needs-human' })).toBe(false);
    expect(validateThreadFields({ id: U1, surface: 'thread' })).toBe(false);
  });

  test('refuses self-thread message:<ownMessageId>', () => {
    expect(validateThreadFields({ id: U1, threadId: `message:${U1}` })).toBe(false);
    expect(validateThreadFields({ id: U1, threadId: `message:${U1}`, surface: 'outcome' })).toBe(false);
  });

  test('refuses malformed threadId or surface', () => {
    expect(validateThreadFields({ id: U1, threadId: 'task:bad' })).toBe(false);
    expect(validateThreadFields({ id: U1, threadId: `task:${U2}`, surface: 'BAD' })).toBe(false);
    expect(validateThreadFields({ id: U1, threadId: 42 })).toBe(false);
  });
});

describe('shortThreadLabel', () => {
  test('formats short structural labels without localized prose', () => {
    expect(shortThreadLabel(`task:${U1}`)).toBe('task:11111111');
    expect(shortThreadLabel(`decision:${U1}:${U2}`)).toBe('decision:aaaaaaaa');
    expect(shortThreadLabel(`message:${U1}`)).toBe('message:11111111');
    expect(shortThreadLabel('file:document-999')).toBe('file:document');
  });
});
