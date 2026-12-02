import { describe, expect, test } from 'bun:test';
import {
  MAX_TOPIC_DEPTH,
  MAX_TOPIC_SEGMENT_LEN,
  MAX_TOPIC_TAG_LEN,
  formatTopicDisplay,
  isValidTopicTag,
  normalizeTopicTag,
  parseTopicTag,
  topicAncestors,
  topicMatchesFilter,
} from './work-topics';
import { foldBoard, taskBody, validTaskBody } from './board';
import { foldDecisions, openDecision, reviseDecision, validDecisionBody } from './decisions';

describe('work-topics protocol', () => {
  test('parseTopicTag & isValidTopicTag accept valid 1..3 level tags and reject malformed/prototype/oversized inputs', () => {
    expect(parseTopicTag('room-ui')).toEqual({
      path: 'room-ui',
      segments: ['room-ui'],
      parentPath: null,
      slug: 'room-ui',
      depth: 1,
    });
    expect(parseTopicTag('room-ui/product/topics')).toEqual({
      path: 'room-ui/product/topics',
      segments: ['room-ui', 'product', 'topics'],
      parentPath: 'room-ui/product',
      slug: 'topics',
      depth: 3,
    });
    expect(isValidTopicTag('a/b/c')).toBe(true);
    expect(isValidTopicTag('0-alpha/9-beta')).toBe(true);

    // Reject empty, wrong types, depth > 3, uppercase, spaces, leading/trailing slash, leading dash, forbidden keys, length caps
    const invalid: unknown[] = [
      '',
      null,
      undefined,
      42,
      {},
      'Room-UI',
      'room ui',
      'room_ui',
      '-leading',
      '/leading',
      'trailing/',
      'a//b',
      'a/b/c/d',
      '__proto__',
      'a/__proto__',
      'constructor',
      'a/constructor/b',
      'prototype',
      'a/prototype',
      'a'.repeat(MAX_TOPIC_SEGMENT_LEN + 1),
      `${'a'.repeat(27)}/${'b'.repeat(27)}/${'c'.repeat(27)}`, // 83 > MAX_TOPIC_TAG_LEN (80)
    ];
    for (const bad of invalid) {
      expect(parseTopicTag(bad)).toBeNull();
      expect(isValidTopicTag(bad)).toBe(false);
    }
    expect(MAX_TOPIC_DEPTH).toBe(3);
    expect(MAX_TOPIC_TAG_LEN).toBe(80);
    expect(MAX_TOPIC_SEGMENT_LEN).toBe(32);
  });

  test('normalizeTopicTag strips #, splits / or ›, lowercases, maps spaces/underscores to -, and validates', () => {
    expect(normalizeTopicTag('#Room UI › Product_Design / Topics')).toBe('room-ui/product-design/topics');
    expect(normalizeTopicTag('  ##  My__Tag  ')).toBe('my-tag');
    expect(normalizeTopicTag('a / b › c')).toBe('a/b/c');
    expect(normalizeTopicTag('a / b / c / d')).toBeNull();
    expect(normalizeTopicTag('#')).toBeNull();
    expect(normalizeTopicTag('room-ui/__proto__')).toBeNull();
    expect(normalizeTopicTag('a//b')).toBeNull();
    expect(normalizeTopicTag('---')).toBeNull();
  });

  test('topicAncestors returns shallow-to-deep ancestor chain', () => {
    expect(topicAncestors('room-ui')).toEqual(['room-ui']);
    expect(topicAncestors('room-ui/product/topics')).toEqual([
      'room-ui',
      'room-ui/product',
      'room-ui/product/topics',
    ]);
    expect(topicAncestors('INVALID')).toEqual([]);
  });

  test('topicMatchesFilter matches exact and descendant paths without prefix collisions', () => {
    expect(topicMatchesFilter(undefined, null)).toBe(true);
    expect(topicMatchesFilter('room-ui', null)).toBe(true);
    expect(topicMatchesFilter(undefined, 'room-ui')).toBe(false);
    expect(topicMatchesFilter('room-ui', 'room-ui')).toBe(true);
    expect(topicMatchesFilter('room-ui/product', 'room-ui')).toBe(true);
    expect(topicMatchesFilter('room-ui/product/topics', 'room-ui')).toBe(true);
    expect(topicMatchesFilter('room-ui2', 'room-ui')).toBe(false);
    expect(topicMatchesFilter('room-ui2/product', 'room-ui')).toBe(false);
    expect(topicMatchesFilter('room-ui', 'room-ui/product')).toBe(false);
  });

  test('formatTopicDisplay formats segments with # and › separator', () => {
    expect(formatTopicDisplay('room-ui')).toBe('#room-ui');
    expect(formatTopicDisplay('room-ui/product/topics')).toBe('#room-ui › product › topics');
  });
});


