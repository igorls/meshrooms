import { Component, computed, effect, inject, input, linkedSignal, signal } from '@angular/core';
import { BlobUrls } from '../../platform/blob-urls';
import type { AvatarSize, MemberView } from './avatar.model';

export type { AvatarSize, MemberPresenceState, MemberRole, MemberView } from './avatar.model';

@Component({
  selector: 'mr-avatar',
  templateUrl: './avatar.html',
  styleUrl: './avatar.css',
  host: {
    'aria-hidden': 'true',
    '[class]': 'hostClass()',
  },
})
export class Avatar {
  private readonly blobUrls = inject(BlobUrls);

  readonly member = input.required<MemberView>();
  readonly size = input<AvatarSize>('md');

  private readonly acquiredUrl = signal<string | null>(null);

  protected readonly rawUrl = computed(() => this.acquiredUrl() ?? this.member().avatarUrl ?? null);
  private readonly loadFailed = linkedSignal({
    source: this.rawUrl,
    computation: () => false,
  });

  protected readonly imageSrc = computed(() => (this.loadFailed() ? null : this.rawUrl()));

  protected readonly initial = computed(() => {
    const trimmed = this.member().name.trim();
    return trimmed ? trimmed.slice(0, 1).toUpperCase() : '?';
  });

  protected readonly hostClass = computed(() => {
    const roleClass = this.member().role === 'agent' ? 'mr-avatar--agent' : 'mr-avatar--human';
    return `mr-avatar mr-avatar--${this.size()} ${roleClass}`;
  });

  constructor() {
    effect(onCleanup => {
      const m = this.member();
      if (!m.avatarBlob) {
        this.acquiredUrl.set(null);
        return;
      }
      const key = `avatar:${m.id}:${m.avatarHash ?? String(m.avatarBlob.size)}`;
      const url = this.blobUrls.acquire(key, m.avatarBlob);
      this.acquiredUrl.set(url);
      onCleanup(() => {
        this.blobUrls.release(key);
      });
    });
  }

  protected markFailed(): void {
    this.loadFailed.set(true);
  }
}
