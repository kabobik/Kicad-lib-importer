/// <reference path="./sql-js.d.ts" />
import initSqlJs, { type SqlJsStatic, type SqlValue } from 'sql.js';
import sqlWasmAssetUrl from 'sql.js/dist/sql-wasm.wasm?url';
import type { LibrarySourceScope } from '@kicad-web-gui/protocol';
import type { IndexedLibraryEntry } from './base-libraries.js';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const utf8Decoder = new TextDecoder();

export type KicadDblDriverKind = 'sqlite' | 'postgres' | 'mysql' | 'odbc_other';

export interface KicadDblFieldSpec {
  column: string;
  name: string;
  visibleOnAdd?: boolean;
  visibleInChooser?: boolean;
}

export interface KicadDblLibrarySpec {
  name: string;
  table: string;
  key: string;
  symbols?: string;
  footprints?: string;
  fields: KicadDblFieldSpec[];
  properties: Record<string, string>;
}

export interface ParsedKicadDblConfig {
  name: string;
  description: string;
  connectionString: string;
  driverKind: KicadDblDriverKind;
  safeLocation: string;
  host?: string;
  port?: number;
  database?: string;
  hasCredentials: boolean;
  tableNames: string[];
  expectedDbFilename: string | null;
  databaseFilename?: string;
  libraries: KicadDblLibrarySpec[];
}

export interface SqliteQueryParams {
  sourceId: string;
  sourceName: string;
  scope: LibrarySourceScope;
  path?: string;
}

export interface MapKicadDblRowsParams {
  library: KicadDblLibrarySpec;
  tableName: string;
  idLibraryName?: string;
  rows: ReadonlyArray<Record<string, unknown>>;
  sourceId: string;
  sourceName: string;
  scope: LibrarySourceScope;
  fallbackLibraryName?: string;
  path?: string;
  idPrefix?: 'SQLite' | 'DBL';
  includeLibraryNameInId?: boolean;
}

let sqlJsPromise: Promise<SqlJsStatic> | null = null;

export async function loadSqlJs(): Promise<SqlJsStatic> {
  if (sqlJsPromise) {
    return sqlJsPromise;
  }

  sqlJsPromise = (async () => {
    const initFn =
      (initSqlJs as unknown as { default?: typeof initSqlJs }).default ?? initSqlJs;

    const isNode = Boolean(
      (globalThis as unknown as { process?: { versions?: { node?: string } } }).process?.versions?.node,
    );

    if (isNode) {
      const moduleSpec = 'node:module';
      const pathSpec = 'node:path';
      const fsSpec = 'node:fs/promises';

      const nodeModule = (await import(/* @vite-ignore */ moduleSpec)) as {
        createRequire: (url: string) => { resolve: (id: string) => string };
      };
      const nodePath = (await import(/* @vite-ignore */ pathSpec)) as {
        dirname: (p: string) => string;
        join: (...parts: string[]) => string;
      };
      const nodeFs = (await import(/* @vite-ignore */ fsSpec)) as {
        readFile: (p: string) => Promise<Uint8Array>;
      };

      const req = nodeModule.createRequire(import.meta.url);
      let wasmPath: string;
      try {
        wasmPath = req.resolve('sql.js/dist/sql-wasm.wasm');
      } catch {
        wasmPath = nodePath.join(nodePath.dirname(req.resolve('sql.js')), 'sql-wasm.wasm');
      }
      const rawBytes = await nodeFs.readFile(wasmPath);
      const wasmBinary = new Uint8Array(
        rawBytes.buffer,
        rawBytes.byteOffset,
        rawBytes.byteLength,
      );
      return await initFn({ wasmBinary });
    }

    return await initFn({
      locateFile: () => sqlWasmAssetUrl,
    });
  })().catch((err) => {
    sqlJsPromise = null;
    throw err;
  });

  return sqlJsPromise;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sqlValueToString(val: SqlValue | undefined): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : '';
  if (val instanceof Uint8Array) return utf8Decoder.decode(val);
  return String(val);
}

