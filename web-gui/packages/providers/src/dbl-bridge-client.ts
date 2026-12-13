import type {
  DblBridgeQueryRequest,
  DblBridgeQueryResponse,
  LibrarySourceScope,
} from '@kicad-web-gui/protocol';
import type { IndexedLibraryEntry } from './base-libraries.js';
import {
  mapKicadDblTableRows,
  type KicadDblLibrarySpec,
  type ParsedKicadDblConfig,
} from './sqlite-dbl-engine.js';

export type SqliteDblEntry = IndexedLibraryEntry;

export type DblBridgeErrorCode = 'BRIDGE_UNAVAILABLE' | 'DB_ERROR';

export class DblBridgeError extends Error {
  readonly code: DblBridgeErrorCode;
  readonly status?: number;
  readonly bridgeCode?: string;

  constructor(
    code: DblBridgeErrorCode,
    message: string,
    status?: number,
    bridgeCode?: string,
  ) {
    super(message);
    this.name = 'DblBridgeError';
    this.code = code;
    if (status !== undefined) {
      this.status = status;
    }
    if (bridgeCode !== undefined) {
      this.bridgeCode = bridgeCode;
    }
  }
}

export interface QueryRemoteDblOptions {
  sourceId?: string;
  sourceName?: string;
  scope?: LibrarySourceScope;
  bridgeUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  limitPerTable?: number;
}

export interface RemoteDblQueryResult {
  entries: IndexedLibraryEntry[];
  warnings: string[];
  driver: 'postgres' | 'mysql';
  host: string;
  port: number;
  database: string;
}

const DEFAULT_DBL_BRIDGE_URL = '/api/dbl';
const DEFAULT_DBL_BRIDGE_TIMEOUT_MS = 25_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeBridgeBaseUrl(rawUrl?: string): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) {
    return DEFAULT_DBL_BRIDGE_URL;
  }
  if (trimmed === '/') {
    return '';
  }
  return trimmed.replace(/\/+$/, '');
}

function findMatchingLibrarySpec(
  libraries: ReadonlyArray<KicadDblLibrarySpec>,
  tableName: string,
  libName: string,
): KicadDblLibrarySpec {
  const exact = libraries.find((l) => l.name === libName && l.table === tableName);
  if (exact) return exact;
  const byName = libraries.find((l) => l.name === libName);
  if (byName) return byName;
  const byTable = libraries.find((l) => l.table === tableName);
  if (byTable) return byTable;
  return {
    name: libName || tableName,
    table: tableName,
    key: 'id',
    fields: [],
    properties: {},
  };
}

