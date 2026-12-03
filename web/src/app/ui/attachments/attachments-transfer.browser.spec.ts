import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { BlobUrls } from '../../platform/blob-urls';
import { DialogService } from '../dialog/dialog';
import { Attachments } from './attachments';
import type { AttachmentView } from './attachments.model';

@Component({
  imports: [Attachments],
  template: `<div class="host-box"><mr-attachments [items]="items()" /></div>`,
})
class TestHost {
  readonly items = signal<readonly AttachmentView[]>([]);
}

describe('Attachments transfer UX & motion states', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  function setup(initial: readonly AttachmentView[], widthPx?: number) {
    TestBed.configureTestingModule({
      imports: [TestHost],
      providers: [
        { provide: BlobUrls, useValue: { acquire: () => null, release: () => {} } },
        { provide: DialogService, useValue: { open: () => {} } },
      ],
    });
    const fixture = TestBed.createComponent(TestHost);
    const hostBox = (fixture.nativeElement as HTMLElement).querySelector('.host-box') as HTMLElement;
    if (widthPx !== undefined) {
      hostBox.style.width = `${String(widthPx)}px`;
    }
    fixture.componentInstance.items.set(initial);
    fixture.detectChanges();
    return {
      fixture,
      el: fixture.nativeElement as HTMLElement,
      setItems: (next: readonly AttachmentView[]) => {
        fixture.componentInstance.items.set(next);
        fixture.detectChanges();
      },
    };
  }

  it('uses only circular ring on files, scales 4-letter badges cleanly inside ring, and drops repeated kind text', () => {
    const fetchingItem: AttachmentView = {
      ref: { id: 'f1', name: 'bundle.json', type: 'application/json', size: 2000, sha256: 's1' },
      status: 'fetching',
      displayKind: 'file',
      note: 'Receiving · 75% · 1.5 KB / 2.0 KB',
      progress: 0.75,
      receivedBytes: 1500,
      totalBytes: 2000,
      active: true,
    };

    const { el, setItems } = setup([fetchingItem]);
    const waiting = el.querySelector('.mr-attachments__file--waiting') as HTMLElement;
    expect(waiting).not.toBeNull();
    expect(waiting.classList.contains('is-fetching')).toBe(true);
    expect(waiting.classList.contains('is-determinate')).toBe(true);
    expect(waiting.getAttribute('role')).toBe('progressbar');
    expect(waiting.getAttribute('aria-valuenow')).toBe('75');
    expect(waiting.getAttribute('aria-busy')).toBe('true');
    expect(waiting.style.getPropertyValue('--progress')).toBe('0.75');
    expect(waiting.querySelector('.a-ring-fg')).not.toBeNull();
    // Single progress indicator per surface: files show circular ring only, never duplicate bottom hairline bar
    expect(waiting.querySelector('.a-track')).toBeNull();

    const tile = waiting.querySelector('.a-tile') as HTMLElement;
    const badge = waiting.querySelector('.a-kind') as HTMLElement;
    expect(badge.textContent?.trim()).toBe('JSON');
    expect(badge.getBoundingClientRect().width).toBeLessThan(tile.getBoundingClientRect().width - 6);

    setItems([
      {
        ref: fetchingItem.ref,
        status: 'ready',
        displayKind: 'file',
        url: 'blob:done',
      },
    ]);

    const ready = el.querySelector('a.mr-attachments__file.is-ready') as HTMLElement;
    expect(ready).not.toBeNull();
    expect(ready.classList.contains('is-arrived')).toBe(true);
    expect(ready.querySelector('.a-chk')).not.toBeNull();
    const metaText = ready.querySelector('.a-copy small')?.textContent?.trim() ?? '';
    expect(metaText).not.toContain('File ·');
    expect(metaText).toBe('2 KB');
  });

  it('treats unavailable as calm muted waiting (never red damaged) and renders hairline bar on fetching images', () => {
    const initial: AttachmentView[] = [
      {
        ref: { id: 'ready-mount', name: 'README', type: 'text/plain', size: 120, sha256: 's0' },
        status: 'ready',
        displayKind: 'file',
        url: 'blob:initial',
      },
      {
        ref: { id: 'ind', name: 'archive.tar.gz', type: 'application/gzip', size: 1000, sha256: 's2' },
        status: 'fetching',
        displayKind: 'file',
        note: 'Receiving…',
        progress: 0,
        active: true,
      },
      {
        ref: { id: 'off', name: 'notes.md', type: 'text/markdown', size: 500, sha256: 's3' },
        status: 'waiting',
        displayKind: 'file',
        note: 'Waiting for sender',
        active: false,
      },
      {
        ref: { id: 'evict', name: 'evicted.pdf', type: 'application/pdf', size: 500, sha256: 's3b' },
        status: 'unavailable',
        displayKind: 'file',
        note: 'Expired in browser',
      },
      {
        ref: { id: 'dmg', name: 'corrupt.pdf', type: 'application/pdf', size: 500, sha256: 's4' },
        status: 'damaged',
        displayKind: 'file',
        note: 'Damaged file',
        active: false,
      },
      {
        ref: { id: 'img-fetch', name: 'photo.png', type: 'image/png', size: 4000, sha256: 's5', width: 400, height: 300 },
        status: 'fetching',
        displayKind: 'image',
        note: 'Receiving · 50%',
        progress: 0.5,
        active: true,
      },
    ];

    const { el, setItems } = setup(initial);

    const mountedReady = el.querySelector('a.mr-attachments__file.is-ready') as HTMLElement;
    expect(mountedReady.classList.contains('is-arrived')).toBe(false);
    expect(mountedReady.querySelector('.a-kind')).toBeNull();
    expect(mountedReady.querySelector('.a-copy small')?.textContent?.trim()).toBe('120 B');

    const files = Array.from(el.querySelectorAll('.mr-attachments__file--waiting'));
    expect(files[0].classList.contains('is-indeterminate')).toBe(true);
    expect(files[0].getAttribute('role')).toBe('progressbar');
    expect(files[0].getAttribute('aria-valuenow')).toBeNull();

    expect(files[1].classList.contains('is-waiting-offline')).toBe(true);
    expect(files[1].getAttribute('role')).toBeNull();

    // Unavailable (evicted) must render calm muted look, never red damaged error state
    expect(files[2].classList.contains('is-waiting-offline')).toBe(true);
    expect(files[2].classList.contains('is-damaged')).toBe(false);

    expect(files[3].classList.contains('is-damaged')).toBe(true);

    const imgTile = el.querySelector('.mr-attachments__image--waiting.is-fetching') as HTMLElement;
    expect(imgTile).not.toBeNull();
    expect(imgTile.getAttribute('role')).toBe('progressbar');
    expect(imgTile.getAttribute('aria-valuenow')).toBe('50');
    expect(imgTile.querySelector('.a-shim')).not.toBeNull();
    expect(imgTile.querySelector('.a-track')).not.toBeNull();

    setItems([
      initial[0],
      {
        ref: initial[5].ref,
        status: 'ready',
        displayKind: 'image',
        url: 'blob:img-ready',
      },
    ]);

    const readyImg = el.querySelector('button.mr-attachments__image.is-zoom') as HTMLElement;
    expect(readyImg).not.toBeNull();
    expect(readyImg.classList.contains('is-arrived')).toBe(true);
  });

  it('fills multi-image 3-tile gallery grid columns cleanly on a 390px phone viewport without overflow', () => {
    const gallery: AttachmentView[] = [
      {
        ref: { id: 'g1', name: 'wide.png', type: 'image/png', size: 1200, sha256: 'g1', width: 1600, height: 900 },
        status: 'fetching',
        displayKind: 'image',
        note: 'Receiving · 40%',
        progress: 0.4,
        active: true,
      },
      {
        ref: { id: 'g2', name: 'tall-screenshot.png', type: 'image/png', size: 1200, sha256: 'g2', width: 400, height: 1200 },
        status: 'waiting',
        displayKind: 'image',
        note: 'Waiting for sender',
        active: false,
      },
      {
        ref: { id: 'g3', name: 'square.png', type: 'image/png', size: 1200, sha256: 'g3', width: 500, height: 500 },
        status: 'on-demand',
        displayKind: 'image',
        note: '1.2 KB',
      },
    ];

    const { el } = setup(gallery, 390);
    const grid = el.querySelector('.a-grid.a-grid--3') as HTMLElement;
    expect(grid).not.toBeNull();
    expect(grid.scrollWidth).toBeLessThanOrEqual(390);

    const tiles = Array.from(grid.querySelectorAll('.mr-attachments__image')) as HTMLElement[];
    expect(tiles).toHaveLength(3);
    const gridRect = grid.getBoundingClientRect();
    const firstRect = tiles[0].getBoundingClientRect();
    expect(firstRect.width).toBeGreaterThanOrEqual(gridRect.width - 2);
    expect(firstRect.width).toBeLessThanOrEqual(390);
    // Second pending tile fills its 2-column track rather than collapsing narrow
    expect(tiles[1].getBoundingClientRect().width).toBeGreaterThanOrEqual(170);
  });
});
