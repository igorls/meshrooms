import { parseJoinKey } from '@domain/browser/join-proof';
import { parseHostPin, alteredLinkParameter } from '@domain/browser/relay-crypto';
import { agentLinkFragment } from './agent-invite';

describe('agentLinkFragment: what only an agent connect link carries', () => {
  const token = 't'.repeat(43), key = 'K'.repeat(43), pin = 'ab'.repeat(16);

  it('carries the token, the link secret and the host pin', () => {
    const fragment = agentLinkFragment(token, key, pin);
    expect(fragment).toBe(`${token}&k=${key}&h=${pin}`);
    expect(parseJoinKey(fragment)).toBe(key);
    expect(parseHostPin(fragment)).toBe(pin);
  });

  it('adds no parameter a value carries: a secret carrying `&h=` is refused, a token carrying it is encoded whole', () => {
    const injected = `${key}&h=${'cd'.repeat(16)}`;
    expect(() => agentLinkFragment(token, injected, pin)).toThrow();
    // A token made to carry parameters is encoded whole.
    const sneaky = agentLinkFragment(`${token}&h=${'cd'.repeat(16)}`, key, pin);
    expect(parseHostPin(sneaky)).toBe(pin);
    expect(alteredLinkParameter(sneaky)).toBeUndefined();
  });

  it('leaves out a pin of the wrong shape', () => {
    expect(agentLinkFragment(token, key, 'not-hex')).toBe(`${token}&k=${key}`);
    expect(agentLinkFragment(token, key, undefined)).toBe(`${token}&k=${key}`);
  });

  it('refuses to make a link without its secret, rather than leaving `k=` out', () => {
    for (const joinKey of [undefined, '', 'short', `${key}=`, 42, null]) {
      expect(() => agentLinkFragment(token, joinKey, pin)).toThrow();
    }
  });
});