function dblValueToString(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : '';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (val instanceof Uint8Array) return utf8Decoder.decode(val);
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? '' : val.toISOString();
  if (typeof val === 'object') {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

export function inferDblRefPrefix(fields: Record<string, string>, symbolLibId?: string): string {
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

interface ParsedConnectionInfo {
  driverKind: KicadDblDriverKind;
  safeLocation: string;
  host?: string;
  port?: number;
  database?: string;
  hasCredentials: boolean;
  databaseFilename?: string;
}

function splitOdbcSegments(connStr: string): string[] {
  const parts: string[] = [];
  let current = '';
  let braceDepth = 0;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < connStr.length; i += 1) {
    const ch = connStr[i];
    if (quote !== null) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (braceDepth > 0) {
      current += ch;
      if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth -= 1;
      }
      continue;
    }
    if (ch === '{') {
      braceDepth = 1;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';') {
      if (current.trim()) {
        parts.push(current.trim());
      }
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim()) {
    parts.push(current.trim());
  }
  return parts;
}

function unwrapOdbcValue(rawVal: string): string {
  const trimmed = rawVal.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      return trimmed.slice(1, -1).trim();
    }
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseServerHostPort(rawServer: string): { host?: string; port?: number } {
  const val = rawServer.trim();
  if (!val) return {};

  const commaIdx = val.lastIndexOf(',');
  if (commaIdx > 0) {
    const maybePort = val.slice(commaIdx + 1).trim();
    if (/^\d+$/.test(maybePort)) {
      const p = Number(maybePort);
      if (Number.isInteger(p) && p > 0 && p <= 65535) {
        const hostPart = val.slice(0, commaIdx).trim().replace(/^\[|\]$/g, '');
        return { ...(hostPart ? { host: hostPart } : {}), port: p };
      }
    }
  }

  const bracketPortMatch = /^\[([^\]]+)\]:(\d+)$/.exec(val);
  if (bracketPortMatch) {
    const p = Number(bracketPortMatch[2]);
    if (Number.isInteger(p) && p > 0 && p <= 65535) {
      return { host: bracketPortMatch[1], port: p };
    }
  }

  const bracketOnlyMatch = /^\[([^\]]+)\]$/.exec(val);
  if (bracketOnlyMatch) {
    return { host: bracketOnlyMatch[1] };
  }

  const firstColon = val.indexOf(':');
  if (firstColon > 0 && val.indexOf(':', firstColon + 1) === -1) {
    const maybePort = val.slice(firstColon + 1).trim();
    if (/^\d+$/.test(maybePort)) {
      const p = Number(maybePort);
      if (Number.isInteger(p) && p > 0 && p <= 65535) {
        return { host: val.slice(0, firstColon).trim(), port: p };
      }
    }
  }

  return { host: val };
}

function buildRemoteSafeLocation(
  scheme: 'postgresql' | 'mysql' | 'odbc',
  hostOrDsn: string,
  port?: number,
  database?: string,
): string {
  const hostPart = hostOrDsn.includes(':') && !hostOrDsn.startsWith('[')
    ? `[${hostOrDsn}]`
    : hostOrDsn;
  const portPart = port ? `:${port}` : '';
  const dbPart = database ? `/${database.replace(/^\/+/, '')}` : '';
  return `${scheme}://${hostPart}${portPart}${dbPart}`;
}

