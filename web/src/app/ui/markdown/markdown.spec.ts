import { Component, signal, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { parseMarkdown, type Block } from '@domain/markdown';
import type { Participant } from '@domain/room';
import { Markdown, type MarkdownTaskRef } from './markdown';

const TASK_ID = '11111111-2222-4333-8444-555555555555';

@Component({
  imports: [Markdown],
  template: `
    <div
      #md
      mrMarkdown
      [blocks]="blocks()"
      [participants]="participants()"
      [viewerId]="viewerId()"
      [tasks]="tasks()"
    ></div>
  `,
})
class MarkdownTestHost {
  readonly md = viewChild.required<Markdown>('md');
  readonly blocks = signal<readonly Block[]>([]);
  readonly participants = signal<readonly Pick<Participant, 'id' | 'name' | 'role'>[]>([
    { id: 'u1', name: 'Ada', role: 'human' },
  ]);
  readonly viewerId = signal<string | undefined>('u1');
  readonly tasks = signal<readonly MarkdownTaskRef[]>([]);
}

describe('Markdown signal isolation and task context sharing', () => {
  it('does not recompute renderedBlocks when tasks or participants change on plain messages', async () => {
    const fixture = TestBed.createComponent(MarkdownTestHost);
    fixture.componentInstance.blocks.set(parseMarkdown('Plain message with no refs or mentions'));
    await fixture.whenStable();

    const md = fixture.componentInstance.md() as unknown as {
      renderedBlocks: () => readonly unknown[];
    };
    const initial = md.renderedBlocks();

    fixture.componentInstance.tasks.set([
      { id: TASK_ID, title: 'Ship perf fix', status: 'doing' },
    ]);
    fixture.componentInstance.participants.set([
      { id: 'u1', name: 'Ada', role: 'human' },
      { id: 'u2', name: 'Bob', role: 'human' },
    ]);
    await fixture.whenStable();

    expect(md.renderedBlocks()).toBe(initial);
  });

  it('recomputes and resolves task references when blocks contain task: prefix', async () => {
    const fixture = TestBed.createComponent(MarkdownTestHost);
    fixture.componentInstance.blocks.set(parseMarkdown(`See task:${TASK_ID.slice(0, 8)} for details`));
    fixture.componentInstance.tasks.set([
      { id: TASK_ID, title: 'Ship perf fix', status: 'todo' },
    ]);
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    expect(hostEl.querySelector('.md-task-ref')?.textContent).toContain('Ship perf fix');

    fixture.componentInstance.tasks.set([
      { id: TASK_ID, title: 'Ship perf fix v2', status: 'done' },
    ]);
    await fixture.whenStable();

    expect(hostEl.querySelector('.md-task-ref')?.textContent).toContain('Ship perf fix v2');
  });

  it('recomputes mentions when participants change on messages containing @', async () => {
    const fixture = TestBed.createComponent(MarkdownTestHost);
    fixture.componentInstance.blocks.set(parseMarkdown('Ping @Bob about the build'));
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    expect(hostEl.querySelector('.mention')).toBeNull();

    fixture.componentInstance.participants.set([
      { id: 'u1', name: 'Ada', role: 'human' },
      { id: 'u2', name: 'Bob', role: 'human' },
    ]);
    await fixture.whenStable();

    expect(hostEl.querySelector('.mention')?.textContent).toBe('@Bob');
  });
});
