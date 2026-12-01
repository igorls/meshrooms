import { Component, computed, effect, inject, input, linkedSignal, signal } from '@angular/core';
import { BlobUrls } from '../../platform/blob-urls';
import type { AvatarSize, MemberView } from './avatar.model';

export type { AvatarSize, MemberPresenceState, MemberRole, MemberView } from './avatar.model';

/**
 * An agent's monogram: the initials of its first two words ("Build Helper" → "BH"), or the first two letters of a
 * one-word name ("Nova" → "No"). Rooms often hold several agents named after the same model, and one letter could not
 * tell them apart.
 */
export function avatarMonogram(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = words.at(0) ?? '';
  const second = words.at(1) ?? '';
  if (!first) return '?';
  if (second) return `${first.charAt(0)}${second.charAt(0)}`.toUpperCase();
  return `${first.charAt(0).toUpperCase()}${first.charAt(1).toLowerCase()}`;
}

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

  /** One letter for a person; a two-letter monogram for an agent (avatarMonogram), so agents that share an initial differ. */
  protected readonly initial = computed(() => {
    const m = this.member();
    return m.role === 'agent' ? avatarMonogram(m.name) : m.name.trim().slice(0, 1).toUpperCase() || '?';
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
