import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { InlineConfirm } from './inline-confirm';

@Component({
  imports: [InlineConfirm],
  template: `
    <button type="button" (click)="asking.set(true)">Delete</button>
    @if (asking()) {
      <mr-inline-confirm
        message="Remove this item?"
        (cancelled)="asking.set(false)"
        (confirmed)="done.set(true); asking.set(false)"
      />
    }
  `,
})
class InlineConfirmHost {
  readonly asking = signal(false);
  readonly done = signal(false);
}

describe('mr-inline-confirm', () => {
  it('focuses Cancel on open and restores focus to opener on Escape', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: ['common'],
          loader: async () => ({
            actions: { cancel: 'Cancel', confirm: 'Confirm' },
          }),
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common']);
    const fixture = TestBed.createComponent(InlineConfirmHost);
    await fixture.whenStable();

    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    trigger.focus();
    trigger.click();
    await fixture.whenStable();

    const buttons = fixture.nativeElement.querySelectorAll('mr-inline-confirm button');
    expect(document.activeElement).toBe(buttons[0]);

    const group = fixture.nativeElement.querySelector('mr-inline-confirm') as HTMLElement;
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();

    expect(fixture.componentInstance.asking()).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });
});
