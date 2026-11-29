import { Component, computed, inject, input, output } from '@angular/core';
import { formatBytes } from '@domain/browser/attachments-view';
import { Copy } from '../../platform/i18n/copy';
import { Button } from '../button/button';
import { Icon } from '../icon/icon';
import type { PendingFileView } from './pending-files.model';

interface RenderedPendingFile {
  readonly item: PendingFileView;
  readonly statusText: string;
  readonly removeAriaLabel: string;
}

@Component({
  selector: 'ul[mrPendingFiles]',
  imports: [Button, Icon],
  templateUrl: './pending-files.html',
  styleUrl: './pending-files.css',
  host: {
    class: 'mr-pending-files',
    '[attr.aria-label]': 'listLabel()',
    '[hidden]': 'files().length === 0',
  },
})
export class PendingFiles {
  private readonly copy = inject(Copy);
  protected readonly common = this.copy.select('common');

  readonly files = input.required<readonly PendingFileView[]>();
  readonly listLabel = input<string>('Attachments for this message');
  readonly uploadingLabel = input<string>('Uploading…');
  readonly failedLabel = input<string>('Upload failed');
  readonly retryLabel = input<string | null>(null);
  readonly removePrefix = input<string>('Remove');

  readonly remove = output<string>();
  readonly retry = output<string>();

  protected readonly effectiveRetryLabel = computed(
    () => this.retryLabel() ?? this.common().actions.retry
  );

  protected readonly renderedFiles = computed<readonly RenderedPendingFile[]>(() => {
    const uploading = this.uploadingLabel();
    const failed = this.failedLabel();
    const removeWord = this.removePrefix();
    return this.files().map(item => ({
      item,
      statusText:
        item.status === 'uploading'
          ? uploading
          : item.status === 'failed'
            ? item.error || failed
            : formatBytes(item.size),
      removeAriaLabel: `${removeWord} ${item.name}`,
    }));
  });
}
