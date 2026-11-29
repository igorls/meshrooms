import { describe, expect, it } from 'vitest';
import { loadCatalog, servedNamespaces } from './catalog-loader';

describe('catalog-loader', () => {
  it('loads en and pt-BR common catalogues and tracks servedNamespaces', async () => {
    const enCommon = await loadCatalog('en', 'common');
    expect(enCommon['appName']).toBe('Meshrooms');

    const ptCommon = await loadCatalog('pt-BR', 'common');
    expect(ptCommon['appName']).toBe('Meshrooms');
    expect(servedNamespaces()).toContain('common');
  });

  it('rejects missing locale/namespace', async () => {
    await expect(loadCatalog('fr', 'common')).rejects.toThrow('No catalogue fr/common');
  });
});
