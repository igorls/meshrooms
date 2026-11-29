import { Component, computed, inject, input, output } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';

@Component({
  selector: 'mr-reply-draft',
  imports: [Button, Icon],
  templateUrl: './reply-draft.html',
  styleUrl: './reply-draft.css',
})
export class ReplyDraft {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly targetName = input<string | null>(null);
  readonly isSelf = input<boolean>(false);
  readonly resolved = input<boolean>(false);

  readonly cancelled = output();

  protected readonly targetLabel = computed(() => {
    const c = this.text().composer;
    if (!this.resolved()) return c.replyTargetEarlier;
    if (this.isSelf()) return c.replyTargetSelf;
    return this.targetName() || this.text().rows.formerMember;
  });

  protected readonly prefixText = computed(() => {
    const template = this.text().composer.replyDraftLabel;
    const idx = template.indexOf('{target}');
    return idx >= 0 ? template.slice(0, idx) : template;
  });

  protected readonly suffixText = computed(() => {
    const template = this.text().composer.replyDraftLabel;
    const idx = template.indexOf('{target}');
    return idx >= 0 ? template.slice(idx + '{target}'.length) : '';
  });
}