function parseConnectionInfo(connectionString: string): ParsedConnectionInfo {
  if (typeof connectionString !== 'string' || !connectionString.trim()) {
    return {
      driverKind: 'sqlite',
      safeLocation: 'sqlite',
      hasCredentials: false,
    };
  }

  const trimmed = connectionString.trim();
  const uriSchemeMatch = /^(postgresql|postgres|mysql|mariadb|sqlite):\/\//i.exec(trimmed);

  if (uriSchemeMatch) {
    const scheme = uriSchemeMatch[1].toLowerCase();
    let host: string | undefined;
    let port: number | undefined;
    let database: string | undefined;
    let hasCredentials = false;

    try {
      const parsed = new URL(trimmed);
      hasCredentials = Boolean(parsed.username || parsed.password);
      const rawHost = parsed.hostname ? safeDecodeUriComponent(parsed.hostname).replace(/^\[|\]$/g, '') : '';
      if (rawHost) host = rawHost;
      if (parsed.port && /^\d+$/.test(parsed.port)) {
        const p = Number(parsed.port);
        if (Number.isInteger(p) && p > 0 && p <= 65535) port = p;
      }
      const rawPath = parsed.pathname.replace(/^\/+/, '');
      if (rawPath) {
        database = safeDecodeUriComponent(rawPath);
      }
    } catch {
      const afterScheme = trimmed.slice(uriSchemeMatch[0].length);
      const qIdx = afterScheme.indexOf('?');
      const withoutQuery = qIdx >= 0 ? afterScheme.slice(0, qIdx) : afterScheme;
      const slashIdx = withoutQuery.indexOf('/');
      const authority = slashIdx >= 0 ? withoutQuery.slice(0, slashIdx) : withoutQuery;
      const pathPart = slashIdx >= 0 ? withoutQuery.slice(slashIdx + 1) : '';
      const atIdx = authority.lastIndexOf('@');
      if (atIdx >= 0) {
        hasCredentials = true;
      }
      const hostPortRaw = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
      const parsedHp = parseServerHostPort(safeDecodeUriComponent(hostPortRaw));
      host = parsedHp.host;
      port = parsedHp.port;
      if (pathPart) {
        database = safeDecodeUriComponent(pathPart);
      }
    }

    if (scheme === 'sqlite') {
      const fullPath = host && database ? `${host}/${database}` : database || host || '';
      const base = fullPath.split(/[\\/]/).at(-1)?.trim() || undefined;
      return {
        driverKind: 'sqlite',
        safeLocation: base ?? (database || 'sqlite'),
        ...(database ? { database } : {}),
        hasCredentials,
        ...(base ? { databaseFilename: base } : {}),
      };
    }

    const driverKind: KicadDblDriverKind =
      scheme === 'mysql' || scheme === 'mariadb' ? 'mysql' : 'postgres';
    const locScheme = driverKind === 'mysql' ? 'mysql' : 'postgresql';
    return {
      driverKind,
      safeLocation: buildRemoteSafeLocation(locScheme, host || 'localhost', port, database),
      ...(host ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(database ? { database } : {}),
      hasCredentials,
    };
  }

  const segments = splitOdbcSegments(trimmed);
  let driver = '';
  let host: string | undefined;
  let port: number | undefined;
  let serverPort: number | undefined;
  let database: string | undefined;
  let dataSourceOrDbq: string | undefined;
  let dsn: string | undefined;
  let hasCredentials = false;
  let bareCandidate: string | undefined;

  for (const seg of segments) {
    const eqIdx = seg.indexOf('=');
    if (eqIdx < 0) {
      if (!bareCandidate) bareCandidate = unwrapOdbcValue(seg);
      continue;
    }
    const key = seg.slice(0, eqIdx).trim().toLowerCase();
    const val = unwrapOdbcValue(seg.slice(eqIdx + 1));

    switch (key) {
      case 'driver':
        driver = val;
        break;
      case 'server':
      case 'host':
      case 'addr':
      case 'address': {
        const hp = parseServerHostPort(val);
        if (hp.host) host = hp.host;
        if (hp.port !== undefined) serverPort = hp.port;
        break;
      }
      case 'port':
        if (/^\d+$/.test(val)) {
          const p = Number(val);
          if (Number.isInteger(p) && p > 0 && p <= 65535) {
            port = p;
          }
        }
        break;
      case 'database':
      case 'db':
        if (val) database = val;
        break;
      case 'data source':
      case 'dbq':
        if (val) {
          dataSourceOrDbq = val;
          if (!database) database = val;
        }
        break;
      case 'uid':
      case 'user':
      case 'username':
      case 'user id':
        if (val.length > 0) hasCredentials = true;
        break;
      case 'pwd':
      case 'password':
        if (val.length > 0) hasCredentials = true;
        break;
      case 'dsn':
        if (val) dsn = val;
        break;
      default:
        break;
    }
  }

  if (port === undefined && serverPort !== undefined) {
    port = serverPort;
  }

  const isPostgres =
    /postgres|psql|\bpg\b/i.test(driver) ||
    (Boolean(host) && (port === 5432 || port === 54320 || /postgres/i.test(driver)));
  const isMysql = /mysql|mariadb/i.test(driver);
  const sqliteFileRegex = /\.(?:sqlite|db|sqlite3)$/i;
  const isSqlite =
    /sqlite/i.test(driver) ||
    (!host &&
      !dsn &&
      (Boolean(dataSourceOrDbq) ||
        sqliteFileRegex.test(database || '') ||
        sqliteFileRegex.test(bareCandidate || '') ||
        trimmed === ''));

  if (isPostgres) {
    return {
      driverKind: 'postgres',
      safeLocation: buildRemoteSafeLocation('postgresql', host || 'localhost', port, database),
      ...(host ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(database ? { database } : {}),
      hasCredentials,
    };
  }

  if (isMysql) {
    return {
      driverKind: 'mysql',
      safeLocation: buildRemoteSafeLocation('mysql', host || 'localhost', port, database),
      ...(host ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(database ? { database } : {}),
      hasCredentials,
    };
  }

  if (isSqlite) {
    const rawPath = (dataSourceOrDbq ?? database ?? bareCandidate ?? '').trim();
    const base = rawPath ? rawPath.split(/[\\/]/).at(-1)?.trim() || undefined : undefined;
    return {
      driverKind: 'sqlite',
      safeLocation: base ?? (database || 'sqlite'),
      ...(database ? { database } : {}),
      hasCredentials,
      ...(base ? { databaseFilename: base } : {}),
    };
  }

  return {
    driverKind: 'odbc_other',
    safeLocation: buildRemoteSafeLocation('odbc', host || dsn || 'odbc', port, database),
    ...(host ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(database ? { database } : {}),
    hasCredentials,
  };
}

export function extractDatabaseFilename(connectionString: string): string | null {
  if (typeof connectionString !== 'string' || !connectionString.trim()) {
    return null;
  }
  const info = parseConnectionInfo(connectionString);
  if (info.driverKind !== 'sqlite') {
    return null;
  }
  return info.databaseFilename ?? null;
}

export function quoteSqlIdent(ident: string): string {
  if (typeof ident !== 'string' || ident.trim().length === 0) {
    throw new Error('SQLite identifier must be a non-empty string.');
  }
  if (ident.includes('\0')) {
    throw new Error('SQLite identifier must not contain NUL bytes.');
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

export function parseKicadDblConfig(text: string): ParsedKicadDblConfig {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('Invalid .kicad_dbl file: content is empty.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Invalid .kicad_dbl JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error('Invalid .kicad_dbl file: root JSON value must be an object.');
  }

  const name =
    typeof parsed.name === 'string' && parsed.name.trim()
      ? parsed.name.trim()
      : 'Database Library';
  const description = typeof parsed.description === 'string' ? parsed.description.trim() : '';

  const sourceObj = isPlainObject(parsed.source) ? parsed.source : {};
  const connectionString =
    typeof sourceObj.connection_string === 'string'
      ? sourceObj.connection_string.trim()
      : typeof parsed.connection_string === 'string'
        ? parsed.connection_string.trim()
        : '';

  const connInfo = parseConnectionInfo(connectionString);
  const databaseFilename =
    connInfo.driverKind === 'sqlite' ? connInfo.databaseFilename : undefined;
  const expectedDbFilename =
    connInfo.driverKind === 'sqlite' ? (databaseFilename ?? null) : null;

  const rawLibraries = Array.isArray(parsed.libraries) ? parsed.libraries : [];
  const libraries: KicadDblLibrarySpec[] = [];

  for (const rawLib of rawLibraries) {
    if (!isPlainObject(rawLib)) continue;
    const libName =
      typeof rawLib.name === 'string' && rawLib.name.trim()
        ? rawLib.name.trim()
        : typeof rawLib.table === 'string' && rawLib.table.trim()
          ? rawLib.table.trim()
          : '';
    if (!libName) continue;

    const table =
      typeof rawLib.table === 'string' && rawLib.table.trim()
        ? rawLib.table.trim()
        : libName;
    const key =
      typeof rawLib.key === 'string' && rawLib.key.trim() ? rawLib.key.trim() : 'id';

    const symbols =
      typeof rawLib.symbols === 'string' && rawLib.symbols.trim()
        ? rawLib.symbols.trim()
        : typeof rawLib.symbol === 'string' && rawLib.symbol.trim()
          ? rawLib.symbol.trim()
          : undefined;

    const footprints =
      typeof rawLib.footprints === 'string' && rawLib.footprints.trim()
        ? rawLib.footprints.trim()
        : typeof rawLib.footprint === 'string' && rawLib.footprint.trim()
          ? rawLib.footprint.trim()
          : undefined;

    const fields: KicadDblFieldSpec[] = [];
    if (Array.isArray(rawLib.fields)) {
      for (const rawField of rawLib.fields) {
        if (typeof rawField === 'string' && rawField.trim()) {
          const col = rawField.trim();
          fields.push({ column: col, name: col });
        } else if (isPlainObject(rawField)) {
          const column =
            typeof rawField.column === 'string' && rawField.column.trim()
              ? rawField.column.trim()
              : '';
          if (!column) continue;
          const fieldName =
            typeof rawField.name === 'string' && rawField.name.trim()
              ? rawField.name.trim()
              : column;
          const spec: KicadDblFieldSpec = { column, name: fieldName };
          if (typeof rawField.visible_on_add === 'boolean') {
            spec.visibleOnAdd = rawField.visible_on_add;
          }
          if (typeof rawField.visible_in_chooser === 'boolean') {
            spec.visibleInChooser = rawField.visible_in_chooser;
          }
          fields.push(spec);
        }
      }
    }

    const properties: Record<string, string> = {};
    if (isPlainObject(rawLib.properties)) {
      for (const [propKey, propCol] of Object.entries(rawLib.properties)) {
        if (!UNSAFE_KEYS.has(propKey) && typeof propCol === 'string' && propCol.trim()) {
          setSafeField(properties, propKey, propCol.trim());
        }
      }
    }

    libraries.push({
      name: libName,
      table,
      key,
      ...(symbols ? { symbols } : {}),
      ...(footprints ? { footprints } : {}),
      fields,
      properties,
    });
  }

  const tableNames: string[] = [];
  const seenTables = new Set<string>();
  for (const lib of libraries) {
    if (!seenTables.has(lib.table)) {
      seenTables.add(lib.table);
      tableNames.push(lib.table);
    }
  }

  return {
    name,
    description,
    connectionString,
    driverKind: connInfo.driverKind,
    safeLocation: connInfo.safeLocation,
    ...(connInfo.host ? { host: connInfo.host } : {}),
    ...(connInfo.port !== undefined ? { port: connInfo.port } : {}),
    ...(connInfo.database ? { database: connInfo.database } : {}),
    hasCredentials: connInfo.hasCredentials,
    tableNames,
    expectedDbFilename,
    ...(databaseFilename ? { databaseFilename } : {}),
    libraries,
  };
}

function getRowLookupFromRecord(
  row: Record<string, unknown>,
): { exact: Map<string, string>; lower: Map<string, string> } {
  const exact = new Map<string, string>();
  const lower = new Map<string, string>();
  for (const [col, rawVal] of Object.entries(row)) {
    if (!col || UNSAFE_KEYS.has(col)) continue;
    const val = dblValueToString(rawVal);
    exact.set(col, val);
    const lc = col.toLowerCase();
    if (!lower.has(lc)) {
      lower.set(lc, val);
    }
  }
  return { exact, lower };
}

function getRowLookup(
  columns: string[],
  row: SqlValue[],
): { exact: Map<string, string>; lower: Map<string, string> } {
  const exact = new Map<string, string>();
  const lower = new Map<string, string>();
  for (let i = 0; i < columns.length; i += 1) {
    const col = columns[i];
    if (!col || UNSAFE_KEYS.has(col)) continue;
    const val = sqlValueToString(row[i]);
    exact.set(col, val);
    const lc = col.toLowerCase();
    if (!lower.has(lc)) {
      lower.set(lc, val);
    }
  }
  return { exact, lower };
}

function lookupColumnValue(
  lookup: { exact: Map<string, string>; lower: Map<string, string> },
  columnName: string | undefined,
): string | undefined {
  if (!columnName) return undefined;
  const direct = lookup.exact.get(columnName);
  if (direct !== undefined) return direct;
  return lookup.lower.get(columnName.toLowerCase());
}

const PROPERTY_LABEL_MAP: Record<string, string> = {
  description: 'Description',
  footprint_filters: 'Footprint Filters',
  keywords: 'Keywords',
  exclude_from_bom: 'Exclude from BOM',
  exclude_from_board: 'Exclude from Board',
  exclude_from_sim: 'Exclude from Simulation',
};

export function mapKicadDblTableRows(params: MapKicadDblRowsParams): IndexedLibraryEntry[] {
  const entries: IndexedLibraryEntry[] = [];
  const { library, tableName, rows } = params;
  const libraryName = library.name || params.fallbackLibraryName || params.sourceName;
  const idPrefix = params.idPrefix ?? 'DBL';
  const includeLibInId = params.includeLibraryNameInId ?? idPrefix === 'DBL';

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
    const row = rows[rowIdx];
    const lookup = getRowLookupFromRecord(row);
    const keyVal =
      lookupColumnValue(lookup, library.key)?.trim() ||
      lookupColumnValue(lookup, 'Part Number')?.trim() ||
      lookupColumnValue(lookup, 'MPN')?.trim() ||
      lookupColumnValue(lookup, 'Name')?.trim() ||
      lookupColumnValue(lookup, 'Value')?.trim() ||
      `Part_${rowIdx + 1}`;

    const symbolLibId = lookupColumnValue(lookup, library.symbols)?.trim() || undefined;
    const footprintLibId = lookupColumnValue(lookup, library.footprints)?.trim() || undefined;

    const fields: Record<string, string> = {};

    for (const fieldSpec of library.fields) {
      const val = lookupColumnValue(lookup, fieldSpec.column);
      if (val !== undefined) {
        setSafeField(fields, fieldSpec.name, val);
      }
    }

    for (const [propKey, propCol] of Object.entries(library.properties)) {
      const val = lookupColumnValue(lookup, propCol);
      if (val !== undefined) {
        const label = PROPERTY_LABEL_MAP[propKey] ?? propKey;
        if (fields[label] === undefined) {
          setSafeField(fields, label, val);
        }
      }
    }

    if (fields.Description === undefined) {
      const fallbackDesc =
        lookupColumnValue(lookup, 'Description') ?? lookupColumnValue(lookup, 'descr');
      if (fallbackDesc !== undefined) {
        setSafeField(fields, 'Description', fallbackDesc);
      }
    }
    if (fields.Value === undefined) {
      const fallbackVal = lookupColumnValue(lookup, 'Value')?.trim();
      setSafeField(fields, 'Value', fallbackVal || keyVal);
    }
    if (footprintLibId && fields.Footprint === undefined) {
      setSafeField(fields, 'Footprint', footprintLibId);
    }
    if (symbolLibId && fields.Symbol === undefined) {
      setSafeField(fields, 'Symbol', symbolLibId);
    }
    setSafeField(fields, 'Library', libraryName);
    setSafeField(fields, 'Scope', params.scope === 'project' ? 'Project' : 'Global');

    const refPrefix = inferDblRefPrefix(fields, symbolLibId);
    const libId = `${libraryName}:${keyVal}`;
    const idLibSegment = params.idLibraryName ?? library.name;
    const entryId = includeLibInId
      ? `${idPrefix}:${params.sourceId}:${idLibSegment}:${tableName}:${rowIdx}:${keyVal}`
      : `${idPrefix}:${params.sourceId}:${tableName}:${rowIdx}:${keyVal}`;

    entries.push({
      id: entryId,
      sourceId: params.sourceId,
      sourceName: params.sourceName,
      scope: params.scope,
      itemKind: 'part',
      name: keyVal,
      libraryName,
      libId,
      refPrefix,
      ...(symbolLibId ? { symbolLibId } : {}),
      ...(footprintLibId ? { footprintLibId } : {}),
      fields,
      ...(params.path ? { path: params.path } : {}),
    });
  }

  return entries;
}

export async function queryKicadDblDatabase(
  dbBytes: Uint8Array,
  dblConfig: ParsedKicadDblConfig,
  params: SqliteQueryParams,
): Promise<IndexedLibraryEntry[]> {
  const SQL = await loadSqlJs();
  const db = new SQL.Database(dbBytes);
  const entries: IndexedLibraryEntry[] = [];

  try {
    const tablesRes = db.exec(
      "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const availableTables = new Map<string, string>();
    if (tablesRes.length > 0) {
      for (const row of tablesRes[0].values) {
        const tblName = sqlValueToString(row[0]).trim();
        if (tblName) {
          availableTables.set(tblName.toLowerCase(), tblName);
        }
      }
    }

    for (const lib of dblConfig.libraries) {
      const actualTable = availableTables.get(lib.table.toLowerCase());
      if (!actualTable) {
        continue;
      }

      const queryRes = db.exec(`SELECT * FROM ${quoteSqlIdent(actualTable)}`);
      if (queryRes.length === 0) {
        continue;
      }

      const { columns, values } = queryRes[0];
      const rows: Record<string, unknown>[] = [];
      for (let r = 0; r < values.length; r += 1) {
        const rowVals = values[r];
        const rowObj: Record<string, unknown> = Object.create(null);
        for (let c = 0; c < columns.length; c += 1) {
          const col = columns[c];
          if (!col || UNSAFE_KEYS.has(col)) continue;
          if (!(col in rowObj)) {
            rowObj[col] = rowVals[c];
          }
        }
        rows.push(rowObj);
      }

      const mapped = mapKicadDblTableRows({
        library: lib,
        tableName: actualTable,
        rows,
        sourceId: params.sourceId,
        sourceName: params.sourceName,
        scope: params.scope,
        fallbackLibraryName: dblConfig.name,
        path: params.path,
        idPrefix: 'SQLite',
        includeLibraryNameInId: false,
      });
      entries.push(...mapped);
    }
  } finally {
    db.close();
  }

  return entries;
}

function findMatchingColumn(columns: string[], candidates: readonly string[]): string | undefined {
  const lowerMap = new Map<string, string>();
  for (const col of columns) {
    lowerMap.set(col.toLowerCase(), col);
  }
  for (const cand of candidates) {
    const exact = lowerMap.get(cand);
    if (exact) return exact;
  }
  for (const cand of candidates) {
    for (const col of columns) {
      if (col.toLowerCase().includes(cand)) {
        return col;
      }
    }
  }
  return undefined;
}

export async function autoDiscoverSqliteDatabase(
  dbBytes: Uint8Array,
  params: SqliteQueryParams,
): Promise<IndexedLibraryEntry[]> {
  const SQL = await loadSqlJs();
  const db = new SQL.Database(dbBytes);
  const entries: IndexedLibraryEntry[] = [];

  try {
    const tablesRes = db.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    if (tablesRes.length === 0) {
      return entries;
    }

    for (const tableRow of tablesRes[0].values) {
      const tableName = sqlValueToString(tableRow[0]).trim();
      if (!tableName) continue;

      const infoRes = db.exec(`PRAGMA table_info(${quoteSqlIdent(tableName)})`);
      const columns: string[] = [];
      if (infoRes.length > 0) {
        const nameColIdx = infoRes[0].columns.indexOf('name');
        const colIdx = nameColIdx >= 0 ? nameColIdx : 1;
        for (const infoRow of infoRes[0].values) {
          const colName = sqlValueToString(infoRow[colIdx]).trim();
          if (colName && !UNSAFE_KEYS.has(colName)) {
            columns.push(colName);
          }
        }
      }

      const queryRes = db.exec(`SELECT * FROM ${quoteSqlIdent(tableName)}`);
      if (queryRes.length === 0 || queryRes[0].values.length === 0) {
        continue;
      }

      const resCols = queryRes[0].columns.length > 0 ? queryRes[0].columns : columns;
      const keyCol = findMatchingColumn(resCols, [
        'part_number',
        'partnumber',
        'mpn',
        'name',
        'part',
        'component',
        'title',
        'key',
        'sku',
        'code',
        'part_id',
        'id',
      ]);
      const symbolCol = findMatchingColumn(resCols, [
        'symbollibid',
        'symbol_id',
        'symbols',
        'symbol',
        'kicad_symbol',
        'sym',
      ]);
      const footprintCol = findMatchingColumn(resCols, [
        'footprintlibid',
        'footprint_id',
        'footprints',
        'footprint',
        'kicad_footprint',
        'package',
      ]);
      const descCol = findMatchingColumn(resCols, [
        'description',
        'descr',
        'desc',
        'comment',
        'summary',
      ]);
      const valueCol = findMatchingColumn(resCols, ['value', 'val', 'rating']);

      for (let rowIdx = 0; rowIdx < queryRes[0].values.length; rowIdx += 1) {
        const row = queryRes[0].values[rowIdx];
        const lookup = getRowLookup(resCols, row);
        const fields: Record<string, string> = {};

        for (let c = 0; c < resCols.length; c += 1) {
          const colName = resCols[c];
          if (!colName || UNSAFE_KEYS.has(colName)) continue;
          setSafeField(fields, colName, sqlValueToString(row[c]));
        }

        const partName =
          lookupColumnValue(lookup, keyCol)?.trim() ||
          lookupColumnValue(lookup, valueCol)?.trim() ||
          `${tableName}_${rowIdx + 1}`;

        const symbolLibId = lookupColumnValue(lookup, symbolCol)?.trim() || undefined;
        const footprintLibId = lookupColumnValue(lookup, footprintCol)?.trim() || undefined;
        const description = lookupColumnValue(lookup, descCol)?.trim();
        const value = lookupColumnValue(lookup, valueCol)?.trim();

        if (description !== undefined && fields.Description === undefined) {
          setSafeField(fields, 'Description', description);
        }
        if (fields.Value === undefined) {
          setSafeField(fields, 'Value', value || partName);
        }
        if (footprintLibId && fields.Footprint === undefined) {
          setSafeField(fields, 'Footprint', footprintLibId);
        }
        setSafeField(fields, 'Library', tableName);
        setSafeField(fields, 'Scope', params.scope === 'project' ? 'Project' : 'Global');

        const refPrefix = inferDblRefPrefix(fields, symbolLibId);
        const libId = `${tableName}:${partName}`;

        entries.push({
          id: `SQLite:${params.sourceId}:${tableName}:${rowIdx}:${partName}`,
          sourceId: params.sourceId,
          sourceName: params.sourceName,
          scope: params.scope,
          itemKind: 'part',
          name: partName,
          libraryName: tableName,
          libId,
          refPrefix,
          ...(symbolLibId ? { symbolLibId } : {}),
          ...(footprintLibId ? { footprintLibId } : {}),
          fields,
          ...(params.path ? { path: params.path } : {}),
        });
      }
    }
  } finally {
    db.close();
  }

  return entries;
}
