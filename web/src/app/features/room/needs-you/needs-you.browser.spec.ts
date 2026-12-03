import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { BrowserMember } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import type { AttentionState } from '../../../state/room/attention-store';
import { NeedsYou } from './needs-you';

/** What an element's tooltip says: `mrTooltip` describes its trigger through a hidden element. */
function tooltipOf(el: Element): string | null {
  const id = el.getAttribute('aria-describedby')?.split(' ')[0];
  return (id && document.getElementById(id)?.textContent) || null;
}

@Component({
  imports: [NeedsYou],
  template: `
    <div class="needs-box">
      <mr-needs-you [attention]="attention()" [members]="members" />
    </div>
  `,
})
class NeedsYouBrowserHost {
  readonly members: readonly BrowserMember[] = [{ id: 'm-ada', name: 'Ada', role: 'agent' }];
  readonly attention = signal<AttentionState>({
    messages: [],
    decisions: [],
    tasks: [
      {
        id: 't-1',
        title: 'Build dark-mode verification screenshot test',
        notes: '',
        status: 'done',
        assigneeId: 'm-ada',
        finished: { by: 'm-ada', at: new Date(Date.now() - 5_000).toISOString(), revision: 2 },
        createdBy: 'm-ada',
        updatedBy: 'm-ada',
        updatedAt: new Date(Date.now() - 5_000).toISOString(),
        revision: 2,
      },
    ],
  });
}

describe('mr-needs-you (browser)', () => {
  async function setup() {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'mesh']);
    const fixture = TestBed.createComponent(NeedsYouBrowserHost);
    await fixture.whenStable();
    return fixture;
  }

  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('keeps single-task chip non-clipped with accessible title tooltip and supports dark mode', async () => {
    const fixture = await setup();
    const box = fixture.nativeElement.querySelector('.needs-box') as HTMLElement;
    box.style.maxInlineSize = '340px';
    document.documentElement.setAttribute('data-theme', 'dark');
    await fixture.whenStable();

    const chip = fixture.nativeElement.querySelector('mr-attention-chip button') as HTMLButtonElement;
    expect(chip).toBeTruthy();
    expect(tooltipOf(chip)).toContain('Build dark-mode verification screenshot test');
    expect(chip.getBoundingClientRect().height).toBeGreaterThanOrEqual(28);
  });
});
