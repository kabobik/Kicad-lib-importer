/// <reference path="./sql-js.d.ts" />
import initSqlJs, { type SqlJsStatic, type SqlValue } from 'sql.js';
import sqlWasmAssetUrl from 'sql.js/dist/sql-wasm.wasm?url';
import type { LibrarySourceScope } from '@kicad-web-gui/protocol';
import type { IndexedLibraryEntry } from './base-libraries.js';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const utf8Decoder = new TextDecoder();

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
  databaseFilename?: string;
  libraries: KicadDblLibrarySpec[];
}

export interface SqliteQueryParams {
  sourceId: string;
  sourceName: string;
  scope: LibrarySourceScope;
  path?: string;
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

export function extractDatabaseFilename(connectionString: string): string | null {
  if (typeof connectionString !== 'string' || !connectionString.trim()) {
    return null;
  }
  const trimmed = connectionString.trim();
  const match = /(?:^|;)\s*(?:Database|Data Source|DBQ)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;]+))/i.exec(
    trimmed,
  );
  const rawPath = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  if (rawPath) {
    const base = rawPath.split(/[\\/]/).at(-1)?.trim() ?? '';
    return base || null;
  }
  if (/\.(?:sqlite|db|sqlite3)$/i.test(trimmed) && !trimmed.includes('=')) {
    const base = trimmed.split(/[\\/]/).at(-1)?.trim() ?? '';
    return base || null;
  }
  return null;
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

  const databaseFilename = extractDatabaseFilename(connectionString) ?? undefined;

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

  return {
    name,
    description,
    connectionString,
    ...(databaseFilename ? { databaseFilename } : {}),
    libraries,
  };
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
      const libraryName = lib.name || dblConfig.name || params.sourceName;

      for (let rowIdx = 0; rowIdx < values.length; rowIdx += 1) {
        const lookup = getRowLookup(columns, values[rowIdx]);
        const keyVal =
          lookupColumnValue(lookup, lib.key)?.trim() ||
          lookupColumnValue(lookup, 'Part Number')?.trim() ||
          lookupColumnValue(lookup, 'MPN')?.trim() ||
          lookupColumnValue(lookup, 'Name')?.trim() ||
          lookupColumnValue(lookup, 'Value')?.trim() ||
          `Part_${rowIdx + 1}`;

        const symbolLibId = lookupColumnValue(lookup, lib.symbols)?.trim() || undefined;
        const footprintLibId = lookupColumnValue(lookup, lib.footprints)?.trim() || undefined;

        const fields: Record<string, string> = {};

        for (const fieldSpec of lib.fields) {
          const val = lookupColumnValue(lookup, fieldSpec.column);
          if (val !== undefined) {
            setSafeField(fields, fieldSpec.name, val);
          }
        }

        for (const [propKey, propCol] of Object.entries(lib.properties)) {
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

        const refPrefix = inferRefPrefix(fields, symbolLibId);
        const libId = `${libraryName}:${keyVal}`;

        entries.push({
          id: `SQLite:${params.sourceId}:${actualTable}:${rowIdx}:${keyVal}`,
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

        const refPrefix = inferRefPrefix(fields, symbolLibId);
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
