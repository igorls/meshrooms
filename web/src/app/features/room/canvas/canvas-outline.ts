import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { CanvasCardRef, CanvasObject } from '../../../data-plane/canvas-contract';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { Select } from '../../../ui/select/select';
import type { SelectOption } from '../../../ui/select/select.model';
import { CanvasStore } from './canvas-store';

function safeStr(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

export interface OutlineNode {
  readonly id: string;
  readonly object: CanvasObject;
  readonly level: number;
  readonly posInSet: number;
  readonly setSize: number;
  readonly label: string;
  readonly kindLabel: string;
}

@Component({
  selector: 'mr-canvas-outline',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Icon, Select],
  templateUrl: './canvas-outline.html',
  styleUrl: './canvas-outline.css',
})
export class CanvasOutline {
  private readonly copy = inject(Copy);
  private readonly injector = inject(Injector);
  protected readonly store = inject(CanvasStore);
  protected readonly t = this.copy.select('canvas');

  readonly goToObject = output<string>();
  readonly editObject = output<string>();
  readonly openCardRef = output<CanvasCardRef>();

  private readonly treeEl = viewChild<ElementRef<HTMLElement>>('treeEl');
  private readonly emptyEl = viewChild<ElementRef<HTMLElement>>('emptyEl');
  private readonly connectBarEl = viewChild<ElementRef<HTMLElement>>('connectBarEl');

  protected readonly activeId = signal<string | null>(null);
  protected readonly connectingFromId = signal<string | null>(null);
  protected readonly connectTargetId = signal<string | null>(null);

  protected readonly nodes = computed<readonly OutlineNode[]>(() => {
    const all = this.store.objects();
    const cards = this.store.resolvedCards();
    const byId = new Map(all.map(o => [o.id, o]));
    const kinds = this.t().outline.kinds;

    const labelFor = (obj: CanvasObject): string => {
      if (obj.kind === 'frame') return safeStr(obj.title) || safeStr(obj.text) || this.t().renderer.defaultFrameTitle;
      if (obj.kind === 'card' && obj.ref) {
        const res = cards.get(`${obj.ref.kind}:${obj.ref.id}`);
        if (!res || res.availability === 'not-held') return this.t().renderer.cardNotHeld;
        if (res.availability === 'deleted') return this.t().renderer.cardDeleted;
        return safeStr(res.title) || this.t().renderer.cardNotHeld;
      }
      if (obj.kind === 'connector') {
        const endpointLabel = (endpointId: string | undefined): string => {
          if (!endpointId) return '';
          const ep = byId.get(endpointId);
          if (!ep) return endpointId;
          // Never recurse into connector endpoints (guards self-referencing and cyclic connectors, R2-S8).
          if (ep.kind === 'connector') return kinds.connector;
          return labelFor(ep);
        };
        return this.copy.format(this.t().outline.connectorItem, {
          from: endpointLabel(obj.fromId),
          to: endpointLabel(obj.toId),
        });
      }
      return safeStr(obj.text).trim().slice(0, 80) || kinds[obj.kind];
    };

    const readingOrder = (a: CanvasObject, b: CanvasObject): number =>
      Math.abs(a.y - b.y) > 20 ? a.y - b.y : a.x - b.x;

    const frames = all.filter(o => o.kind === 'frame').sort(readingOrder);
    const connectors = all.filter(o => o.kind === 'connector');
    const items = all.filter(o => o.kind !== 'frame' && o.kind !== 'connector').sort(readingOrder);

    const childrenByFrame = new Map<string, CanvasObject[]>();
    const topLevelItems: CanvasObject[] = [];

    for (const item of items) {
      const cx = item.x + item.w / 2;
      const cy = item.y + item.h / 2;
      const hostFrame = frames.find(
        f => cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h
      );
      if (hostFrame) {
        const list = childrenByFrame.get(hostFrame.id) ?? [];
        list.push(item);
        childrenByFrame.set(hostFrame.id, list);
      } else {
        topLevelItems.push(item);
      }
    }

    const topCount = frames.length + topLevelItems.length + connectors.length;
    const out: OutlineNode[] = [];
    let topIdx = 0;

    for (const frame of frames) {
      topIdx++;
      out.push({
        id: frame.id,
        object: frame,
        level: 1,
        posInSet: topIdx,
        setSize: topCount,
        label: labelFor(frame),
        kindLabel: kinds.frame,
      });
      const kids = childrenByFrame.get(frame.id) ?? [];
      for (let i = 0; i < kids.length; i++) {
        const kid = kids[i];
        out.push({
          id: kid.id,
          object: kid,
          level: 2,
          posInSet: i + 1,
          setSize: kids.length,
          label: labelFor(kid),
          kindLabel: kinds[kid.kind],
        });
      }
    }

    for (const item of topLevelItems) {
      topIdx++;
      out.push({
        id: item.id,
        object: item,
        level: 1,
        posInSet: topIdx,
        setSize: topCount,
        label: labelFor(item),
        kindLabel: kinds[item.kind],
      });
    }

    for (const con of connectors) {
      topIdx++;
      out.push({
        id: con.id,
        object: con,
        level: 1,
        posInSet: topIdx,
        setSize: topCount,
        label: labelFor(con),
        kindLabel: kinds.connector,
      });
    }

    return out;
  });

