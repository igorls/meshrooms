import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { LocalAgentsStore } from '../../../state/local/local-agents-store';
import { DIALOG_REF } from '../../../ui/dialog/dialog';
import type { CreateLocalAgentInput, HarnessScan, LocalAgent } from './local-agents.model';
import { NewAgentDialog } from './new-agent-dialog';

describe('mr-new-agent-dialog (browser)', () => {
  async function setup(harnesses: readonly HarnessScan[], agents: readonly Pick<LocalAgent, 'name'>[] = []) {
    const created: CreateLocalAgentInput[] = [];
    const store = {
      harnesses: signal(harnesses).asReadonly(),
      agents: signal(agents).asReadonly(),
      error: signal<unknown>(null).asReadonly(),
      refreshHarnesses: vi.fn(async () => undefined),
      createAgent: vi.fn(async (input: CreateLocalAgentInput) => {
        created.push(input);
        return { id: 'agent-1', name: input.name } as unknown as LocalAgent;
      }),
    };
    const ref = { close: vi.fn(), afterClosed: () => Promise.resolve(undefined) };
    TestBed.configureTestingModule({
      providers: [
        { provide: LocalAgentsStore, useValue: store },
        { provide: DIALOG_REF, useValue: ref },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'local']);
    const fixture = TestBed.createComponent(NewAgentDialog);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const apps = () => Array.from(el.querySelectorAll<HTMLElement>('[ngOption], .mr-new-agent__app'));
    return { fixture, el, apps, store, ref, created };
  }

  const scan: readonly HarnessScan[] = [
    { harness: 'claude', label: 'Claude Code', detected: true, sessionsAvailable: true },
    { harness: 'codex', label: 'Codex', detected: true, sessionsAvailable: true },
    { harness: 'hermes', label: 'Hermes', detected: false, sessionsAvailable: false },
  ];

  it('offers each agent app as a choice with its logo and whether it is on this computer', async () => {
    const { el, apps } = await setup(scan);

    expect(el.querySelector('select')).toBeNull();
    expect(apps().map(a => a.querySelector('.mr-new-agent__app-name')?.textContent?.trim())).toEqual([
      'Claude Code',
      'Codex',
      'Hermes',
    ]);
    expect(apps()[2].textContent).toContain('Not installed');
    expect(apps()[2].getAttribute('aria-disabled')).toBe('true');
    expect(apps()[0].getAttribute('aria-selected')).toBe('true');
    expect(apps()[0].querySelector('svg[data-agent-mark="claude"]')).not.toBeNull();
  });

  it('creates the agent in the app picked, with the name typed, and closes with it', async () => {
    const { fixture, el, apps, ref, created } = await setup(scan);

    apps()[1].dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true }));
    apps()[1].click();
    await fixture.whenStable();
    expect(apps()[1].getAttribute('aria-selected')).toBe('true');

    const name = el.querySelector('input[name="agent-name"]') as HTMLInputElement;
    name.value = 'Reviewer';
    name.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await fixture.whenStable();

    expect(created).toEqual([{ name: 'Reviewer', harness: 'codex' }]);
    expect(ref.close).toHaveBeenCalledWith(expect.objectContaining({ name: 'Reviewer' }));
  });

  it('names the agent after its app when the name is left blank, past the names already taken', async () => {
    const { fixture, el, created } = await setup(scan, [{ name: 'Claude Code' }]);

    const name = el.querySelector('input[name="agent-name"]') as HTMLInputElement;
    expect(name.placeholder).toBe('Claude Code 2');

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await fixture.whenStable();

    expect(created).toEqual([{ name: 'Claude Code 2', harness: 'claude' }]);
  });
});
