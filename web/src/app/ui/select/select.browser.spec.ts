import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { Select } from './select';
import { SelectHarness } from './select.harness';
import type { SelectOption } from './select.model';

@Component({
  imports: [Select],
  template: `
    <div class="select-box">
      <mr-select
        [options]="options"
        [(value)]="value"
        [size]="size()"
        ariaLabel="Language"
      />
    </div>
  `,
})
class SelectHost {
  readonly options: readonly SelectOption[] = [
    { value: 'browser', label: 'Browser default' },
    { value: 'en', label: 'English' },
    { value: 'pt-BR', label: 'Português (Brasil)' },
  ];
  readonly value = signal<string | null>('browser');
  readonly size = signal<'regular' | 'compact'>('regular');
}

describe('mr-select (M0a custom Aria select spike)', () => {
  async function createHost() {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: ['common'],
          loader: async () => ({
            select: { placeholder: 'Select', empty: 'Empty' },
          }),
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common']);
    const fixture = TestBed.createComponent(SelectHost);
    await fixture.whenStable();
    const loader = TestbedHarnessEnvironment.loader(fixture);
    const harness = await loader.getHarness(SelectHarness);
    return { fixture, harness };
  }

  it('opens inline popover listbox, selects an option, and never renders a native <select>', async () => {
    const { fixture, harness } = await createHost();

    expect(fixture.nativeElement.querySelector('select')).toBeNull();

    const trigger = fixture.nativeElement.querySelector('[role="combobox"]') as HTMLElement;
    expect(trigger).toBeTruthy();
    expect(await harness.getTriggerText()).toBe('Browser default');

    await harness.open();
    expect(await harness.isExpanded()).toBe(true);

    const listbox = fixture.nativeElement.querySelector('[role="listbox"]') as HTMLElement;
    expect(listbox).toBeTruthy();
    expect(listbox.closest('[popover]')).toBeTruthy();

    expect(await harness.getOptionTexts()).toEqual([
      'Browser default',
      'English',
      'Português (Brasil)',
    ]);

    await harness.selectByText('Português (Brasil)');
    await fixture.whenStable();

    expect(fixture.componentInstance.value()).toBe('pt-BR');
    expect(await harness.isExpanded()).toBe(false);
    expect(await harness.getTriggerText()).toBe('Português (Brasil)');
  });

  it('never truncates "Browser default" inside a narrow compact trigger', async () => {
    const { fixture, harness } = await createHost();
    fixture.componentInstance.size.set('compact');
    fixture.componentInstance.value.set('en');
    const box = fixture.nativeElement.querySelector('.select-box') as HTMLElement;
    box.style.inlineSize = '84px';
    await fixture.whenStable();

    await harness.open();
    await fixture.whenStable();

    const trigger = fixture.nativeElement.querySelector('[role="combobox"]') as HTMLElement;
    const popup = fixture.nativeElement.querySelector('.mr-select__popup') as HTMLElement;
    const firstLabel = popup.querySelector('.mr-select__option-label') as HTMLElement;

    expect(popup.getBoundingClientRect().width).toBeGreaterThan(trigger.getBoundingClientRect().width);
    expect(firstLabel.scrollWidth).toBeLessThanOrEqual(firstLabel.clientWidth + 1);
  });
});
