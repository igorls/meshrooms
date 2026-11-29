import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { QrCode } from './qr-code';
import { QrCodeHarness } from './qr-code.harness';

@Component({
  imports: [QrCode],
  template: `
    <div class="qr-box">
      <svg mrQrCode text="https://meshrooms.example/rooms#pair=abc" label="Pairing QR code"></svg>
    </div>
  `,
})
class QrCodeHost {}

describe('svg[mrQrCode]', () => {
  it('renders rect and path in SVG namespace with non-zero bounding box', async () => {
    const fixture = TestBed.createComponent(QrCodeHost);
    const box = fixture.nativeElement.querySelector('.qr-box') as HTMLElement;
    box.style.inlineSize = '180px';
    box.style.blockSize = '180px';
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(QrCodeHarness);

    expect(await harness.getLabel()).toBe('Pairing QR code');
    expect(await harness.getViewBox()).toBe('-3 -3 35 35');

    const svg = fixture.nativeElement.querySelector('svg[mrQrCode]') as SVGSVGElement;
    expect(svg.namespaceURI).toBe('http://www.w3.org/2000/svg');

    const rect = svg.querySelector('rect');
    const path = svg.querySelector('path');
    expect(rect?.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(path?.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(path?.getAttribute('d')).toBeTruthy();

    const bbox = svg.getBBox();
    expect(bbox.width).toBeGreaterThan(0);
    expect(bbox.height).toBeGreaterThan(0);
  });
});
