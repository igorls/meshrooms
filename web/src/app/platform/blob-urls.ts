import { DestroyRef, Service, inject } from '@angular/core';

interface UrlEntry {
  url: string;
  refs: number;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
}

const GRACE_MS = 10_000;

@Service()
export class BlobUrls {
  private readonly destroyRef = inject(DestroyRef);
  private readonly entries = new Map<string, UrlEntry>();

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.revokeAll();
    });
  }

  acquire(key: string, blob: Blob): string {
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.graceTimer !== undefined) {
        clearTimeout(existing.graceTimer);
        existing.graceTimer = undefined;
      }
      existing.refs++;
      return existing.url;
    }
    const url = URL.createObjectURL(blob);
    this.entries.set(key, { url, refs: 1, graceTimer: undefined });
    return url;
  }

  release(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0 && entry.graceTimer === undefined) {
      entry.graceTimer = setTimeout(() => {
        const current = this.entries.get(key);
        if (current && current.refs === 0) {
          URL.revokeObjectURL(current.url);
          this.entries.delete(key);
        }
      }, GRACE_MS);
    }
  }

  revokeAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.graceTimer !== undefined) {
        clearTimeout(entry.graceTimer);
      }
      URL.revokeObjectURL(entry.url);
    }
    this.entries.clear();
  }
}