  protected readonly resolvedActiveId = computed(() => {
    const list = this.nodes();
    if (list.length === 0) return null;
    const cur = this.activeId();
    if (cur && list.some(n => n.id === cur)) return cur;
    const [firstSelected] = this.store.selectedIds();
    if (firstSelected && list.some(n => n.id === firstSelected)) return firstSelected;
    return list[0]?.id ?? null;
  });

  protected readonly activeDomId = computed(() => {
    const id = this.resolvedActiveId();
    return id ? `mr-outline-item-${id}` : null;
  });

  protected readonly connectTargetOptions = computed<readonly SelectOption[]>(() => {
    const fromId = this.connectingFromId();
    if (!fromId) return [];
    return this.nodes()
      .filter(n => n.id !== fromId && n.object.kind !== 'connector')
      .map(n => ({ value: n.id, label: `${n.kindLabel}: ${n.label}` }));
  });

  protected readonly moveBanner = computed(() => {
    const off = this.store.moveOffset();
    return this.copy.format(this.t().outline.moveModeActive, { dx: off.dx, dy: off.dy });
  });

  protected onTreeKeydown(event: KeyboardEvent): void {
    const list = this.nodes();
    if (list.length === 0) return;

    // While Move mode is active, Arrow keys, Enter and Escape work regardless of which descendant inside the tree has focus (R2-S5).
    if (this.store.moveMode()) {
      const step = event.shiftKey ? 64 : 16;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        this.store.nudgeMoveMode(-step, 0);
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        this.store.nudgeMoveMode(step, 0);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        this.store.nudgeMoveMode(0, -step);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        this.store.nudgeMoveMode(0, step);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        void this.store.commitMoveMode();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.store.cancelMoveMode();
        return;
      }
    }

    // Only handle tree navigation/shortcuts when focus is on the tree host itself, never on row action buttons (S5).
    if (event.target !== event.currentTarget) return;

    const curId = this.resolvedActiveId();
    const curIndex = Math.max(0, list.findIndex(n => n.id === curId));

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.activateNode(list[Math.min(list.length - 1, curIndex + 1)].id, event.shiftKey);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.activateNode(list[Math.max(0, curIndex - 1)].id, event.shiftKey);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      this.activateNode(list[0].id, false);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      this.activateNode(list[list.length - 1].id, false);
      return;
    }
    if (event.key === ' ') {
      event.preventDefault();
      if (curId) this.store.toggleSelection(curId);
      return;
    }
    if (event.key === 'Enter' && curId) {
      event.preventDefault();
      const node = list[curIndex];
      if (node.object.ref) {
        this.openCardRef.emit(node.object.ref);
      } else {
        this.editObject.emit(curId);
      }
      return;
    }
    if ((event.key === 'g' || event.key === 'G') && curId) {
      event.preventDefault();
      this.goToObject.emit(curId);
      return;
    }
    if ((event.key === 'c' || event.key === 'C') && curId) {
      const node = list[curIndex];
      if (node.object.kind !== 'connector' && !node.object.locked) {
        event.preventDefault();
        this.openConnectFor(curId);
      }
      return;
    }
    if ((event.key === 'm' || event.key === 'M') && curId) {
      event.preventDefault();
      this.startMoveFor(curId);
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && curId) {
      event.preventDefault();
      this.deleteNode(curId);
    }
  }

  protected activateNode(id: string, extend: boolean): void {
    this.activeId.set(id);
    if (extend) {
      const next = new Set(this.store.selectedIds());
      next.add(id);
      this.store.setSelection([...next]);
    } else {
      this.store.selectOnly(id);
    }
  }

  protected startMoveFor(id: string): void {
    this.activeId.set(id);
    this.store.selectOnly(id);
    this.store.startMoveMode();
    this.treeEl()?.nativeElement.focus({ preventScroll: true });
  }

  protected openConnectFor(id: string): void {
    this.connectingFromId.set(id);
    const first = this.nodes().find(n => n.id !== id && n.object.kind !== 'connector');
    this.connectTargetId.set(first?.id ?? null);
    afterNextRender(() => {
      const bar = this.connectBarEl()?.nativeElement;
      if (!bar) return;
      const focusable = bar.querySelector<HTMLElement>('button, [tabindex="0"], input, select');
      (focusable ?? bar).focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  protected async confirmConnect(): Promise<void> {
    const fromId = this.connectingFromId();
    const toId = this.connectTargetId();
    if (!fromId || !toId) return;
    await this.store.addConnector(fromId, toId);
    this.connectingFromId.set(null);
    this.connectTargetId.set(null);
    this.treeEl()?.nativeElement.focus({ preventScroll: true });
  }

  protected cancelConnect(): void {
    this.connectingFromId.set(null);
    this.connectTargetId.set(null);
    this.treeEl()?.nativeElement.focus({ preventScroll: true });
  }

  protected deleteNode(id: string): void {
    const list = this.nodes();
    const idx = list.findIndex(n => n.id === id);
    const nextNode = idx >= 0 && idx + 1 < list.length ? list[idx + 1] : idx > 0 ? list[idx - 1] : undefined;
    const fallback = nextNode?.id ?? null;
    this.activeId.set(fallback);
    void this.store.deleteObject(id).then(() => {
      afterNextRender(() => {
        if (fallback) {
          this.treeEl()?.nativeElement.focus({ preventScroll: true });
        } else {
          this.emptyEl()?.nativeElement.focus({ preventScroll: true });
        }
      }, { injector: this.injector });
    });
  }
}