export async function queryRemoteDblViaBridge(
  dblConfig: ParsedKicadDblConfig,
  rawConnectionString: string,
  options?: QueryRemoteDblOptions,
): Promise<RemoteDblQueryResult> {
  const sourceId = options?.sourceId ?? 'dbl-remote';
  const sourceName = options?.sourceName ?? dblConfig.name;
  const scope: LibrarySourceScope = options?.scope ?? 'global';
  const baseUrl = normalizeBridgeBaseUrl(options?.bridgeUrl);
  const endpoint = `${baseUrl}/query`;
  const timeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_DBL_BRIDGE_TIMEOUT_MS;

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new DblBridgeError('BRIDGE_UNAVAILABLE', 'Fetch API is unavailable in this environment.');
  }

  const callerSignal = options?.signal;
  if (callerSignal?.aborted) {
    const abortErr = new Error('DB bridge request aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason);
  };
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`DB bridge request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const requestBody: DblBridgeQueryRequest = {
    connectionString: rawConnectionString,
    libraries: dblConfig.libraries.map((lib) => ({
      name: lib.name,
      table: lib.table,
      key: lib.key,
      ...(lib.symbols ? { symbols: lib.symbols } : {}),
      ...(lib.footprints ? { footprints: lib.footprints } : {}),
      fields: lib.fields.map((f) => ({ column: f.column, name: f.name })),
      properties: { ...lib.properties },
    })),
    ...(typeof options?.limitPerTable === 'number' &&
    Number.isFinite(options.limitPerTable) &&
    options.limitPerTable > 0
      ? { limitPerTable: Math.floor(options.limitPerTable) }
      : {}),
  };

  let res: Response;
  try {
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new DblBridgeError(
          'BRIDGE_UNAVAILABLE',
          `DB bridge request timed out after ${timeoutMs}ms (${endpoint}).`,
        );
      }
      if (callerSignal?.aborted) {
        const abortErr = new Error('DB bridge request aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new DblBridgeError(
          'BRIDGE_UNAVAILABLE',
          `DB bridge request timed out or was aborted (${endpoint}).`,
        );
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new DblBridgeError(
        'BRIDGE_UNAVAILABLE',
        `DB bridge (${endpoint}) is unreachable: ${detail}`,
      );
    }

    const contentType = res.headers?.get?.('content-type')?.toLowerCase() ?? '';
    let rawText = '';
    if (typeof res.text === 'function') {
      rawText = await res.text();
    } else if (typeof res.json === 'function') {
      try {
        rawText = JSON.stringify(await res.json());
      } catch {
        rawText = '';
      }
    }
    const trimmedText = rawText.trim();

    let parsedJson: unknown = null;
    let hasValidJson = false;
    if (trimmedText && !contentType.includes('text/html') && !trimmedText.startsWith('<')) {
      try {
        parsedJson = JSON.parse(trimmedText) as unknown;
        hasValidJson = true;
      } catch {
        hasValidJson = false;
      }
    }

    const jsonObj = hasValidJson && isPlainObject(parsedJson) ? parsedJson : null;
    const bridgeCode =
      jsonObj && typeof jsonObj.code === 'string' ? jsonObj.code : undefined;
    const jsonError =
      jsonObj && typeof jsonObj.error === 'string' && jsonObj.error.trim()
        ? jsonObj.error.trim()
        : undefined;

    if (!res.ok) {
      if (res.status === 404 || res.status === 405 || res.status === 503) {
        throw new DblBridgeError(
          'BRIDGE_UNAVAILABLE',
          jsonError || `DB bridge is unavailable (HTTP ${res.status}).`,
          res.status,
          bridgeCode,
        );
      }
      if (bridgeCode === 'BRIDGE_DISABLED') {
        throw new DblBridgeError(
          'BRIDGE_UNAVAILABLE',
          jsonError || 'DB bridge is disabled.',
          res.status,
          bridgeCode,
        );
      }
      if (res.status === 502) {
        if (bridgeCode === 'DB_ERROR') {
          throw new DblBridgeError(
            'DB_ERROR',
            jsonError || 'Database query failed (HTTP 502).',
            res.status,
            bridgeCode,
          );
        }
        throw new DblBridgeError(
          'BRIDGE_UNAVAILABLE',
          jsonError || 'DB bridge returned Bad Gateway (HTTP 502).',
          res.status,
          bridgeCode,
        );
      }
      if (jsonObj && (bridgeCode === 'DB_ERROR' || jsonError)) {
        throw new DblBridgeError(
          'DB_ERROR',
          jsonError || `Database query failed (HTTP ${res.status}).`,
          res.status,
          bridgeCode,
        );
      }
      throw new DblBridgeError(
        'BRIDGE_UNAVAILABLE',
        `DB bridge returned unexpected HTTP ${res.status} response.`,
        res.status,
        bridgeCode,
      );
    }

    if (
      !jsonObj ||
      jsonObj.ok !== true ||
      !Array.isArray(jsonObj.tables)
    ) {
      throw new DblBridgeError(
        'BRIDGE_UNAVAILABLE',
        `DB bridge (${endpoint}) returned non-JSON or unexpected response.`,
        res.status,
      );
    }

    const response = jsonObj as unknown as DblBridgeQueryResponse;
    const entries: IndexedLibraryEntry[] = [];

    for (const tableResult of response.tables) {
      if (!isPlainObject(tableResult)) continue;
      const tableName = typeof tableResult.table === 'string' ? tableResult.table : '';
      const libName = typeof tableResult.name === 'string' ? tableResult.name : tableName;
      const rows = Array.isArray(tableResult.rows) ? tableResult.rows : [];
      const libSpec = findMatchingLibrarySpec(dblConfig.libraries, tableName, libName);

      const mapped = mapKicadDblTableRows({
        library: libSpec,
        tableName,
        idLibraryName: libName || libSpec.name,
        rows,
        sourceId,
        sourceName,
        scope,
        fallbackLibraryName: dblConfig.name,
        path: dblConfig.safeLocation,
        idPrefix: 'DBL',
        includeLibraryNameInId: true,
      });
      entries.push(...mapped);
    }

    const warnings = Array.isArray(response.warnings)
      ? response.warnings.filter((w): w is string => typeof w === 'string')
      : [];

    return {
      entries,
      warnings,
      driver: response.driver === 'mysql' ? 'mysql' : 'postgres',
      host: typeof response.host === 'string' ? response.host : (dblConfig.host ?? ''),
      port: typeof response.port === 'number' ? response.port : (dblConfig.port ?? 0),
      database:
        typeof response.database === 'string' ? response.database : (dblConfig.database ?? ''),
    };
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}
