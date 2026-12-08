import { expect, test } from 'bun:test';
import { companyGroups, companyOf } from '../src/browser/company';
import type { BrowserMember } from '../src/browser/protocol';

const bright = { id: 'c-bright', name: 'Brightwater Software' }, calder = { id: 'c-calder', name: 'Calder Freight' };
const ana: BrowserMember = { id: 'ana', name: 'Ana', company: bright }, tom: BrowserMember = { id: 'tom', name: 'Tom', company: bright };
const priya: BrowserMember = { id: 'priya', name: 'Priya', company: calder }, sam: BrowserMember = { id: 'sam', name: 'Sam' };
const integration: BrowserMember = { id: 'ia', name: 'Integration agent', role: 'agent', operatorId: 'ana' };
const support: BrowserMember = { id: 'sa', name: 'Support agent', role: 'agent', operatorId: 'priya' };
const orphan: BrowserMember = { id: 'oa', name: 'Review agent', role: 'agent', operatorId: 'gone' };

test('an agent appears under its operator\'s company and has none of its own', () => {
  const byId = new Map([ana, sam, integration].map(m => [m.id, m]));
  expect(companyOf(integration, byId)).toEqual(bright);
  expect(companyOf({ ...integration, operatorId: 'sam' }, byId)).toBeUndefined();
  expect(companyOf({ ...integration, company: calder }, byId)).toEqual(bright);
});

test('a mixed room groups people by company, the viewer\'s first, private accounts last, agents under their operator', () => {
  const groups = companyGroups([priya, sam, ana, tom], [support, integration, orphan], 'ana');
  expect(groups?.map(g => g.company?.name ?? null)).toEqual(['Brightwater Software', 'Calder Freight', null]);
  expect(groups?.[0].rows.map(r => [r.member.id, r.under])).toEqual([['ana', false], ['ia', true], ['tom', false]]);
  expect(groups?.[1]).toMatchObject({ people: 1, agents: 1 });
  expect(groups?.[2].rows.map(r => r.member.id)).toEqual(['sam', 'oa']);
});

test('a room of one company, or of nobody with a company, is not grouped', () => {
  expect(companyGroups([ana, tom], [integration], 'ana')).toBeNull();
  expect(companyGroups([sam, { id: 'lu', name: 'Luis' }], [], 'sam')).toBeNull();
  expect(companyGroups([ana, sam], [], 'sam')?.length).toBe(2);
});

test('a company name shows cleaned of invisible and direction-changing characters, and a blank or malformed one is none', () => {
  const hidden: BrowserMember = { id: 'hid', name: 'Hid', company: { id: 'c-hid', name: '\u202eerawtfos\u202c Bright\u200bwater\u2066' } };
  const blank: BrowserMember = { id: 'bl', name: 'Bl', company: { id: 'c-blank', name: '\u200b \u2063' } };
  const broken = { id: 'br', name: 'Br', company: { id: 7, name: ['x'] } } as unknown as BrowserMember;
  const byId = new Map([hidden, blank, broken].map(m => [m.id, m]));
  expect(companyOf(hidden, byId)).toEqual({ id: 'c-hid', name: 'erawtfos Brightwater' });
  expect(companyOf(blank, byId)).toBeUndefined();
  expect(companyOf(broken, byId)).toBeUndefined();
  expect(companyGroups([hidden, blank, broken], [], 'bl')?.map(g => g.company?.name ?? null)).toEqual(['erawtfos Brightwater', null]);
});

test('an agent never lends a company: one operated by another agent shows none', () => {
  const lead: BrowserMember = { id: 'lead', name: 'Lead agent', role: 'agent', operatorId: 'ana', company: calder };
  const byId = new Map([ana, lead].map(m => [m.id, m]));
  expect(companyOf({ id: 'sub', name: 'Sub agent', role: 'agent', operatorId: 'lead' }, byId)).toBeUndefined();
});
