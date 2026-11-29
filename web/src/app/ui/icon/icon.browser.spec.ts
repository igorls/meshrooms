import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Icon } from './icon';

@Component({
  imports: [Icon],
  template: `<svg mrIcon name="check" [size]="20"></svg>`,
})
class IconHost {}

describe('svg[mrIcon] (M0a SVG namespace spike)', () => {
  it('creates child path elements in the SVG namespace with non-zero bounding box', async () => {
    const fixture = TestBed.createComponent(IconHost);
    await fixture.whenStable();

    const svg = fixture.nativeElement.querySelector('svg') as SVGSVGElement;
    expect(svg).toBeTruthy();
    expect(svg.namespaceURI).toBe('http://www.w3.org/2000/svg');

    const paths = Array.from(svg.querySelectorAll('path'));
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) {
      expect(p.namespaceURI).toBe('http://www.w3.org/2000/svg');
    }

    const bbox = svg.getBBox();
    expect(bbox.width).toBeGreaterThan(0);
    expect(bbox.height).toBeGreaterThan(0);
  });
});
