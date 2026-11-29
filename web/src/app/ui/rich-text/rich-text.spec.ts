import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { RichSlot } from './rich-slot';
import { RichText } from './rich-text';
import { RichTextHarness } from './rich-text.harness';

@Component({
  imports: [RichText, RichSlot],
  template: `
    <span mrRichText [text]="text()">
      <ng-template mrRichSlot="action">
        <a href="/details">Room details</a>
      </ng-template>
    </span>
  `,
})
class RichTextHost {
  readonly text = signal(
    'Press <kbd>Ctrl+F</kbd>, run <code>npm test</code>, <b>bold</b>, <em>em</em>, <slot-action/> or <script>alert(1)</script>'
  );
}

describe('span[mrRichText]', () => {
  it('renders safe inline tags and named slots while treating unknown tags as literal text', async () => {
    const fixture = TestBed.createComponent(RichTextHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(RichTextHarness);

    const host = fixture.nativeElement.querySelector('span[mrRichText]') as HTMLElement;
    expect(host.querySelector('kbd')?.textContent).toBe('Ctrl+F');
    expect(host.querySelector('code')?.textContent).toBe('npm test');
    expect(host.querySelector('b')?.textContent).toBe('bold');
    expect(host.querySelector('em')?.textContent).toBe('em');
    expect(host.querySelector('a')?.textContent).toBe('Room details');
    expect(host.querySelector('script')).toBeNull();
    expect(await harness.getText()).toContain('<script>alert(1)</script>');
  });
});
