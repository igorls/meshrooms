import type { OperatorRequestOptionTone } from '@domain/browser/operator-requests';
import type { I18nTypes } from '../../../i18n/keys.generated';
import type { Copy } from '../../platform/i18n/copy';
import type { ButtonVariant } from '../../ui/button/button';

export type RequestsCopy = I18nTypes['requests'];

export function formatOperatorTtl(
  expiresAt: number,
  now: number,
  copy: Copy,
  t: RequestsCopy
): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  if (remainingSec <= 0) return t.expiredLabel;
  if (remainingSec >= 60) {
    const minutes = Math.floor(remainingSec / 60);
    const seconds = String(remainingSec % 60).padStart(2, '0');
    return copy.format(t.expiresInMinSec, { m: minutes, s: seconds });
  }
  return copy.format(t.expiresInSec, { s: remainingSec });
}

export function optionButtonVariant(tone?: OperatorRequestOptionTone): ButtonVariant {
  if (tone === 'primary') return 'primary';
  if (tone === 'danger') return 'danger';
  return 'secondary';
}
