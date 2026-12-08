import { describe, expect, it } from 'vitest';
import { fungusPersonName, fungusRoomName, isFungusName } from './fungi-names';

function fixed(value: number): () => number {
  return () => value;
}

describe('fungi names', () => {
  it('gives a room a name in the page language', () => {
    expect(fungusRoomName('en', fixed(0))).toBe('Turkey Tail');
    expect(fungusRoomName('pt-BR', fixed(0))).toBe('Cauda-de-peru');
    expect(fungusRoomName('pt', fixed(0))).toBe('Cauda-de-peru');
    expect(fungusRoomName('fr', fixed(0))).toBe('Turkey Tail');
  });

  it('stays inside the list at the top of the random range', () => {
    expect(isFungusName(fungusRoomName('en', fixed(0.999_999)))).toBe(true);
    expect(isFungusName(fungusPersonName('pt-BR', fixed(0.999_999)))).toBe(true);
  });

  it('rerolls to a different room name', () => {
    expect(fungusRoomName('en', fixed(0), 'Turkey Tail')).not.toBe('Turkey Tail');
  });

  it('gives a person a one-word name', () => {
    for (let i = 0; i < 20; i++) {
      const name = fungusPersonName('en', fixed(i / 20));
      expect(name).not.toMatch(/\s/);
    }
  });

  it('tells a generated name from a chosen one', () => {
    expect(isFungusName('Morel')).toBe(true);
    expect(isFungusName(' Chanterelle ')).toBe(true);
    expect(isFungusName('Ana')).toBe(false);
  });
});
