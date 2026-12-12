import { describe, expect, it } from 'vitest';
import {
  HostConfigError,
  createTranslator,
  dictionaries,
  formatNumber,
  loadHostConfig,
  validateHostConfig,
} from '@kicad-web-gui/core';

function flattenLeaves(
  obj: Record<string, unknown>,
  prefix = '',
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, val] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof val === 'string') {
      out.set(full, val);
    } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      for (const [k, v] of flattenLeaves(val as Record<string, unknown>, full)) {
        out.set(k, v);
      }
    } else {
      throw new Error(`Unexpected non-string leaf at ${full}`);
    }
  }
  return out;
}

function extractPlaceholders(template: string): string[] {
  const matches = [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  return [...new Set(matches)].sort();
}

describe('i18n dictionaries, interpolation, formatting, and host-config validation', () => {
  it('has identical leaf keys and matching {param} placeholders in en.json and ru.json', () => {
    const enLeaves = flattenLeaves(dictionaries.en as unknown as Record<string, unknown>);
    const ruLeaves = flattenLeaves(dictionaries.ru as unknown as Record<string, unknown>);

    expect([...enLeaves.keys()].sort()).toEqual([...ruLeaves.keys()].sort());
    expect(enLeaves.size).toBeGreaterThan(100);

    for (const [key, enVal] of enLeaves) {
      const ruVal = ruLeaves.get(key)!;
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(ruVal.trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(ruVal)).toEqual(extractPlaceholders(enVal));
    }
  });

  it('interpolates parameters and formats numbers according to locale', () => {
    const tEn = createTranslator('en');
    const tRu = createTranslator('ru');

    expect(tEn('statusBar.gridStep', { step: '0.5' })).toBe('Grid 0.5 mm');
    expect(tRu('statusBar.gridStep', { step: '0,5' })).toBe('Сетка 0,5 мм');
    expect(tEn('missing.nonexistent.key')).toBe('missing.nonexistent.key');

    expect(formatNumber(10.5, 'en')).toBe('10.5');
    expect(formatNumber(10.5, 'ru')).toBe('10,5');
    expect(formatNumber(1.2345, 'en', 2)).toBe('1.23');
  });

  it('validates HostConfig /0/ templates, rejects cross-origin & //, and falls back to {} for standalone', async () => {
    expect(validateHostConfig({})).toEqual({});
    expect(validateHostConfig(null)).toEqual({});
    expect(validateHostConfig({ appName: 'KiCad' })).toEqual({ appName: 'KiCad' });

    const valid = validateHostConfig(
      {
        appName: 'Host KiCad',
        edaCore: {
          catalog: '/kicad/api/workspaces',
          files: '/kicad/api/workspaces/0/files',
          raw: '/kicad/api/files/0/raw',
          viewer: '/kicad/workspaces/0/viewer',
        },
      },
      'https://host.example',
    );
    expect(valid.edaCore?.files).toBe('/kicad/api/workspaces/0/files');

    expect(() =>
      validateHostConfig(
        {
          edaCore: {
            catalog: '/kicad/api/workspaces',
            files: '/kicad/api/workspaces/files', // missing /0/
            raw: '/kicad/api/files/0/raw',
          },
        },
        'https://host.example',
      ),
    ).toThrow(HostConfigError);

    expect(() =>
      validateHostConfig(
        {
          edaCore: {
            catalog: '//evil.example/api',
            files: '/kicad/api/workspaces/0/files',
            raw: '/kicad/api/files/0/raw',
          },
        },
        'https://host.example',
      ),
    ).toThrow(HostConfigError);

    expect(() =>
      validateHostConfig(
        {
          edaCore: {
            catalog: '/kicad/api/workspaces',
            files: '/kicad/api/workspaces/0/files',
            raw: '/kicad/api/files/0/raw',
            viewer: '/kicad/workspaces/viewer', // missing /0/
          },
        },
        'https://host.example',
      ),
    ).toThrow(HostConfigError);

    // Without fetch / location in Node, loadHostConfig falls back to standalone {}
    await expect(loadHostConfig('host.json')).resolves.toEqual({});
  });
});
