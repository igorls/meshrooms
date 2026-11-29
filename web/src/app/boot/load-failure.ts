import { DOCUMENT } from '@angular/common';
import { Service, inject, signal } from '@angular/core';

export type LoadFailureKind = 'chunk' | 'navigation' | 'worker';

@Service()
export class LoadFailure {
  private readonly doc = inject(DOCUMENT);
  private readonly _kind = signal<LoadFailureKind | null>(null);
  private readonly _error = signal<unknown>(null);
  private readonly _count = signal(0);

  readonly kind = this._kind.asReadonly();
  readonly failed = () => this._kind() !== null;
  readonly error = this._error.asReadonly();
  readonly count = this._count.asReadonly();

  fromChunk(error: unknown): void {
    this._kind.set('chunk');
    this._error.set(error);
    this._count.update(n => n + 1);
  }

  fromNavigation(error: unknown): void {
    this._kind.set('navigation');
    this._error.set(error);
    this._count.update(n => n + 1);
  }

  fromWorker(error: unknown): void {
    this._kind.set('worker');
    this._error.set(error);
    this._count.update(n => n + 1);
  }

  reload(): void {
    this.doc.defaultView?.location.reload();
  }
}
