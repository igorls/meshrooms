import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  Directive,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type { MeshLayout } from '@domain/browser/mesh';
import { Visibility } from '../../../platform/visibility';
import { MeshCopy } from './mesh-copy';
import {
  MESH_HEIGHT,
  MESH_WIDTH,
  buildCurvePath,
  type MeshLineView,
  type MeshNodeDisplay,
  type MeshViewMode,
} from './mesh-model';
import { MeshNodeButton } from './mesh-node';

@Directive({
  selector: 'path[mrMeshOperates]',
  host: {
    '[style.--line-delay]': 'delayCss()',
  },
})
export class MeshOperatesPath {
  readonly delayMs = input.required<number>();
  protected readonly delayCss = computed(() => `${String(this.delayMs())}ms`);
}

@Component({
  selector: 'mr-mesh-stage',
  imports: [MeshNodeButton, MeshOperatesPath],
  templateUrl: './mesh-stage.html',
  styleUrl: './mesh-stage.css',
})
export class MeshStage {
  private readonly doc = inject(DOCUMENT);
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly meshCopy = inject(MeshCopy);
  protected readonly visibility = inject(Visibility);

  protected readonly t = this.meshCopy.text;

  readonly nodes = input.required<readonly MeshNodeDisplay[]>();
  readonly layout = input.required<MeshLayout>();
  readonly mode = input.required<MeshViewMode>();
  readonly selectedId = input<string | undefined>(undefined);

  readonly pick = output<string>();
  readonly stageWidth = output<number>();

  protected readonly hoverId = signal<string | undefined>(undefined);
  protected readonly viewBox = `0 0 ${String(MESH_WIDTH)} ${String(MESH_HEIGHT)}`;

  protected readonly litId = computed(() => {
    const hover = this.hoverId();
    const list = this.nodes();
    if (hover && list.some(n => n.id === hover)) return hover;
    const sel = this.selectedId();
    return sel && list.some(n => n.id === sel) ? sel : undefined;
  });

  protected readonly peopleCount = computed(
    () => this.nodes().filter(n => n.role === 'human').length
  );

  protected readonly lines = computed<readonly MeshLineView[]>(() => {
    const mode = this.mode();
    const layout = this.layout();
    const nodes = this.nodes();
    const lit = this.litId();
    const you = nodes.find(n => n.you);
    const touches = (from: string, to: string) => !!lit && (from === lit || to === lit);
    const result: MeshLineView[] = [];

    if (mode === 'links') {
      if (!you) return result;
      const fromPt = layout.points.get(you.id);
      if (!fromPt) return result;
      for (const n of nodes) {
        if (n.you || !n.path || n.path === 'none') continue;
        const toPt = layout.points.get(n.id);
        if (!toPt) continue;
        result.push({
          key: `p-${n.id}`,
          d: buildCurvePath(fromPt, toPt),
          kind: 'path',
          path: n.path,
          lit: touches(you.id, n.id),
          delayMs: 0,
        });
      }
      return result;
    }

    const livePairs = nodes.flatMap(n =>
      n.answering
        .filter(target => layout.points.has(target))
        .map(target => ({ from: n.id, to: target }))
    );

    for (const { from, to } of layout.shares) {
      const a = layout.points.get(from);
      const b = layout.points.get(to);
      if (!a || !b) continue;
      result.push({
        key: `s-${from}-${to}`,
        d: buildCurvePath(a, b),
        kind: 'share',
        lit: touches(from, to),
        delayMs: 0,
      });
    }

    let opIdx = 0;
    for (const { from, to } of layout.operates) {
      if (livePairs.some(l => l.from === to && l.to === from)) continue;
      const a = layout.points.get(from);
      const b = layout.points.get(to);
      if (!a || !b) continue;
      result.push({
        key: `o-${to}`,
        d: buildCurvePath(a, b),
        kind: 'operates',
        lit: touches(from, to),
        delayMs: 150 + opIdx * 40,
      });
      opIdx++;
    }

    for (const { from, to } of livePairs) {
      const a = layout.points.get(from);
      const b = layout.points.get(to);
      if (!a || !b) continue;
      result.push({
        key: `l-${from}-${to}`,
        d: buildCurvePath(a, b),
        kind: 'live',
        lit: touches(from, to),
        delayMs: 0,
      });
    }

    return result;
  });

  private readonly livePairs = computed(() => {
    const layout = this.layout();
    return this.nodes().flatMap(n =>
      n.answering
        .filter(target => layout.points.has(target))
        .map(target => ({ from: n.id, to: target }))
    );
  });

  constructor() {
    afterNextRender(() => {
      const el = this.hostEl.nativeElement;
      const firstNode = el.querySelector<HTMLElement>('button[mrMeshNode]');
      firstNode?.focus({ preventScroll: true });

      const win = this.doc.defaultView as (Window & { ResizeObserver?: typeof ResizeObserver }) | null;
      if (!win?.ResizeObserver) return;
      const ro = new win.ResizeObserver(entries => {
        const entry = entries.at(0);
        if (!entry) return;
        this.stageWidth.emit(entry.contentRect.width);
      });
      ro.observe(el);
      this.destroyRef.onDestroy(() => {
        ro.disconnect();
      });
    });
  }

  protected isDimmed(node: MeshNodeDisplay): boolean {
    const lit = this.litId();
    if (!lit) return false;
    if (lit === node.id) return false;

    const nodes = this.nodes();
    const byId = new Map(nodes.map(n => [n.id, n]));
    const mode = this.mode();
    const you = nodes.find(n => n.you);

    if (mode === 'links') {
      const reachable = !!node.path && node.path !== 'none';
      return !(reachable && (!!node.you || lit === you?.id));
    }

    const layout = this.layout();
    const touches = (from: string, to: string) => from === lit || to === lit;
    const connectedByOp = layout.operates.some(
      o => touches(o.from, o.to) && (o.from === node.id || o.to === node.id)
    );
    const connectedByLive = this.livePairs().some(
      l => touches(l.from, l.to) && (l.from === node.id || l.to === node.id)
    );
    const bothHumans = node.role === 'human' && byId.get(lit)?.role === 'human';
    return !(connectedByOp || connectedByLive || bothHumans);
  }

  protected onHoverChange(id: string, hovering: boolean): void {
    if (hovering) {
      this.hoverId.set(id);
    } else if (this.hoverId() === id) {
      this.hoverId.set(undefined);
    }
  }
}
