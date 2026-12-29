import { expect, test } from 'bun:test';
import { MAX_ZOOM, closeUpScale, fitScale, keepInside, nextStop, wheelFactor, zoomAt } from '../src/browser/image-zoom';

const desktop = { width: 1400, height: 800 }, phone = { width: 358, height: 700 };

test('every image opens whole, and a small one keeps its own size', () => {
  expect(fitScale({ width: 2800, height: 800 }, desktop)).toBe(0.5);
  expect(fitScale({ width: 780, height: 11004 }, desktop)).toBeCloseTo(800 / 11004);
  expect(fitScale({ width: 16, height: 16 }, phone)).toBe(1);
});

test('a click takes a long page or log to the width of the screen to be read', () => {
  expect(closeUpScale({ width: 780, height: 11004 }, desktop)).toBe(1);
  expect(closeUpScale({ width: 780, height: 11004 }, phone)).toBeCloseTo(358 / 780);
  expect(closeUpScale({ width: 1080, height: 2400 }, desktop)).toBe(1);
});

test('a click takes other images to their own pixels, or to twice them when they already show near that size', () => {
  expect(closeUpScale({ width: 2400, height: 1600 }, desktop)).toBe(1);
  expect(closeUpScale({ width: 1080, height: 2400 }, phone)).toBe(1);
  expect(closeUpScale({ width: 4000, height: 300 }, desktop)).toBe(1);
  expect(closeUpScale({ width: 1440, height: 900 }, desktop)).toBe(2);
  expect(closeUpScale({ width: 600, height: 400 }, desktop)).toBe(2);
});

test('zooming keeps what is under the pointer where it is', () => {
  const image = { width: 4000, height: 3000 }, from = { scale: 0.25, x: 0, y: 0 }, point = { x: 120, y: -80 };
  const to = zoomAt(from, 1, point, image, desktop);
  // The same spot of the picture, before and after.
  expect((point.x - to.x) / to.scale).toBeCloseTo((point.x - from.x) / from.scale);
  expect((point.y - to.y) / to.scale).toBeCloseTo((point.y - from.y) / from.scale);
});

test('zoom stays between the whole image and four times its pixels', () => {
  const image = { width: 2800, height: 1600 }, whole = { scale: 0.5, x: 0, y: 0 };
  expect(zoomAt(whole, 0.01, { x: 300, y: 10 }, image, desktop)).toEqual(whole);
  expect(zoomAt(whole, 99, { x: 0, y: 0 }, image, desktop).scale).toBe(MAX_ZOOM);
});

test('an image cannot be dragged past its edges, and does not move along a side that fits', () => {
  const image = { width: 2800, height: 700 };
  expect(keepInside({ scale: 1, x: 5000, y: 90 }, image, desktop)).toEqual({ scale: 1, x: 700, y: 0 });
  expect(keepInside({ scale: 1, x: -5000, y: 0 }, image, desktop)).toEqual({ scale: 1, x: -700, y: 0 });
});

test('the zoom buttons walk through round sizes and end at the whole image', () => {
  const up: number[] = [], down: number[] = [];
  for (let s = 0.33; s < MAX_ZOOM; ) up.push((s = nextStop(s, 1, 0.33)));
  for (let s = MAX_ZOOM; s > 0.33; ) down.push((s = nextStop(s, -1, 0.33)));
  expect(up).toEqual([0.5, 0.75, 1, 1.5, 2, 3, 4]);
  expect(down).toEqual([3, 2, 1.5, 1, 0.75, 0.5, 0.33]);
  expect(nextStop(MAX_ZOOM, 1, 0.33)).toBe(MAX_ZOOM);
});

test('a mouse wheel notch zooms no more than a firm pinch step', () => {
  expect(wheelFactor(100)).toBe(wheelFactor(24));
  expect(wheelFactor(-3)).toBeGreaterThan(1);
  expect(wheelFactor(3) * wheelFactor(-3)).toBeCloseTo(1);
});
