import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AgentMark } from './agent-mark';
import { AGENT_MARKS } from './agent-marks';

@Component({
  imports: [AgentMark],
  template: `
    <svg mrAgentMark mark="codex" [size]="20" />
    <svg mrAgentMark mark="codex" />
    <svg mrAgentMark mark="bentokit" />
  `,
})
class Host {}

describe('AgentMark', () => {
  function render(): HTMLElement {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('draws the mark from its data, decorative and sized', () => {
    const [first, second, bento] = Array.from(render().querySelectorAll('svg[data-agent-mark]'));
    expect(first.getAttribute('aria-hidden')).toBe('true');
    expect(first.getAttribute('width')).toBe('20');
    expect(second.getAttribute('width')).toBe('16');
    expect(first.getAttribute('viewBox')).toBe(AGENT_MARKS.codex.viewBox);
    expect(bento.getAttribute('viewBox')).toBe(AGENT_MARKS.bentokit.viewBox);
    expect(first.querySelectorAll('path')).toHaveLength(AGENT_MARKS.codex.paths.length);
    // Nothing but the drawing: no text, scripts, links or foreign content
    expect(first.querySelectorAll(':not(defs, linearGradient, stop, path)')).toHaveLength(0);
  });

  it('gives each instance its own gradient ids, and every url(#id) resolves inside its own mark', () => {
    const host = render();
    const ids = Array.from(host.querySelectorAll('linearGradient')).map(g => g.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const svg of Array.from(host.querySelectorAll('svg[data-agent-mark]'))) {
      for (const path of Array.from(svg.querySelectorAll('path[fill^="url("]'))) {
        const id = /^url\(#(.+)\)$/.exec(path.getAttribute('fill') ?? '')?.[1] ?? '';
        expect(svg.querySelector(`linearGradient[id="${id}"]`)).toBeTruthy();
      }
    }
  });
});
