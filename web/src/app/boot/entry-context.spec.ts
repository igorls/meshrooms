import { resolveEntryContext } from './entry-context';

function boot(href: string) {
  const replaced: string[] = [];
  const win = {
    location: { href },
    history: { state: null, replaceState: (_state: unknown, _title: string, url: string) => replaced.push(url) },
    navigator: { languages: ['en'], language: 'en' },
  } as unknown as Window;
  return { entry: resolveEntryContext(document, win), replaced };
}

describe('resolveEntryContext: the BentoKit Account return', () => {
  it('takes the sign-in state and code, and clears them from the address bar', () => {
    const { entry, replaced } = boot('https://meshrooms.example/rooms#account-state=abc&account-code=xyz');
    expect(entry.accountCallback).toEqual({ state: 'abc', code: 'xyz' });
    expect(replaced).toEqual(['/rooms']);
  });

  it('takes an error the identity service sent back', () => {
    const { entry, replaced } = boot('https://meshrooms.example/rooms#account-error=access_denied');
    expect(entry.accountCallback).toEqual({ error: 'access_denied' });
    expect(replaced).toEqual(['/rooms']);
  });

  it('treats half a return as an invalid one', () => {
    expect(boot('https://meshrooms.example/rooms#account-state=abc').entry.accountCallback).toEqual({ error: 'invalid_request' });
  });

  it('has none on an ordinary load', () => {
    const { entry, replaced } = boot('https://meshrooms.example/rooms');
    expect(entry.accountCallback).toBeNull();
    expect(replaced).toEqual([]);
  });
});
