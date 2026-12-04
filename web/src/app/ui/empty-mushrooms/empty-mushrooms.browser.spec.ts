import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { EmptyMushrooms } from './empty-mushrooms';

@Component({
  imports: [EmptyMushrooms],
  template: `
    <mr-empty-mushrooms />
    <mr-empty-mushrooms />
  `,
})
class EmptyMushroomsHost {}

describe('mr-empty-mushrooms', () => {
  it('draws four dashed outlines, hidden from assistive tech, with unique mask ids per instance', async () => {
    const fixture = TestBed.createComponent(EmptyMushroomsHost);
    await fixture.whenStable();

    const hosts = Array.from(fixture.nativeElement.querySelectorAll('mr-empty-mushrooms')) as HTMLElement[];
    expect(hosts.length).toBe(2);
    for (const host of hosts) {
      expect(host.getAttribute('aria-hidden')).toBe('true');
      const svg = host.querySelector('svg') as SVGSVGElement;
      const bbox = svg.getBBox();
      expect(bbox.width).toBeGreaterThan(0);
      expect(bbox.height).toBeGreaterThan(0);

      const lines = Array.from(svg.querySelectorAll('.mr-empty-mushrooms__line'));
      expect(lines.length).toBe(4);
      expect(getComputedStyle(lines[0]).strokeDasharray).not.toBe('none');
    }

    const maskIds = hosts.flatMap(h => Array.from(h.querySelectorAll('mask')).map(m => m.id));
    expect(maskIds.length).toBe(6);
    expect(new Set(maskIds).size).toBe(6);
  });
});
