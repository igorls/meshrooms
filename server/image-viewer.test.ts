import { expect, test } from 'bun:test';
import { imageViews } from '../src/browser/attachments-view';

const desktop = { width: 1400, height: 800 }, phone = { width: 358, height: 700 };

test('a long page or log opens whole too, and a click takes it to the viewer width to be read', () => {
  expect(imageViews({ width: 780, height: 11004 }, desktop)).toEqual({ start: 'fit', other: 'width' });
  expect(imageViews({ width: 780, height: 11004 }, phone)).toEqual({ start: 'fit', other: 'width' });
  expect(imageViews({ width: 1080, height: 2400 }, desktop)).toEqual({ start: 'fit', other: 'width' });
});

test('ordinary images still open whole, with actual size one click away when they were scaled down', () => {
  expect(imageViews({ width: 1440, height: 900 }, desktop)).toEqual({ start: 'fit', other: 'actual' });
  expect(imageViews({ width: 1080, height: 2400 }, phone)).toEqual({ start: 'fit', other: 'actual' });
  expect(imageViews({ width: 4000, height: 300 }, desktop)).toEqual({ start: 'fit', other: 'actual' });
  expect(imageViews({ width: 16, height: 16 }, phone)).toEqual({ start: 'fit' });
  // Nothing to switch to when the image already shows at its own size.
  expect(imageViews({ width: 600, height: 400 }, desktop)).toEqual({ start: 'fit' });
});
