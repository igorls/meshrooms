import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslation } from '@angular-translation-service/core';
import { App } from './app';

describe('App', () => {
  it('creates the root component with router outlet', async () => {
    TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: ['common'],
          loader: async () => ({}),
          detectLanguage: false,
        }),
        provideRouter([]),
      ],
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    expect(fixture.componentInstance).toBeTruthy();
    expect(fixture.nativeElement.querySelector('router-outlet')).toBeTruthy();
  });
});
