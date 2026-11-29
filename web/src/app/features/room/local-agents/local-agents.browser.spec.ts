import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { SelectHarness } from '../../../ui/select/select.harness';
import { LocalCopy } from './local-copy';
import type { CreateLocalAgentInput, HarnessScan } from './local-agents.model';
import { NewAgentForm } from './new-agent-form';

describe('mr-new-agent-form & mr-select (browser)', () => {
  async function setup(harnesses: readonly HarnessScan[]) {
    TestBed.configureTestingModule({
      providers: [
        LocalCopy,
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'local']);
    const fixture = TestBed.createComponent(NewAgentForm);
    fixture.componentRef.setInput('harnesses', harnesses);
    fixture.componentRef.setInput('open', true);
    await fixture.whenStable();
    const loader = TestbedHarnessEnvironment.loader(fixture);
    const select = await loader.getHarness(SelectHarness);
    return { fixture, select };
  }

  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('uses custom themed Aria mr-select for harness selection with zero native <select>', async () => {
    const { fixture, select } = await setup([
      { harness: 'claude', label: 'Claude Code', detected: true, sessionsAvailable: true },
      { harness: 'codex', label: 'Codex', detected: true, sessionsAvailable: true },
      { harness: 'hermes', label: 'Hermes', detected: false, sessionsAvailable: false },
    ]);
    document.documentElement.setAttribute('data-theme', 'dark');
    await fixture.whenStable();

    expect(fixture.nativeElement.querySelector('select')).toBeNull();

    await select.open();
    expect(await select.getOptionTexts()).toEqual([
      'Claude Code',
      'Codex',
      'Hermes (not found)',
    ]);
    await select.selectByText('Codex');
    await fixture.whenStable();

    const emitted: CreateLocalAgentInput[] = [];
    fixture.componentInstance.createAgent.subscribe(val => emitted.push(val));

    const nameInput = fixture.nativeElement.querySelector('input[required]') as HTMLInputElement;
    nameInput.value = 'Reviewer';
    nameInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const form = fixture.nativeElement.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(new Event('submit'));
    await fixture.whenStable();

    expect(emitted).toEqual([{ name: 'Reviewer', harness: 'codex' }]);
  });
});
