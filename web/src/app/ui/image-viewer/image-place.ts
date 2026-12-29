import { Directive, input } from '@angular/core';
import type { Size } from '@domain/browser/image-zoom';
import type { Flight } from './thumb-flight';

/** Moves the row of images, or one image within it, by a CSS transform. */
@Directive({
  selector: '[mrViewerShift]',
  host: { '[style.transform]': 'mrViewerShift()' },
})
export class ViewerShift {
  readonly mrViewerShift = input.required<string | null>();
}

export interface ImagePlace {
  /** The image's own pixels; null until they are known. */
  readonly size: Size | null;
  readonly scale: number;
  readonly transform: string;
  /** Out of its thumbnail or back to it. */
  readonly flight: Flight | null;
}

/** Draws an image at its own size, placed and scaled by one transform. */
@Directive({
  selector: 'img[mrViewerPlace]',
  host: {
    '[style.width.px]': 'mrViewerPlace().size?.width',
    '[style.height.px]': 'mrViewerPlace().size?.height',
    '[style.transform]': 'mrViewerPlace().transform',
    '[style.--viewer-scale]': 'mrViewerPlace().scale',
    '[style.--flight-transform]': 'mrViewerPlace().flight?.transform',
    '[style.--flight-clip]': 'mrViewerPlace().flight?.clip',
  },
})
export class ViewerPlace {
  readonly mrViewerPlace = input.required<ImagePlace>();
}
