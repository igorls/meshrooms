import { Directive, input } from '@angular/core';

/** A link on the home map: how far it reaches from the hub, which way it points, and its turn in the entrance. */
@Directive({
  selector: 'span[mrMeshLink]',
  host: {
    '[style.--len.px]': 'reach()',
    '[style.--i]': 'order()',
    '[style.rotate.deg]': 'angle()',
  },
})
export class MeshLink {
  readonly reach = input.required<number>();
  readonly angle = input.required<number>();
  readonly order = input<number>(0);
}

/** A seat on the home map: where its centre sits, and its turn in the entrance. */
@Directive({
  selector: '[mrMeshSeat]',
  host: {
    '[style.--x.px]': 'x()',
    '[style.--y.px]': 'y()',
    '[style.--i]': 'order()',
  },
})
export class MeshSeat {
  readonly x = input.required<number>();
  readonly y = input.required<number>();
  readonly order = input<number>(0);
}
