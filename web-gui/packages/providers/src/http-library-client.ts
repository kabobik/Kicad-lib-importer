import type { LibrarySourceScope } from '@kicad-web-gui/protocol';
import type { IndexedLibraryEntry } from './base-libraries.js';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const MAX_HTTP_CONCURRENCY = 6;

export interface ParsedKicadHttplibConfig {
  name: string;
  description: string;
  rootUrl: string;
  token?: string;
  authScheme: 'Token' | 'Bearer';
  timeoutMs?: number;
}

export interface HttpLibraryFetchOptions {
  url: string;
  token?: string;
  authScheme?: 'Token' | 'Bearer';
  sourceId: string;
  sourceName: string;
  scope?: LibrarySourceScope;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface HttpLibraryCatalogResult {
  rootUrl: string;
  entries: IndexedLibraryEntry[];
  categoriesCount: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setSafeField(target: Record<string, string>, key: string, value: string): void {
  if (!key || UNSAFE_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function inferRefPrefix(fields: Record<string, string>, symbolLibId?: string): string {
  const explicit = (fields.Reference ?? fields.RefPrefix ?? fields.ref_prefix ?? '').trim();
  if (explicit) {
    return explicit.replace(/\?+$/, '') || 'U';
  }
  if (symbolLibId) {
    const bare = (symbolLibId.includes(':') ? symbolLibId.split(':').at(-1) : symbolLibId) ?? '';
    const upper = bare.trim().toUpperCase();
    if (upper === 'R' || upper.startsWith('R_')) return 'R';
    if (upper === 'C' || upper.startsWith('C_')) return 'C';
    if (upper === 'L' || upper.startsWith('L_')) return 'L';
    if (upper === 'D' || upper.startsWith('D_') || upper.includes('LED') || upper.includes('DIODE')) {
      return 'D';
    }
    if (upper === 'Q' || upper.startsWith('Q_')) return 'Q';
    if (upper === 'J' || upper.startsWith('CONN')) return 'J';
    if (upper.startsWith('SW')) return 'SW';
    if (upper === 'F' || upper.startsWith('FUSE')) return 'F';
    if (upper.startsWith('TP')) return 'TP';
  }
  return 'U';
}

export function validateHttpLibraryUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string') {
    throw new Error('HTTP library URL must be a string.');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('HTTP library URL cannot be empty.');
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error('HTTP library URL must not contain control characters.');
  }
  if (trimmed.startsWith('//')) {
    throw new Error(`Invalid HTTP library URL "${trimmed}": protocol-relative URLs are not allowed.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Malformed HTTP library URL: "${trimmed}".`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}" in "${trimmed}". Only http: and https: are allowed.`,
    );
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid HTTP library URL "${trimmed}": missing hostname.`);
  }

  return parsed.toString().replace(/\/+$/, '');
}

export function parseKicadHttplibConfig(text: string): ParsedKicadHttplibConfig {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('Invalid .kicad_httplib file: content is empty.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Invalid .kicad_httplib JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error('Invalid .kicad_httplib file: root JSON value must be an object.');
  }

  const sourceObj = isPlainObject(parsed.source) ? parsed.source : {};
  const rawRootUrl =
    typeof sourceObj.root_url === 'string'
      ? sourceObj.root_url
      : typeof parsed.root_url === 'string'
        ? parsed.root_url
        : typeof parsed.url === 'string'
          ? parsed.url
          : '';

  const rootUrl = validateHttpLibraryUrl(rawRootUrl);

  const rawToken =
    typeof sourceObj.token === 'string'
      ? sourceObj.token
      : typeof parsed.token === 'string'
        ? parsed.token
        : undefined;
  const token = rawToken && rawToken.trim().length > 0 ? rawToken.trim() : undefined;
  if (token && /[\r\n\0]/.test(token)) {
    throw new Error('HTTP library token contains invalid control characters.');
  }

  const rawScheme =
    typeof sourceObj.auth_scheme === 'string'
      ? sourceObj.auth_scheme
      : typeof parsed.auth_scheme === 'string'
        ? parsed.auth_scheme
        : 'Token';
  const authScheme: 'Token' | 'Bearer' =
    rawScheme.toLowerCase() === 'bearer' ? 'Bearer' : 'Token';

  const name =
    typeof parsed.name === 'string' && parsed.name.trim()
      ? parsed.name.trim()
      : new URL(rootUrl).hostname || 'HTTP Library';
  const description = typeof parsed.description === 'string' ? parsed.description.trim() : '';

  const timeoutSec =
    typeof sourceObj.timeout_parts_seconds === 'number' &&
    Number.isFinite(sourceObj.timeout_parts_seconds) &&
    sourceObj.timeout_parts_seconds > 0
      ? sourceObj.timeout_parts_seconds
      : typeof sourceObj.timeout_categories_seconds === 'number' &&
          Number.isFinite(sourceObj.timeout_categories_seconds) &&
          sourceObj.timeout_categories_seconds > 0
        ? sourceObj.timeout_categories_seconds
        : undefined;

  return {
    name,
    description,
    rootUrl,
    ...(token ? { token } : {}),
    authScheme,
    ...(timeoutSec !== undefined ? { timeoutMs: Math.round(timeoutSec * 1000) } : {}),
  };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const cap = Math.min(MAX_HTTP_CONCURRENCY, Math.max(1, Math.floor(limit)));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  };

  const workers = Array.from({ length: Math.min(cap, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

interface HttpJsonResponse {
  status: number;
  ok: boolean;
  data: unknown;
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<HttpJsonResponse> {
  if (callerSignal?.aborted) {
    const err = new Error('HTTP library request aborted');
    err.name = 'AbortError';
    throw err;
  }

  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason);
  };
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new Error(`HTTP library request timed out after ${timeoutMs}ms (${url}).`);
      }
      if (callerSignal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        const abortErr = new Error('HTTP library request aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `CORS or network error connecting to HTTP library (${url}): ${detail}`,
      );
    }

    if (res.status === 401) {
      throw new Error(`HTTP 401 Unauthorized accessing library (${url}). Check API token.`);
    }
    if (res.status === 403) {
      throw new Error(`HTTP 403 Forbidden accessing library (${url}).`);
    }
    if (res.status === 404) {
      return { status: 404, ok: false, data: null };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} error fetching library endpoint (${url}).`);
    }

