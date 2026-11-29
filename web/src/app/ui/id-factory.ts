import { Service } from '@angular/core';

@Service()
export class IdFactory {
  private seq = 0;

  next(prefix = 'mr'): string {
    this.seq += 1;
    return `${prefix}-${String(this.seq)}`;
  }
}
