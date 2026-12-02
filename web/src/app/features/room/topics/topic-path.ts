import { formatTopicDisplay, parseTopicTag } from '@domain/browser/work-topics';

/** A topic's levels, shallowest first: `room-ui/product` → `['room-ui', 'product']`. */
export function topicSegments(path: string): readonly string[] {
  return parseTopicTag(path)?.segments ?? [path];
}

/** How a topic reads in a sentence or a label: `#room-ui › product`. */
export function topicLabel(path: string): string {
  return formatTopicDisplay(path);
}

/** True when `path` is `ancestor` itself or sits somewhere inside it. */
export function topicWithin(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}
