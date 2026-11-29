export type PluralCategory = '=0' | 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';
export type PluralForms = Partial<Record<PluralCategory, string>> & { other: string };

export function formatParams(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const value = params[key];
    return value === undefined ? match : String(value);
  });
}

export function selectPluralForm(
  forms: PluralForms,
  count: number,
  rules: Intl.PluralRules
): string {
  if (count === 0 && forms['=0'] !== undefined) {
    return forms['=0'];
  }
  const category = rules.select(count) as PluralCategory;
  return forms[category] ?? forms.other;
}

export function formatPlural(
  forms: PluralForms,
  count: number,
  rules: Intl.PluralRules,
  formattedCount: string,
  params: Record<string, string | number> = {}
): string {
  const template = selectPluralForm(forms, count, rules);
  return formatParams(template, { n: formattedCount, ...params });
}
