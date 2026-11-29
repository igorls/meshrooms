import { DestroyRef, Service, effect, inject, signal } from '@angular/core';
import { Visibility } from './visibility';

@Service()
export class Clock {
  private readonly visibility = inject(Visibility);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _minute = signal<number>(Date.now());
  private readonly _halfMinute = signal<number>(Date.now());
  private readonly _second = signal<number>(Date.now());

  readonly minute = this._minute.asReadonly();
  readonly halfMinute = this._halfMinute.asReadonly();

  private minuteTimer: ReturnType<typeof setTimeout> | undefined;
  private halfMinuteTimer: ReturnType<typeof setInterval> | undefined;
  private secondTimer: ReturnType<typeof setInterval> | undefined;
  private secondConsumers = 0;

  constructor() {
    effect(() => {
      const isVisible = this.visibility.visible();
      if (isVisible) {
        this.startTimers();
      } else {
        this.stopTimers();
      }
    });

    this.destroyRef.onDestroy(() => {
      this.stopTimers();
    });
  }

  /** Reads the 1-second clock signal; ticks only while visible and at least one consumer holds a second subscription. */
  second(): number {
    return this._second();
  }

  /** Acquires a 1-second tick lease; returns a release callback. */
  acquireSecond(): () => void {
    this.secondConsumers++;
    if (this.visibility.visible()) {
      this.ensureSecondTimer();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.secondConsumers = Math.max(0, this.secondConsumers - 1);
      if (this.secondConsumers === 0 && this.secondTimer !== undefined) {
        clearInterval(this.secondTimer);
        this.secondTimer = undefined;
      }
    };
  }

  private startTimers(): void {
    const now = Date.now();
    this._minute.set(now);
    this._halfMinute.set(now);
    this.scheduleNextMinute(now);

    if (this.halfMinuteTimer === undefined) {
      this.halfMinuteTimer = setInterval(() => {
        if (this.visibility.visible()) {
          this._halfMinute.set(Date.now());
        }
      }, 30_000);
    }

    if (this.secondConsumers > 0) {
      this.ensureSecondTimer();
    }
  }

  private scheduleNextMinute(now: number): void {
    if (this.minuteTimer !== undefined) {
      clearTimeout(this.minuteTimer);
    }
    const msIntoMinute = now % 60_000;
    const delay = Math.max(250, 60_000 - msIntoMinute);
    this.minuteTimer = setTimeout(() => {
      if (!this.visibility.visible()) return;
      const tick = Date.now();
      this._minute.set(tick);
      this.scheduleNextMinute(tick);
    }, delay);
  }

  private ensureSecondTimer(): void {
    if (this.secondTimer !== undefined) return;
    this._second.set(Date.now());
    this.secondTimer = setInterval(() => {
      if (this.visibility.visible() && this.secondConsumers > 0) {
        this._second.set(Date.now());
      }
    }, 1_000);
  }

  private stopTimers(): void {
    if (this.minuteTimer !== undefined) {
      clearTimeout(this.minuteTimer);
      this.minuteTimer = undefined;
    }
    if (this.halfMinuteTimer !== undefined) {
      clearInterval(this.halfMinuteTimer);
      this.halfMinuteTimer = undefined;
    }
    if (this.secondTimer !== undefined) {
      clearInterval(this.secondTimer);
      this.secondTimer = undefined;
    }
  }
}
