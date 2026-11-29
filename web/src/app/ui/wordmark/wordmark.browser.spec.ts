import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { Wordmark } from './wordmark';
import { WordmarkHarness } from './wordmark.harness';

@Component({
  imports: [Wordmark],
  template: `
    <mr-wordmark />
    <mr-wordmark [compact]="true" />
  `,
})
class WordmarkHost {}

describe('mr-wordmark', () => {
  it('renders chromatic mushroom SVG with unique mask ids per instance', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: ['common'],
          loader: async () => ({ appName: 'Meshrooms' }),
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common']);

    const fixture = TestBed.createComponent(WordmarkHost);
    await fixture.whenStable();

    const loader = TestbedHarnessEnvironment.loader(fixture);
    const harnesses = await loader.getAllHarnesses(WordmarkHarness);
    expect(harnesses.length).toBe(2);
    expect(await harnesses[0].isCompact()).toBe(false);
    expect(await harnesses[1].isCompact()).toBe(true);
    expect(await harnesses[0].getText()).toBe('Meshrooms');

    const svgs = Array.from(fixture.nativeElement.querySelectorAll('svg')) as SVGSVGElement[];
    expect(svgs.length).toBe(2);
    for (const svg of svgs) {
      expect(svg.namespaceURI).toBe('http://www.w3.org/2000/svg');
      const bbox = svg.getBBox();
      expect(bbox.width).toBeGreaterThan(0);
      expect(bbox.height).toBeGreaterThan(0);
    }

    const maskIds1 = Array.from(svgs[0].querySelectorAll('mask')).map(m => m.id);
    const maskIds2 = Array.from(svgs[1].querySelectorAll('mask')).map(m => m.id);
    expect(maskIds1.length).toBe(4);
    expect(maskIds2.length).toBe(4);
    expect(new Set([...maskIds1, ...maskIds2]).size).toBe(8);
  });
});
