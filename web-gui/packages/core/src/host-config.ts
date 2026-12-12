import type { HostConfig } from '@kicad-web-gui/protocol';

export class HostConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostConfigError';
  }
}

function getExpectedOrigin(overrideOrigin?: string): string {
  if (overrideOrigin) {
    return overrideOrigin;
  }
  if (typeof globalThis.location !== 'undefined' && globalThis.location.origin && globalThis.location.origin !== 'null') {
    return globalThis.location.origin;
  }
  return 'http://localhost';
}

function assertSameOriginRelativePath(
  value: unknown,
  fieldName: string,
  expectedOrigin: string,
): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
    throw new HostConfigError(
      `Invalid host config endpoint "${fieldName}": must be a same-origin relative path starting with "/" (not "//").`,
    );
  }
  let resolved: URL;
  try {
    resolved = new URL(value, expectedOrigin);
  } catch {
    throw new HostConfigError(`Invalid host config endpoint URL for "${fieldName}".`);
  }
  if (resolved.origin !== expectedOrigin) {
    throw new HostConfigError(
      `Invalid host config endpoint "${fieldName}": resolved origin "${resolved.origin}" does not match "${expectedOrigin}".`,
    );
  }
  return resolved.pathname;
}

function assertTemplatePlaceholder(pathname: string, fieldName: string): void {
  if (!pathname.includes('/0/')) {
    throw new HostConfigError(
      `Invalid host config endpoint "${fieldName}": template must contain "/0/".`,
    );
  }
}

/**
 * Validates and normalizes an untrusted `HostConfig` payload.
 * Returns `{}` for empty configs (standalone mode).
 */
export function validateHostConfig(raw: unknown, origin?: string): HostConfig {
  if (raw === null || raw === undefined) {
    return {};
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostConfigError('Host config root must be a JSON object.');
  }

  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length === 0) {
    return {};
  }

  const result: HostConfig = {};

  if (record.appName !== undefined) {
    if (typeof record.appName !== 'string' || record.appName.trim().length === 0) {
      throw new HostConfigError('Host config "appName" must be a non-empty string when provided.');
    }
    result.appName = record.appName.trim();
  }

  if (record.edaCore !== undefined && record.edaCore !== null) {
    if (typeof record.edaCore !== 'object' || Array.isArray(record.edaCore)) {
      throw new HostConfigError('Host config "edaCore" must be an object.');
    }
    const eda = record.edaCore as Record<string, unknown>;
    const expectedOrigin = getExpectedOrigin(origin);

    const catalog = assertSameOriginRelativePath(eda.catalog, 'edaCore.catalog', expectedOrigin);
    const files = assertSameOriginRelativePath(eda.files, 'edaCore.files', expectedOrigin);
    const rawEndpoint = assertSameOriginRelativePath(eda.raw, 'edaCore.raw', expectedOrigin);

    assertTemplatePlaceholder(files, 'edaCore.files');
    assertTemplatePlaceholder(rawEndpoint, 'edaCore.raw');

    const normalizedEdaCore: NonNullable<HostConfig['edaCore']> = {
      catalog,
      files,
      raw: rawEndpoint,
    };

    if (eda.viewer !== undefined && eda.viewer !== null && eda.viewer !== '') {
      const viewer = assertSameOriginRelativePath(eda.viewer, 'edaCore.viewer', expectedOrigin);
      assertTemplatePlaceholder(viewer, 'edaCore.viewer');
      normalizedEdaCore.viewer = viewer;
    }

    if (eda.libraryQuery !== undefined && eda.libraryQuery !== null && eda.libraryQuery !== '') {
      normalizedEdaCore.libraryQuery = assertSameOriginRelativePath(
        eda.libraryQuery,
        'edaCore.libraryQuery',
        expectedOrigin,
      );
    }

    result.edaCore = normalizedEdaCore;
  }

  return result;
}

/**
 * Loads `host.json` (or custom URL) in browser environments.
 * Returns `{}` in `file:` protocol or when `host.json` is missing/empty (standalone mode).
 */
export async function loadHostConfig(
  url: string = 'host.json',
  signal?: AbortSignal,
): Promise<HostConfig> {
  if (typeof globalThis.location !== 'undefined' && globalThis.location.protocol === 'file:') {
    return {};
  }

  if (typeof globalThis.fetch !== 'function') {
    return {};
  }

  let response: Response;
  try {
    response = await globalThis.fetch(url, {
      signal,
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    return {};
  }

  if (response.status === 404 || !response.ok) {
    return {};
  }

  const text = await response.text();
  if (!text.trim()) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new HostConfigError(
      `Invalid JSON in host config "${url}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return validateHostConfig(parsed);
}
