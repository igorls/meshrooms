import { describe, expect, test } from 'bun:test';
import { Linter } from 'eslint';
import noCopyLiteral from './no-copy-literal';

function lint(code: string, options?: { drawCalls?: string[] }) {
  const linter = new Linter();
  return linter.verify(code, [
    {
      plugins: { mr: { rules: { 'no-copy-literal': noCopyLiteral } } },
      rules: {
        'mr/no-copy-literal': options ? ['error', options] : 'error',
      },
    },
  ]);
}

describe('mr/no-copy-literal', () => {
  test('flags hardcoded document.title and ariaLabel assignments', () => {
    expect(lint(`document.title = 'Meshrooms';`).length).toBe(1);
    expect(lint(`el.ariaLabel = 'Close dialog';`).length).toBe(1);
    expect(lint(`el.textContent = 'Saving';`).length).toBe(1);
  });

  test('allows dynamic expressions and non-alphabetic strings', () => {
    expect(lint(`document.title = t.title;`).length).toBe(0);
    expect(lint(`el.textContent = '';`).length).toBe(0);
    expect(lint(`el.textContent = '123';`).length).toBe(0);
  });

  test('flags announce and setAttribute aria-label literals', () => {
    expect(lint(`announcer.announce('Message sent');`).length).toBe(1);
    expect(lint(`el.setAttribute('aria-label', 'Options');`).length).toBe(1);
    expect(lint(`el.setAttribute('data-state', 'open');`).length).toBe(0);
  });

  test('flags renderer drawCalls literals when configured', () => {
    expect(lint(`ctx.fillText('Untitled', 0, 0);`, { drawCalls: ['fillText', 'strokeText'] }).length).toBe(1);
    expect(lint(`ctx.fillText(labels.untitled, 0, 0);`, { drawCalls: ['fillText', 'strokeText'] }).length).toBe(0);
  });
});