describe('topicTag integration across board and decisions', () => {
  const ROOM_ID = '11111111-1111-1111-1111-111111111111';
  const DEVICE_ID = 'a'.repeat(64);
  const MEMBER_ID = '33333333-3333-3333-3333-333333333333';

  test('taskBody & foldBoard set, preserve, clear, and reject invalid topicTag', () => {
    const createOp = taskBody({
      roomId: ROOM_ID,
      deviceId: DEVICE_ID,
      memberId: MEMBER_ID,
      change: { title: 'Fix CI', topicTag: 'infra/ci' },
    });
    expect(createOp.topicTag).toBe('infra/ci');
    expect(validTaskBody(createOp, ROOM_ID)).toBe(true);

    const folded1 = foldBoard([createOp]);
    expect(folded1[0].topicTag).toBe('infra/ci');

    const clearOp = taskBody({
      roomId: ROOM_ID,
      deviceId: DEVICE_ID,
      memberId: MEMBER_ID,
      current: folded1[0],
      change: { topicTag: null },
    });
    expect(clearOp.topicTag).toBeUndefined();
    expect(validTaskBody(clearOp, ROOM_ID)).toBe(true);
    const folded2 = foldBoard([createOp, clearOp]);
    expect(folded2[0].topicTag).toBeUndefined();

    expect(validTaskBody({ ...createOp, topicTag: 'bad/a/b/c' }, ROOM_ID)).toBe(false);
    expect(() =>
      taskBody({
        roomId: ROOM_ID,
        deviceId: DEVICE_ID,
        memberId: MEMBER_ID,
        change: { title: 'X', topicTag: 'bad/a/b/c' },
      })
    ).toThrow();
  });

  test('openDecision, reviseDecision & foldDecisions preserve and validate topicTag', () => {
    const author = { roomId: ROOM_ID, deviceId: DEVICE_ID, memberId: MEMBER_ID };
    const openOp = openDecision({
      ...author,
      question: 'Ship v2?',
      mode: 'choice',
      options: ['Yes', 'No'],
      topicTag: 'release/v2',
    });
    expect(openOp.topicTag).toBe('release/v2');
    expect(validDecisionBody(openOp, ROOM_ID)).toBe(true);

    const dec1 = foldDecisions([openOp], { ownerId: MEMBER_ID, members: [{ id: MEMBER_ID, role: 'human' }] })[0];
    expect(dec1.topicTag).toBe('release/v2');

    const revOp = reviseDecision(author, dec1, { addOption: 'Defer' });
    expect(revOp.topicTag).toBe('release/v2');

    const dec2 = foldDecisions([openOp, revOp], { ownerId: MEMBER_ID, members: [{ id: MEMBER_ID, role: 'human' }] })[0];
    expect(dec2.topicTag).toBe('release/v2');

    // The topic is set when the decision opens. A later revision, from another member or an older client that doesn't
    // carry the field, can add its option but never moves the decision to another topic or out of its topic.
    const OTHER = '44444444-4444-4444-4444-444444444444';
    const room = { ownerId: MEMBER_ID, members: [{ id: MEMBER_ID, role: 'human' as const }, { id: OTHER, role: 'human' as const }] };
    const theirs = reviseDecision({ roomId: ROOM_ID, deviceId: 'b'.repeat(64), memberId: OTHER }, dec1, { addOption: 'Later' });
    for (const moved of [{ ...theirs, topicTag: 'elsewhere' }, (({ topicTag: _, ...rest }) => rest)(theirs)]) {
      const folded = foldDecisions([openOp, moved], room)[0];
      expect(folded.options.map(o => o.label)).toContain('Later');
      expect(folded.topicTag).toBe('release/v2');
    }

    expect(validDecisionBody({ ...openOp, topicTag: 'Invalid/Upper' }, ROOM_ID)).toBe(false);
    expect(() =>
      openDecision({
        ...author,
        question: 'Bad?',
        mode: 'choice',
        options: ['A', 'B'],
        topicTag: 'a/b/c/d',
      })
    ).toThrow();
  });
});