    const text = await res.text();
    if (!text.trim()) {
      return { status: res.status, ok: true, data: {} };
    }
    try {
      return { status: res.status, ok: true, data: JSON.parse(text) as unknown };
    } catch (err) {
      throw new Error(
        `Invalid JSON response from HTTP library (${url}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

function extractPartsArray(data: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(data)) {
    return data.filter(isPlainObject);
  }
  if (isPlainObject(data)) {
    if (Array.isArray(data.parts) && (data.parts.length === 0 || isPlainObject(data.parts[0]))) {
      return data.parts.filter(isPlainObject);
    }
    if (Array.isArray(data.items) && (data.items.length === 0 || isPlainObject(data.items[0]))) {
      return data.items.filter(isPlainObject);
    }
  }
  return null;
}

function extractCategoriesArray(data: unknown): Array<{ id: string; name: string }> {
  let rawList: unknown[] = [];
  if (Array.isArray(data)) {
    rawList = data;
  } else if (isPlainObject(data) && Array.isArray(data.categories)) {
    rawList = data.categories;
  }
  const out: Array<{ id: string; name: string }> = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!isPlainObject(item)) continue;
    const rawId = item.id ?? item.name;
    if (rawId === undefined || rawId === null) continue;
    const id = String(rawId).trim();
    if (!id) continue;
    const name =
      typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
    out.push({ id, name });
  }
  return out;
}

function normalizeHttpPartToEntry(
  raw: Record<string, unknown>,
  index: number,
  options: {
    sourceId: string;
    sourceName: string;
    scope: LibrarySourceScope;
    categoryName?: string;
  },
): IndexedLibraryEntry {
  const partId =
    raw.id !== undefined && raw.id !== null
      ? String(raw.id).trim() || `part_${index + 1}`
      : typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim()
        : `part_${index + 1}`;

  const partName =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : partId;

  const symbolLibId =
    typeof raw.symbolIdStr === 'string' && raw.symbolIdStr.trim()
      ? raw.symbolIdStr.trim()
      : typeof raw.symbol_id_str === 'string' && raw.symbol_id_str.trim()
        ? raw.symbol_id_str.trim()
        : typeof raw.symbolLibId === 'string' && raw.symbolLibId.trim()
          ? raw.symbolLibId.trim()
          : typeof raw.symbol === 'string' && raw.symbol.trim()
            ? raw.symbol.trim()
            : undefined;

  const footprintLibId =
    typeof raw.footprint === 'string' && raw.footprint.trim()
      ? raw.footprint.trim()
      : typeof raw.footprintLibId === 'string' && raw.footprintLibId.trim()
        ? raw.footprintLibId.trim()
        : typeof raw.footprint_id === 'string' && raw.footprint_id.trim()
          ? raw.footprint_id.trim()
          : undefined;

  const fields: Record<string, string> = {};

  if (isPlainObject(raw.fields)) {
    for (const [fieldKey, fieldVal] of Object.entries(raw.fields)) {
      if (!fieldKey || UNSAFE_KEYS.has(fieldKey) || fieldVal === undefined || fieldVal === null) {
        continue;
      }
      if (isPlainObject(fieldVal)) {
        const innerVal = fieldVal.value;
        if (innerVal !== undefined && innerVal !== null) {
          setSafeField(fields, fieldKey, String(innerVal));
        }
      } else if (
        typeof fieldVal === 'string' ||
        typeof fieldVal === 'number' ||
        typeof fieldVal === 'boolean'
      ) {
        setSafeField(fields, fieldKey, String(fieldVal));
      }
    }
  }

  if (typeof raw.description === 'string' && raw.description.trim() && fields.Description === undefined) {
    setSafeField(fields, 'Description', raw.description.trim());
  }
  if (options.categoryName && fields.Category === undefined) {
    setSafeField(fields, 'Category', options.categoryName);
  }
  if (footprintLibId && fields.Footprint === undefined) {
    setSafeField(fields, 'Footprint', footprintLibId);
  }
  if (fields.Value === undefined) {
    setSafeField(fields, 'Value', partName);
  }

  const libraryName = options.sourceName;
  setSafeField(fields, 'Library', libraryName);
  setSafeField(fields, 'Scope', options.scope === 'project' ? 'Project' : 'Global');

  const refPrefix = inferRefPrefix(fields, symbolLibId);

  return {
    id: `HTTP:${options.sourceId}:${partId}`,
    sourceId: options.sourceId,
    sourceName: options.sourceName,
    scope: options.scope,
    itemKind: 'part',
    name: partName,
    libraryName,
    libId: `${libraryName}:${partName}`,
    refPrefix,
    ...(symbolLibId ? { symbolLibId } : {}),
    ...(footprintLibId ? { footprintLibId } : {}),
    fields,
  };
}

export async function fetchHttpLibraryCatalog(
  options: HttpLibraryFetchOptions,
): Promise<HttpLibraryCatalogResult> {
  const rootUrl = validateHttpLibraryUrl(options.url);
  const scope: LibrarySourceScope = options.scope ?? 'global';
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_HTTP_TIMEOUT_MS;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch API is unavailable in this environment.');
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (options.token !== undefined && options.token.trim().length > 0) {
    const token = options.token.trim();
    if (/[\r\n\0]/.test(token)) {
      throw new Error('HTTP library token must not contain CR, LF, or NUL characters.');
    }
    const scheme = options.authScheme === 'Bearer' ? 'Bearer' : 'Token';
    headers.Authorization = `${scheme} ${token}`;
  }

  // Step 1: Probe /v1/
  const v1RootRes = await fetchJsonWithTimeout(
    fetchImpl,
    `${rootUrl}/v1/`,
    headers,
    timeoutMs,
    options.signal,
  );

  if (v1RootRes.ok) {
    const directParts = extractPartsArray(v1RootRes.data);
    if (directParts && directParts.length > 0) {
      return {
        rootUrl,
        categoriesCount: 0,
        entries: directParts.map((raw, idx) =>
          normalizeHttpPartToEntry(raw, idx, {
            sourceId: options.sourceId,
            sourceName: options.sourceName,
            scope,
          }),
        ),
      };
    }
  }

  // Step 2: Try /v1/categories.json
  const catRes = await fetchJsonWithTimeout(
    fetchImpl,
    `${rootUrl}/v1/categories.json`,
    headers,
    timeoutMs,
    options.signal,
  );

  if (catRes.ok) {
    const categories = extractCategoriesArray(catRes.data);
    const categoryPartsLists = await runWithConcurrency(
      categories,
      MAX_HTTP_CONCURRENCY,
      async (cat) => {
        const res = await fetchJsonWithTimeout(
          fetchImpl,
          `${rootUrl}/v1/parts/category/${encodeURIComponent(cat.id)}.json`,
          headers,
          timeoutMs,
          options.signal,
        );
        if (!res.ok) {
          return [] as Array<{ raw: Record<string, unknown>; categoryName: string }>;
        }
        const parts = extractPartsArray(res.data) ?? [];
        return parts.map((raw) => ({ raw, categoryName: cat.name }));
      },
    );

    const dedupedSummaries = new Map<string, { raw: Record<string, unknown>; categoryName: string }>();
    let anonymousCounter = 0;
    for (const list of categoryPartsLists) {
      for (const item of list) {
        const key =
          item.raw.id !== undefined && item.raw.id !== null
            ? String(item.raw.id)
            : typeof item.raw.name === 'string' && item.raw.name.trim()
              ? item.raw.name.trim()
              : `__anon_${anonymousCounter++}`;
        if (!dedupedSummaries.has(key)) {
          dedupedSummaries.set(key, item);
        }
      }
    }

    const summaryItems = Array.from(dedupedSummaries.values());
    const enrichedParts = await runWithConcurrency(
      summaryItems,
      MAX_HTTP_CONCURRENCY,
      async (item) => {
        const hasId = item.raw.id !== undefined && item.raw.id !== null && String(item.raw.id).trim() !== '';
        const hasDetails =
          (typeof item.raw.symbolIdStr === 'string' ||
            typeof item.raw.symbol_id_str === 'string' ||
            typeof item.raw.symbolLibId === 'string') &&
          isPlainObject(item.raw.fields);

        if (!hasId || hasDetails) {
          return item;
        }

        const detailRes = await fetchJsonWithTimeout(
          fetchImpl,
          `${rootUrl}/v1/parts/${encodeURIComponent(String(item.raw.id))}.json`,
          headers,
          timeoutMs,
          options.signal,
        );

        if (detailRes.ok && isPlainObject(detailRes.data)) {
          return {
            raw: { ...item.raw, ...detailRes.data },
            categoryName: item.categoryName,
          };
        }
        return item;
      },
    );

    return {
      rootUrl,
      categoriesCount: categories.length,
      entries: enrichedParts.map((item, idx) =>
        normalizeHttpPartToEntry(item.raw, idx, {
          sourceId: options.sourceId,
          sourceName: options.sourceName,
          scope,
          categoryName: item.categoryName,
        }),
      ),
    };
  }

  // Step 3: Fallback to rootUrl directly (simple JSON array or { parts } / { items })
  const rootRes = await fetchJsonWithTimeout(
    fetchImpl,
    rootUrl,
    headers,
    timeoutMs,
    options.signal,
  );
  if (!rootRes.ok) {
    throw new Error(`HTTP library endpoint returned 404 (${rootUrl}/v1/categories.json).`);
  }
  const fallbackParts = extractPartsArray(rootRes.data);
  if (!fallbackParts) {
    throw new Error(`HTTP library response at ${rootUrl} did not match KiCad HTTP Library v1 or parts array format.`);
  }

  return {
    rootUrl,
    categoriesCount: 0,
    entries: fallbackParts.map((raw, idx) =>
      normalizeHttpPartToEntry(raw, idx, {
        sourceId: options.sourceId,
        sourceName: options.sourceName,
        scope,
      }),
    ),
  };
}
