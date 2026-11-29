import { Component, computed, inject, input } from '@angular/core';
import type { MeshPath } from '@domain/browser/mesh';
import { MeshCopy } from './mesh-copy';
import type { MeshLegendEntry, MeshNodeDisplay } from './mesh-model';

const PATH_ORDER: readonly MeshPath[] = ['direct', 'turn', 'relay', 'none'];

@Component({
  selector: 'mr-mesh-legend',
  templateUrl: './mesh-legend.html',
  styleUrl: './mesh-legend.css',
})
export class MeshLegend {
  private readonly meshCopy = inject(MeshCopy);

  protected readonly t = this.meshCopy.text;

  readonly nodes = input.required<readonly MeshNodeDisplay[]>();
  readonly pathsReady = input<boolean>(false);

  protected readonly hasOthers = computed(() => this.nodes().some(n => !n.you));

  protected readonly entries = computed<readonly MeshLegendEntry[]>(() => {
    const reach = this.nodes().filter(n => !n.you && n.path);
    const t = this.t();
    return PATH_ORDER.map(path => {
      const count = reach.filter(n => n.path === path).length;
      return count > 0
        ? {
            path,
            label: this.meshCopy.format(t.pathLegend[path], { n: count }),
          }
        : null;
    }).filter((entry): entry is MeshLegendEntry => entry !== null);
  });
}
