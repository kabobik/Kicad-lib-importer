import { unzipSync } from 'fflate';
import type {
  BaseLibraryResolver,
  KiCadLibraryPayload,
  LibraryFieldDef,
  LibraryHttpSourceInput,
  LibraryImportSummary,
  LibraryManagerService,
  LibraryProvider,
  LibraryRecord,
  LibrarySourceConfig,
  LibrarySourceFormat,
  LibrarySourceKind,
  LibrarySourceScope,
  LibrarySourceStatus,
} from '@kicad-web-gui/protocol';
import {
  MAX_WORKSPACE_BYTES,
  createBudget,
  extractLibSymbolsFromKiCadSch,
  parseKiCadLegacyLib,
  parseKiCadLibTable,
  parseKiCadMod,
  parseKiCadSymLibrary,
  renderFootprintSvgPreview,
  renderSymbolSvgPreview,
  resolveProjectUri,
  type KiCadLibTableEntry,
  type ParsedKiCadSymbol,
} from '@kicad-web-gui/core';
import { StandardLibraryProvider } from './libraries.js';
import {
  autoDiscoverSqliteDatabase,
  parseKicadDblConfig,
  queryKicadDblDatabase,
  type ParsedKicadDblConfig,
} from './sqlite-dbl-engine.js';
import { DblBridgeError, queryRemoteDblViaBridge } from './dbl-bridge-client.js';
import {
  fetchHttpLibraryCatalog,
  parseKicadHttplibConfig,
  validateHttpLibraryUrl,
} from './http-library-client.js';

export const LIBRARY_CACHE_DB_NAME = 'kicad-web-gui-libraries';
export const LIBRARY_CACHE_DB_VERSION = 2;
export const LIBRARY_SOURCES_STORE = 'sources';
export const LIBRARY_ENTRIES_STORE = 'entries';
export const LIBRARY_SEXPRS_STORE = 'sexprs';
export const LIBRARY_HANDLES_STORE = 'handles';
export const LIBRARY_BLOBS_STORE = 'blobs';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();

const SUPPORTED_FORMATS_LIST =
  '.kicad_sym, .lib, .kicad_mod, .zip, .kicad_dbl, .sqlite, .db, .sqlite3, .kicad_httplib, sym-lib-table, fp-lib-table';

export interface FsLibFileLike {
  readonly name: string;
  readonly size?: number;
  readonly webkitRelativePath?: string;
  text?: () => Promise<string>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}

export interface FsLibFileHandleLike {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<FsLibFileLike>;
  queryPermission?(descriptor?: {
    mode?: 'read' | 'readwrite';
  }): Promise<'granted' | 'denied' | 'prompt'>;
  requestPermission?(descriptor?: {
    mode?: 'read' | 'readwrite';
  }): Promise<'granted' | 'denied' | 'prompt'>;
}

export interface FsLibDirectoryHandleLike {
  readonly kind: 'directory';
  readonly name: string;
  entries?: () => AsyncIterableIterator<[string, FsLibDirectoryHandleLike | FsLibFileHandleLike]>;
  values?: () => AsyncIterableIterator<FsLibDirectoryHandleLike | FsLibFileHandleLike>;
  queryPermission?(descriptor?: {
    mode?: 'read' | 'readwrite';
  }): Promise<'granted' | 'denied' | 'prompt'>;
  requestPermission?(descriptor?: {
    mode?: 'read' | 'readwrite';
  }): Promise<'granted' | 'denied' | 'prompt'>;
}

export type StoredLibraryHandle = FsLibDirectoryHandleLike | FsLibFileHandleLike;

export interface StoredHandleWrapper {
  handle: StoredLibraryHandle;
  relPath?: string;
}

export type StoredHandleRecord = StoredLibraryHandle | StoredHandleWrapper;

type DirectoryPickerFn = (options?: {
  mode?: 'read' | 'readwrite';
}) => Promise<FsLibDirectoryHandleLike>;

type OpenFilePickerFn = (options?: {
  multiple?: boolean;
}) => Promise<FsLibFileHandleLike[]>;

export interface IndexedLibraryEntry {
  id: string;
  sourceId: string;
  sourceName: string;
  scope: LibrarySourceScope;
  itemKind: 'symbol' | 'footprint' | 'part';
  name: string;
  libraryName: string;
  libId: string;
  refPrefix: string;
  symbolLibId?: string;
  footprintLibId?: string;
  fields: Record<string, string>;
  sexprKey?: string;
  path?: string;
}

interface StoredSexprRecord {
  key: string;
  sourceId: string;
  sexpr: string;
}

interface StoredHttpAuthBlob {
  url: string;
  token?: string;
  authScheme?: 'Token' | 'Bearer';
}

export interface BaseLibraryRegistryOptions {
  cache?: IndexedDbLibraryCache;
  standardProvider?: StandardLibraryProvider;
  getProjectFiles?: () => ReadonlyMap<string, Uint8Array> | undefined;
  dblBridgeUrl?: string;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  throw err;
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

function cloneFields(fields: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!UNSAFE_KEYS.has(k) && typeof v === 'string') {
      setSafeField(out, k, v);
    }
  }
  return out;
}

function cloneSourceConfig(src: LibrarySourceConfig): LibrarySourceConfig {
  return { ...src };
}

function cloneEntry(entry: IndexedLibraryEntry): IndexedLibraryEntry {
  return {
    ...entry,
    fields: cloneFields(entry.fields),
  };
}

function cloneImportSummary(summary: LibraryImportSummary): LibraryImportSummary {
  return {
    addedSources: summary.addedSources.map(cloneSourceConfig),
    totalSources: summary.totalSources,
    totalItems: summary.totalItems,
    countsByKind: { ...summary.countsByKind },
    warnings: [...summary.warnings],
    skippedFiles: [...summary.skippedFiles],
    timestamp: summary.timestamp,
  };
}

export function buildLibrarySexprCacheKey(
  sourceId: string,
  itemKind: 'symbol' | 'footprint' | 'part',
  libId: string,
): string {
  return `${sourceId}::${itemKind}::${libId}`;
}

function makeGlobalSourceId(kind: LibrarySourceKind, name: string): string {
  const slug =
    name
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^[._-]+|[._-]+$/g, '')
      .slice(0, 48) || 'library';
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `global:${kind}:${slug}:${rand}`;
}

function makeProjectSourceId(kind: LibrarySourceKind, name: string, location: string): string {
  return `project:${kind}:${name}:${location}`;
}

function basenameOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function dirnameOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(0, idx + 1) : '';
}

function stripExt(name: string, extRegex: RegExp): string {
  return name.replace(extRegex, '') || name;
}

async function readFileBytes(file: FsLibFileLike): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer());
  }
  if (typeof file.text === 'function') {
    return utf8Encoder.encode(await file.text());
  }
  throw new Error(`Cannot read file "${file.name}": missing arrayBuffer() and text().`);
}

function normalizeFileArray(filesInput: FileList | ReadonlyArray<FsLibFileLike>): FsLibFileLike[] {
  return Array.isArray(filesInput)
    ? (filesInput as ReadonlyArray<FsLibFileLike>).slice()
    : Array.from(filesInput as ArrayLike<FsLibFileLike>);
}

function shouldSkipPathSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return true;
  if (segment === '__MACOSX' || segment === '.git' || segment === 'node_modules') return true;
  if (segment.startsWith('.')) return true;
  if (/^~.*\.lck$/i.test(segment)) return true;
  return false;
}

function extractPrettyLibName(relPath: string, fallbackLibName: string): string {
  const segments = relPath.split('/').filter(Boolean);
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    if (/\.pretty$/i.test(segments[i])) {
      return stripExt(segments[i], /\.pretty$/i);
    }
  }
  if (/\.pretty$/i.test(fallbackLibName)) {
    return stripExt(fallbackLibName, /\.pretty$/i);
  }
  if (segments.length >= 2) {
    return segments[segments.length - 2];
  }
  return fallbackLibName || 'Local';
}

function isSymFilename(name: string): boolean {
  return /\.kicad_sym$/i.test(name);
}

function isLegacyLibFilename(name: string): boolean {
  return /\.lib$/i.test(name);
}

function isModFilename(name: string): boolean {
  return /\.kicad_mod$/i.test(name);
}

function isDblFilename(name: string): boolean {
  return /\.kicad_dbl$/i.test(name);
}

function isSqliteFilename(name: string): boolean {
  return /\.(?:sqlite|db|sqlite3)$/i.test(name);
}

function isHttplibFilename(name: string): boolean {
  return /\.kicad_httplib$/i.test(name);
}

function isZipFilename(name: string): boolean {
  return /\.zip$/i.test(name);
}

function isLibraryTableFilename(name: string): boolean {
  const base = basenameOf(name).toLowerCase();
  return base === 'sym-lib-table' || base === 'fp-lib-table';
}

function isSupportedLibraryFilename(name: string): boolean {
  return (
    isSymFilename(name) ||
    isLegacyLibFilename(name) ||
    isModFilename(name) ||
    isDblFilename(name) ||
    isSqliteFilename(name) ||
    isHttplibFilename(name)
  );
}

function assertSafeArchivePath(rawPath: string): void {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('Invalid archive entry path: path must be non-empty.');
  }
  if (rawPath.startsWith('/')) {
    throw new Error(`Unsafe archive entry path "${rawPath}": leading slash is not allowed.`);
  }
  if (/[\\\x00-\x1f]/.test(rawPath)) {
    throw new Error(`Unsafe archive entry path "${rawPath}": backslash or control characters are not allowed.`);
  }
  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (segment === '..' || UNSAFE_KEYS.has(segment)) {
      throw new Error(`Unsafe archive entry path "${rawPath}": traversal or forbidden segment "${segment}".`);
    }
  }
}

function extractLibraryZip(
  zipBytes: Uint8Array,
): { filesMap: Map<string, Uint8Array>; skippedFiles: string[] } {
  if (zipBytes.byteLength > MAX_WORKSPACE_BYTES) {
    throw new Error(`Archive exceeds the ${MAX_WORKSPACE_BYTES} byte workspace limit.`);
  }

  const headerBudget = createBudget();
  const seen = new Set<string>();
  const skippedFiles: string[] = [];

  const rawEntries = unzipSync(zipBytes, {
    filter: (entry) => {
      if (entry.name.endsWith('/')) return false;
      assertSafeArchivePath(entry.name);
      const segments = entry.name.split('/');
      if (segments.some(shouldSkipPathSegment)) {
        return false;
      }
      if (!isSupportedLibraryFilename(entry.name) && !isLibraryTableFilename(entry.name)) {
        skippedFiles.push(entry.name);
        return false;
      }
      if (seen.has(entry.name)) {
        throw new Error(`Duplicate path in archive: ${entry.name}`);
      }
      seen.add(entry.name);
      headerBudget(entry.originalSize);
      return true;
    },
  });

  const safeMapObj: Record<string, Uint8Array> = Object.assign(Object.create(null), rawEntries);
  const actualBudget = createBudget();
  const filesMap = new Map<string, Uint8Array>();

  for (const key of Object.keys(safeMapObj)) {
    assertSafeArchivePath(key);
    const bytes = safeMapObj[key];
    actualBudget(bytes.byteLength);
    filesMap.set(key, new Uint8Array(bytes));
  }

  return { filesMap, skippedFiles };
}

function isStoredHandleWrapper(record: StoredHandleRecord): record is StoredHandleWrapper {
  return (
    typeof record === 'object' &&
    record !== null &&
    'handle' in record &&
    typeof (record as StoredHandleWrapper).handle === 'object' &&
    (record as StoredHandleWrapper).handle !== null
  );
}

function unwrapStoredHandle(
  record: StoredHandleRecord | null,
): { handle: StoredLibraryHandle; relPath?: string } | null {
  if (!record) return null;
  if (isStoredHandleWrapper(record)) {
    return {
      handle: record.handle,
      ...(record.relPath ? { relPath: record.relPath } : {}),
    };
  }
  return { handle: record };
}

function parseStoredHttpAuth(raw: unknown): StoredHttpAuthBlob | null {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && typeof (parsed as { url?: unknown }).url === 'string') {
        const obj = parsed as { url: string; token?: unknown; authScheme?: unknown };
        return {
          url: obj.url,
          ...(typeof obj.token === 'string' && obj.token ? { token: obj.token } : {}),
          authScheme: obj.authScheme === 'Bearer' ? 'Bearer' : 'Token',
        };
      }
    } catch {
      return null;
    }
  } else if (raw && typeof raw === 'object' && typeof (raw as { url?: unknown }).url === 'string') {
    const obj = raw as { url: string; token?: unknown; authScheme?: unknown };
    return {
      url: obj.url,
      ...(typeof obj.token === 'string' && obj.token ? { token: obj.token } : {}),
      authScheme: obj.authScheme === 'Bearer' ? 'Bearer' : 'Token',
    };
  }
  return null;
}

// ============================================================================
// 1. IndexedDbLibraryCache
// ============================================================================

export class IndexedDbLibraryCache {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private readonly memorySources = new Map<string, LibrarySourceConfig>();
  private readonly memoryEntries = new Map<string, IndexedLibraryEntry>();
  private readonly memorySexprs = new Map<string, StoredSexprRecord>();
  private readonly memoryHandles = new Map<string, StoredHandleRecord>();
  private readonly memoryBlobs = new Map<string, unknown>();

  private getIndexedDbFactory(): IDBFactory | null {
    try {
      const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      if (!factory || typeof factory.open !== 'function') {
        return null;
      }
      return factory;
    } catch {
      return null;
    }
  }

  private openDatabase(): Promise<IDBDatabase | null> {
    if (this.dbPromise) {
      return this.dbPromise;
    }

    const factory = this.getIndexedDbFactory();
    if (!factory) {
      return Promise.resolve(null);
    }

    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const request = factory.open(LIBRARY_CACHE_DB_NAME, LIBRARY_CACHE_DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          for (const storeName of [
            LIBRARY_SOURCES_STORE,
            LIBRARY_ENTRIES_STORE,
            LIBRARY_SEXPRS_STORE,
            LIBRARY_HANDLES_STORE,
            LIBRARY_BLOBS_STORE,
          ]) {
            if (!db.objectStoreNames.contains(storeName)) {
              db.createObjectStore(storeName);
            }
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            this.dbPromise = null;
          };
          db.onclose = () => {
            this.dbPromise = null;
          };
          resolve(db);
        };
        request.onerror = () => {
          this.dbPromise = null;
          resolve(null);
        };
        request.onblocked = () => {
          this.dbPromise = null;
          resolve(null);
        };
      } catch {
        this.dbPromise = null;
        resolve(null);
      }
    });

    return this.dbPromise;
  }

  private async runStoreRequest<T>(
    storeName: string,
    mode: IDBTransactionMode,
    op: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    const db = await this.openDatabase();
    if (!db) {
      return { ok: false };
    }
    return await new Promise<{ ok: true; value: T } | { ok: false }>((resolve) => {
      try {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = op(store);
        let resultValue: T | undefined = undefined;
        let hasResult = false;
        req.onsuccess = () => {
          resultValue = req.result;
          hasResult = true;
        };
        req.onerror = () => {
          resolve({ ok: false });
        };
        tx.oncomplete = () => {
          resolve({ ok: true, value: hasResult ? (resultValue as T) : (undefined as T) });
        };
        tx.onerror = () => {
          resolve({ ok: false });
        };
        tx.onabort = () => {
          resolve({ ok: false });
        };
      } catch {
        resolve({ ok: false });
      }
    });
  }

  private async runStoreTransaction(
    storeName: string,
    mode: IDBTransactionMode,
    fn: (store: IDBObjectStore) => void,
  ): Promise<boolean> {
    const db = await this.openDatabase();
    if (!db) {
      return false;
    }
    return await new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        fn(store);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  }

  private async readAllFromStore<T>(
    storeName: string,
  ): Promise<{ ok: true; items: Array<{ key: string; value: T }> } | { ok: false }> {
    const db = await this.openDatabase();
    if (!db) {
      return { ok: false };
    }
    return await new Promise<{ ok: true; items: Array<{ key: string; value: T }> } | { ok: false }>(
      (resolve) => {
        try {
          const tx = db.transaction(storeName, 'readonly');
          const store = tx.objectStore(storeName);
          const items: Array<{ key: string; value: T }> = [];

          if (typeof store.getAll === 'function' && typeof store.getAllKeys === 'function') {
            const keysReq = store.getAllKeys();
            const valsReq = store.getAll();
            let keys: IDBValidKey[] = [];
            let vals: unknown[] = [];
            keysReq.onsuccess = () => {
              keys = Array.isArray(keysReq.result) ? keysReq.result : [];
            };
            valsReq.onsuccess = () => {
              vals = Array.isArray(valsReq.result) ? valsReq.result : [];
            };
            tx.oncomplete = () => {
              const len = Math.min(keys.length, vals.length);
              for (let i = 0; i < len; i += 1) {
                items.push({ key: String(keys[i]), value: vals[i] as T });
              }
              resolve({ ok: true, items });
            };
          } else if (typeof store.openCursor === 'function') {
            const cursorReq = store.openCursor();
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result;
              if (cursor) {
                items.push({ key: String(cursor.key), value: cursor.value as T });
                cursor.continue();
              }
            };
            tx.oncomplete = () => resolve({ ok: true, items });
          } else {
            resolve({ ok: false });
          }

          tx.onerror = () => resolve({ ok: false });
          tx.onabort = () => resolve({ ok: false });
        } catch {
          resolve({ ok: false });
        }
      },
    );
  }

  private async deleteBySourceIdInStore(storeName: string, sourceId: string): Promise<boolean> {
    const existing = await this.readAllFromStore<{ sourceId?: string }>(storeName);
    if (!existing.ok) {
      return false;
    }
    const keysToDelete = existing.items
      .filter(
        (item) =>
          item.key === sourceId ||
          item.key.startsWith(`${sourceId}::`) ||
          (item.value && typeof item.value === 'object' && item.value.sourceId === sourceId),
      )
      .map((item) => item.key);
    if (keysToDelete.length === 0) {
      return true;
    }
    return await this.runStoreTransaction(storeName, 'readwrite', (store) => {
      for (const k of keysToDelete) {
        store.delete(k);
      }
    });
  }

  async getSources(): Promise<LibrarySourceConfig[]> {
    const res = await this.readAllFromStore<LibrarySourceConfig>(LIBRARY_SOURCES_STORE);
    if (!res.ok) {
      return Array.from(this.memorySources.values()).map(cloneSourceConfig);
    }
    return res.items.map((item) => cloneSourceConfig(item.value));
  }

  async putSource(src: LibrarySourceConfig): Promise<void> {
    const copy = cloneSourceConfig(src);
    this.memorySources.set(copy.id, copy);
    await this.runStoreRequest(LIBRARY_SOURCES_STORE, 'readwrite', (store) =>
      store.put(copy, copy.id),
    );
  }

  async deleteSource(sourceId: string): Promise<void> {
    this.memorySources.delete(sourceId);
    await this.runStoreRequest(LIBRARY_SOURCES_STORE, 'readwrite', (store) =>
      store.delete(sourceId),
    );
  }

  async getEntries(sourceId?: string): Promise<IndexedLibraryEntry[]> {
    const res = await this.readAllFromStore<IndexedLibraryEntry>(LIBRARY_ENTRIES_STORE);
    const list = res.ok
      ? res.items.map((item) => cloneEntry(item.value))
      : Array.from(this.memoryEntries.values()).map(cloneEntry);
    if (sourceId !== undefined) {
      return list.filter((e) => e.sourceId === sourceId);
    }
    return list;
  }

  async replaceEntriesForSource(sourceId: string, entries: IndexedLibraryEntry[]): Promise<void> {
    for (const [key, entry] of this.memoryEntries) {
      if (entry.sourceId === sourceId || key.startsWith(`${sourceId}::`)) {
        this.memoryEntries.delete(key);
      }
    }
    const prepared: Array<{ key: string; value: IndexedLibraryEntry }> = entries.map((entry, idx) => {
      const cloned = cloneEntry(entry);
      const key = `${sourceId}::${cloned.itemKind}::${cloned.id || idx}`;
      this.memoryEntries.set(key, cloned);
      return { key, value: cloned };
    });

    const existing = await this.readAllFromStore<IndexedLibraryEntry>(LIBRARY_ENTRIES_STORE);
    if (!existing.ok) {
      return;
    }
    const keysToDelete = existing.items
      .filter((item) => item.key.startsWith(`${sourceId}::`) || item.value?.sourceId === sourceId)
      .map((item) => item.key);

    await this.runStoreTransaction(LIBRARY_ENTRIES_STORE, 'readwrite', (store) => {
      for (const k of keysToDelete) {
        store.delete(k);
      }
      for (const item of prepared) {
        store.put(item.value, item.key);
      }
    });
  }

  async deleteEntriesForSource(sourceId: string): Promise<void> {
    for (const [key, entry] of this.memoryEntries) {
      if (entry.sourceId === sourceId || key.startsWith(`${sourceId}::`)) {
        this.memoryEntries.delete(key);
      }
    }
    await this.deleteBySourceIdInStore(LIBRARY_ENTRIES_STORE, sourceId);
  }

  async getSexpr(key: string): Promise<string | null> {
    const res = await this.runStoreRequest<unknown>(LIBRARY_SEXPRS_STORE, 'readonly', (store) =>
      store.get(key),
    );
    if (!res.ok) {
      return this.memorySexprs.get(key)?.sexpr ?? null;
    }
    if (typeof res.value === 'string') {
      return res.value;
    }
    if (
      res.value &&
      typeof res.value === 'object' &&
      'sexpr' in res.value &&
      typeof (res.value as { sexpr?: unknown }).sexpr === 'string'
    ) {
      return (res.value as { sexpr: string }).sexpr;
    }
    return this.memorySexprs.get(key)?.sexpr ?? null;
  }

  async getAllSexprs(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const res = await this.readAllFromStore<StoredSexprRecord | string>(LIBRARY_SEXPRS_STORE);
    if (!res.ok) {
      for (const [key, rec] of this.memorySexprs) {
        out.set(key, rec.sexpr);
      }
      return out;
    }
    for (const item of res.items) {
      if (typeof item.value === 'string') {
        out.set(item.key, item.value);
      } else if (item.value && typeof item.value.sexpr === 'string') {
        out.set(item.key, item.value.sexpr);
      }
    }
    return out;
  }

  async putSexprs(items: Array<{ key: string; sourceId: string; sexpr: string }>): Promise<void> {
    if (items.length === 0) return;
    for (const item of items) {
      this.memorySexprs.set(item.key, {
        key: item.key,
        sourceId: item.sourceId,
        sexpr: item.sexpr,
      });
    }
    await this.runStoreTransaction(LIBRARY_SEXPRS_STORE, 'readwrite', (store) => {
      for (const item of items) {
        store.put({ key: item.key, sourceId: item.sourceId, sexpr: item.sexpr }, item.key);
      }
    });
  }

  async deleteSexprsForSource(sourceId: string): Promise<void> {
    for (const [key, rec] of this.memorySexprs) {
      if (rec.sourceId === sourceId || key.startsWith(`${sourceId}::`)) {
        this.memorySexprs.delete(key);
      }
    }
    await this.deleteBySourceIdInStore(LIBRARY_SEXPRS_STORE, sourceId);
  }

  async getHandle(sourceId: string): Promise<StoredHandleRecord | null> {
    try {
      const res = await this.runStoreRequest<unknown>(LIBRARY_HANDLES_STORE, 'readonly', (store) =>
        store.get(sourceId),
      );
      if (res.ok && res.value !== undefined && res.value !== null) {
        return res.value as StoredHandleRecord;
      }
    } catch {
      // Fallback to in-memory handles map
    }
    return this.memoryHandles.get(sourceId) ?? null;
  }

  async putHandle(sourceId: string, handle: StoredHandleRecord): Promise<void> {
    this.memoryHandles.set(sourceId, handle);
    try {
      await this.runStoreRequest(LIBRARY_HANDLES_STORE, 'readwrite', (store) =>
        store.put(handle, sourceId),
      );
    } catch {
      // DataCloneError or IDB error on mock handles: in-memory fallback already populated
    }
  }

  async deleteHandle(sourceId: string): Promise<void> {
    this.memoryHandles.delete(sourceId);
    try {
      await this.runStoreRequest(LIBRARY_HANDLES_STORE, 'readwrite', (store) =>
        store.delete(sourceId),
      );
    } catch {
      // Ignore IDB delete failures
    }
  }

  async getBlob<T = unknown>(key: string): Promise<T | null> {
    try {
      const res = await this.runStoreRequest<unknown>(LIBRARY_BLOBS_STORE, 'readonly', (store) =>
        store.get(key),
      );
      if (res.ok && res.value !== undefined && res.value !== null) {
        return res.value as T;
      }
    } catch {
      // Fallback to in-memory blobs map
    }
    const mem = this.memoryBlobs.get(key);
    return mem !== undefined ? (mem as T) : null;
  }

  async putBlob(key: string, value: unknown): Promise<void> {
    const storedVal =
      value instanceof Uint8Array
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
        : value;
    this.memoryBlobs.set(key, storedVal);
    try {
      await this.runStoreRequest(LIBRARY_BLOBS_STORE, 'readwrite', (store) =>
        store.put(storedVal, key),
      );
    } catch {
      // In-memory fallback already populated
    }
  }

  async deleteBlobsForSource(sourceId: string): Promise<void> {
    for (const key of Array.from(this.memoryBlobs.keys())) {
      if (key === sourceId || key.startsWith(`${sourceId}::`)) {
        this.memoryBlobs.delete(key);
      }
    }
    await this.deleteBySourceIdInStore(LIBRARY_BLOBS_STORE, sourceId);
  }

  async clear(): Promise<void> {
    this.memorySources.clear();
    this.memoryEntries.clear();
    this.memorySexprs.clear();
    this.memoryHandles.clear();
    this.memoryBlobs.clear();
    for (const storeName of [
      LIBRARY_SOURCES_STORE,
      LIBRARY_ENTRIES_STORE,
      LIBRARY_SEXPRS_STORE,
      LIBRARY_HANDLES_STORE,
      LIBRARY_BLOBS_STORE,
    ]) {
      await this.runStoreTransaction(storeName, 'readwrite', (store) => {
        store.clear();
      });
    }
  }
}

// ============================================================================
// 2. Indexing Helpers (.kicad_sym, .lib, .kicad_sch, .kicad_mod)
// ============================================================================

function buildSymbolEntriesFromParsed(params: {
  parsedSymbols: ParsedKiCadSymbol[];
  sourceId: string;
  sourceName: string;
  scope: LibrarySourceScope;
  libraryName: string;
  path: string;
  idPrefix: string;
  embeddedMode?: boolean;
}): {
  entries: IndexedLibraryEntry[];
  sexprs: Array<{ key: string; sourceId: string; sexpr: string }>;
} {
  const entries: IndexedLibraryEntry[] = [];
  const sexprs: Array<{ key: string; sourceId: string; sexpr: string }> = [];
  const seenIds = new Set<string>();

  for (const sym of params.parsedSymbols) {
    let entryName = sym.name;
    let entryLibName = params.libraryName;
    let libId = `${params.libraryName}:${sym.name}`;

    if (params.embeddedMode && sym.name.includes(':')) {
      const colonIdx = sym.name.indexOf(':');
      entryLibName = sym.name.slice(0, colonIdx).trim() || params.libraryName;
      entryName = sym.name.slice(colonIdx + 1).trim() || sym.name;
      libId = sym.name;
    }

    const entryId =
      params.scope === 'project'
        ? `${params.idPrefix}:${libId}`
        : `${params.idPrefix}:${params.sourceId}:${libId}`;
    if (seenIds.has(entryId)) continue;
    seenIds.add(entryId);

    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(sym.properties)) {
      setSafeField(fields, k, v);
    }
    if (!fields.Description && fields.ki_description) {
      setSafeField(fields, 'Description', fields.ki_description);
    }
    if (!fields.Value) {
      setSafeField(fields, 'Value', entryName);
    }
    setSafeField(fields, 'Library', entryLibName);
    setSafeField(fields, 'Scope', params.scope === 'project' ? 'Project' : 'Global');

    const footprintProp = fields.Footprint?.trim() || undefined;
    const sexprKey = buildLibrarySexprCacheKey(params.sourceId, 'symbol', libId);

    entries.push({
      id: entryId,
      sourceId: params.sourceId,
      sourceName: params.sourceName,
      scope: params.scope,
      itemKind: 'symbol',
      name: entryName,
      libraryName: entryLibName,
      libId,
      refPrefix: sym.refPrefix || 'U',
      symbolLibId: libId,
      ...(footprintProp ? { footprintLibId: footprintProp } : {}),
      fields,
      sexprKey,
      path: params.path,
    });

    sexprs.push({
      key: sexprKey,
      sourceId: params.sourceId,
      sexpr: sym.wrappedLibSexpr,
    });
  }

  return { entries, sexprs };
}

function indexSymFileContent(params: {
  sourceId: string;
  sourceName: string;
  scope: LibrarySourceScope;
  libraryName: string;
  path: string;
  text: string;
}): {
  entries: IndexedLibraryEntry[];
  sexprs: Array<{ key: string; sourceId: string; sexpr: string }>;
} {
  return buildSymbolEntriesFromParsed({
    parsedSymbols: parseKiCadSymLibrary(params.text),
    sourceId: params.sourceId,
    sourceName: params.sourceName,
    scope: params.scope,
    libraryName: params.libraryName,
    path: params.path,
    idPrefix: params.scope === 'project' ? 'ProjectSym' : 'GlobalSym',
  });
}

function indexLegacyLibFileContent(params: {
  sourceId: string;
  sourceName: string;
  scope: LibrarySourceScope;
  libraryName: string;
  path: string;
  text: string;
}): {
  entries: IndexedLibraryEntry[];
  sexprs: Array<{ key: string; sourceId: string; sexpr: string }>;
} {
  return buildSymbolEntriesFromParsed({
    parsedSymbols: parseKiCadLegacyLib(params.text, params.libraryName),
    sourceId: params.sourceId,
    sourceName: params.sourceName,
    scope: params.scope,
    libraryName: params.libraryName,
    path: params.path,
    idPrefix: params.scope === 'project' ? 'ProjectLegacySym' : 'GlobalLegacySym',
  });
}

function indexEmbeddedSchFileContent(params: {
  sourceId: string;
  sourceName: string;
  libraryName: string;
  path: string;
  text: string;
}): {
  entries: IndexedLibraryEntry[];
  sexprs: Array<{ key: string; sourceId: string; sexpr: string }>;
} {
  return buildSymbolEntriesFromParsed({
    parsedSymbols: extractLibSymbolsFromKiCadSch(params.text),
    sourceId: params.sourceId,
    sourceName: params.sourceName,
    scope: 'project',
    libraryName: params.libraryName,
    path: params.path,
    idPrefix: `ProjectEmbed:${params.path}`,
    embeddedMode: true,
  });
}

function indexModFileContent(params: {
  sourceId: string;
  sourceName: string;
  scope: LibrarySourceScope;
  libraryName: string;
  path: string;
  text: string;
}): {
  entries: IndexedLibraryEntry[];
  sexprs: Array<{ key: string; sourceId: string; sexpr: string }>;
} {
  const fileStem = stripExt(basenameOf(params.path), /\.kicad_mod$/i);
  const parsed = parseKiCadMod(params.text, params.libraryName);
  const rawName = parsed?.name?.trim() || fileStem;
  const fpName = rawName.includes(':')
    ? rawName.split(':').at(-1)?.trim() || fileStem
    : rawName;
  const libId = `${params.libraryName}:${fpName}`;
  const entryId =
    params.scope === 'project'
      ? `ProjectFP:${libId}`
      : `GlobalFP:${params.sourceId}:${libId}`;

  const fields: Record<string, string> = {};
  if (parsed) {
    for (const [k, v] of Object.entries(parsed.properties)) {
      setSafeField(fields, k, v);
    }
  } else {
    setSafeField(fields, 'Description', '');
    setSafeField(fields, 'Tags', '');
    setSafeField(fields, 'Mount', 'other');
    setSafeField(fields, 'Pads', '0');
  }
  setSafeField(fields, 'Library', params.libraryName);
  setSafeField(fields, 'Footprint', libId);
  setSafeField(fields, 'Scope', params.scope === 'project' ? 'Project' : 'Global');

  const sexprKey = buildLibrarySexprCacheKey(params.sourceId, 'footprint', libId);
  const sexpr = parsed?.sexpr ?? params.text;

  return {
    entries: [
      {
        id: entryId,
        sourceId: params.sourceId,
        sourceName: params.sourceName,
        scope: params.scope,
        itemKind: 'footprint',
        name: fpName,
        libraryName: params.libraryName,
        libId,
        refPrefix: 'U',
        footprintLibId: libId,
        fields,
        sexprKey,
        path: params.path,
      },
    ],
    sexprs: [
      {
        key: sexprKey,
        sourceId: params.sourceId,
        sexpr,
      },
    ],
  };
}

// ============================================================================
// 3. BaseLibraryRegistry (BaseLibraryResolver + LibraryManagerService)
// ============================================================================

export class BaseLibraryRegistry implements BaseLibraryResolver, LibraryManagerService {
  private readonly cache: IndexedDbLibraryCache;
  private readonly standardProvider: StandardLibraryProvider;
  private readonly listeners = new Set<() => void>();

  private projectSources: LibrarySourceConfig[] = [];
  private projectEntries: IndexedLibraryEntry[] = [];
  private readonly projectSexprs = new Map<string, string>();

  private globalSources: LibrarySourceConfig[] = [];
  private readonly globalEntriesBySource = new Map<string, IndexedLibraryEntry[]>();
  private readonly globalSexprs = new Map<string, string>();

  private lastImportSummary: LibraryImportSummary | null = null;
  private dblBridgeUrl?: string;

  constructor(options?: BaseLibraryRegistryOptions) {
    this.cache = options?.cache ?? new IndexedDbLibraryCache();
    this.standardProvider = options?.standardProvider ?? new StandardLibraryProvider();
    this.dblBridgeUrl = options?.dblBridgeUrl;
    if (options?.getProjectFiles) {
      this.syncProjectFiles(options.getProjectFiles());
    }
  }

  setDblBridgeUrl(url?: string): void {
    this.dblBridgeUrl = url;
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSources(): LibrarySourceConfig[] {
    return [
      ...this.projectSources.map(cloneSourceConfig),
      ...this.globalSources.map(cloneSourceConfig),
    ];
  }

  getGlobalSources(): LibrarySourceConfig[] {
    return this.globalSources.map(cloneSourceConfig);
  }

  getLastImportSummary(): LibraryImportSummary | null {
    return this.lastImportSummary ? cloneImportSummary(this.lastImportSummary) : null;
  }

  clearLastImportSummary(): void {
    this.lastImportSummary = null;
    this.notify();
  }

  private recordImportSummary(
    addedSources: LibrarySourceConfig[],
    warnings: string[],
    skippedFiles: string[],
  ): void {
    const countsByKind: Partial<Record<LibrarySourceKind, number>> = {};
    let totalItems = 0;
    for (const src of addedSources) {
      countsByKind[src.kind] = (countsByKind[src.kind] ?? 0) + 1;
      totalItems += src.itemCount ?? 0;
    }
    this.lastImportSummary = {
      addedSources: addedSources.map(cloneSourceConfig),
      totalSources: addedSources.length,
      totalItems,
      countsByKind,
      warnings: [...warnings],
      skippedFiles: [...skippedFiles],
      timestamp: new Date().toISOString(),
    };
  }

  getIndexedEntries(): IndexedLibraryEntry[] {
    const enabledGlobalIds = new Set(
      this.globalSources.filter((s) => s.enabled).map((s) => s.id),
    );
    const out: IndexedLibraryEntry[] = [];
    for (const entry of this.projectEntries) {
      out.push(cloneEntry(entry));
    }
    for (const src of this.globalSources) {
      if (!enabledGlobalIds.has(src.id)) continue;
      const list = this.globalEntriesBySource.get(src.id);
      if (list) {
        for (const entry of list) {
          out.push(cloneEntry(entry));
        }
      }
    }
    return out;
  }

  getSexprForEntrySync(entry: IndexedLibraryEntry): string | undefined {
    if (!entry.sexprKey) return undefined;
    if (entry.scope === 'project') {
      return this.projectSexprs.get(entry.sexprKey);
    }
    return this.globalSexprs.get(entry.sexprKey);
  }

  async getSexprForEntry(entry: IndexedLibraryEntry): Promise<string | null> {
    if (!entry.sexprKey) return null;
    if (entry.scope === 'project') {
      return this.projectSexprs.get(entry.sexprKey) ?? null;
    }
    const mem = this.globalSexprs.get(entry.sexprKey);
    if (mem !== undefined) return mem;
    const cached = await this.cache.getSexpr(entry.sexprKey);
    if (cached !== null) {
      this.globalSexprs.set(entry.sexprKey, cached);
    }
    return cached;
  }

  // --------------------------------------------------------------------------
  // Project VFS Sync
  // --------------------------------------------------------------------------

  syncProjectFiles(files?: ReadonlyMap<string, Uint8Array>): void {
    this.projectSources = [];
    this.projectEntries = [];
    this.projectSexprs.clear();

    if (!files || files.size === 0) {
      this.notify();
      return;
    }

    const nowIso = new Date().toISOString();
    const allPaths = Array.from(files.keys()).sort((a, b) => a.localeCompare(b));
    const manifests = allPaths.filter((p) => /\.kicad_pro$/i.test(p));
    const defaultProjectDir = manifests.length === 1 ? dirnameOf(manifests[0]) : '';

    const mappedSymNicknames = new Map<string, string[]>();
    const disabledSymPaths = new Set<string>();
    const mappedFpNicknames = new Map<string, string[]>();
    const disabledFpDirs = new Set<string>();

    const hasDirContent = (dirPath: string): boolean => {
      if (files.has(dirPath)) return true;
      const prefix = `${dirPath}/`;
      return allPaths.some((p) => p.startsWith(prefix));
    };

    const collectTableMappings = (
      tablePath: string,
      expectedKind: 'sym' | 'fp',
      projectDir: string,
      visited: Set<string>,
    ): void => {
      if (visited.has(tablePath)) return;
      visited.add(tablePath);
      const bytes = files.get(tablePath);
      if (!bytes) return;
      const tableDir = dirnameOf(tablePath);
      const entries = parseKiCadLibTable(utf8Decoder.decode(bytes));

      for (const entry of entries) {
        const isTableInclude = entry.type === 'Table';
        const resolved = resolveProjectUri(
          isTableInclude ? tableDir : projectDir || tableDir,
          entry.uri,
          projectDir || tableDir,
        );
        if (isTableInclude && resolved && files.has(resolved)) {
          collectTableMappings(resolved, expectedKind, projectDir, visited);
          continue;
        }

        const existsLocally =
          resolved !== null &&
          (expectedKind === 'sym' ? files.has(resolved) : hasDirContent(resolved));

        if (!resolved || !existsLocally) {
          const kind: LibrarySourceKind = expectedKind === 'sym' ? 'kicad_sym' : 'kicad_pretty';
          const format: LibrarySourceFormat =
            expectedKind === 'sym' ? 'sym_lib_table' : 'fp_lib_table';
          const enabled = !entry.disabled;
          this.projectSources.push({
            id: makeProjectSourceId(kind, entry.name, entry.uri || resolved || entry.name),
            name: entry.name,
            kind,
            format,
            scope: 'project',
            enabled,
            location: entry.uri,
            ...(entry.descr ? { description: entry.descr } : {}),
            itemCount: 0,
            updatedAt: nowIso,
            status: enabled ? 'missing_local' : 'disabled',
            readonly: true,
          });
          continue;
        }

        if (entry.disabled) {
          if (expectedKind === 'sym') {
            disabledSymPaths.add(resolved);
            const isLegacy = isLegacyLibFilename(resolved);
            this.projectSources.push({
              id: makeProjectSourceId(isLegacy ? 'kicad_lib' : 'kicad_sym', entry.name, resolved),
              name: entry.name,
              kind: isLegacy ? 'kicad_lib' : 'kicad_sym',
              format: isLegacy ? 'kicad_lib' : 'kicad_sym',
              scope: 'project',
              enabled: false,
              location: resolved,
              ...(entry.descr ? { description: entry.descr } : {}),
              itemCount: 0,
              updatedAt: nowIso,
              status: 'disabled',
              readonly: true,
            });
          } else {
            disabledFpDirs.add(resolved);
            this.projectSources.push({
              id: makeProjectSourceId('kicad_pretty', entry.name, resolved),
              name: entry.name,
              kind: 'kicad_pretty',
              format: 'kicad_pretty',
              scope: 'project',
              enabled: false,
              location: resolved,
              ...(entry.descr ? { description: entry.descr } : {}),
              itemCount: 0,
              updatedAt: nowIso,
              status: 'disabled',
              readonly: true,
            });
          }
          continue;
        }

        if (expectedKind === 'sym') {
          const list = mappedSymNicknames.get(resolved) ?? [];
          if (!list.includes(entry.name)) list.push(entry.name);
          mappedSymNicknames.set(resolved, list);
        } else {
          const list = mappedFpNicknames.get(resolved) ?? [];
          if (!list.includes(entry.name)) list.push(entry.name);
          mappedFpNicknames.set(resolved, list);
        }
      }
    };

    for (const p of allPaths) {
      if (p.split('/').some((seg) => seg === '.git')) continue;
      const base = basenameOf(p).toLowerCase();
      if (base === 'sym-lib-table') {
        const projDir = defaultProjectDir || dirnameOf(p);
        collectTableMappings(p, 'sym', projDir, new Set());
      } else if (base === 'fp-lib-table') {
        const projDir = defaultProjectDir || dirnameOf(p);
        collectTableMappings(p, 'fp', projDir, new Set());
      }
    }

    // 1. Index .kicad_sym and legacy .lib files
    for (const p of allPaths) {
      if (p.split('/').some((seg) => seg === '.git' || /^~.*\.lck$/i.test(seg))) continue;
      const isSym = isSymFilename(p);
      const isLegacy = isLegacyLibFilename(p);
      if (!isSym && !isLegacy) continue;
      if (disabledSymPaths.has(p)) continue;

      const bytes = files.get(p);
      if (!bytes) continue;
      const text = utf8Decoder.decode(bytes);
      const fallbackLibName = stripExt(basenameOf(p), isSym ? /\.kicad_sym$/i : /\.lib$/i);
      const nicknames = mappedSymNicknames.get(p) ?? [fallbackLibName];

      for (const libName of nicknames) {
        const kind: LibrarySourceKind = isSym ? 'kicad_sym' : 'kicad_lib';
        const format: LibrarySourceFormat = isSym ? 'kicad_sym' : 'kicad_lib';
        const sourceId = makeProjectSourceId(kind, libName, p);
        const indexed = isSym
          ? indexSymFileContent({
              sourceId,
              sourceName: libName,
              scope: 'project',
              libraryName: libName,
              path: p,
              text,
            })
          : indexLegacyLibFileContent({
              sourceId,
              sourceName: libName,
              scope: 'project',
              libraryName: libName,
              path: p,
              text,
            });
        this.projectSources.push({
          id: sourceId,
          name: libName,
          kind,
          format,
          scope: 'project',
          enabled: true,
          location: p,
          itemCount: indexed.entries.length,
          updatedAt: nowIso,
          status: 'ready',
          readonly: true,
        });
        for (const entry of indexed.entries) {
          this.projectEntries.push(entry);
        }
        for (const item of indexed.sexprs) {
          this.projectSexprs.set(item.key, item.sexpr);
        }
      }
    }

    // 2. Index .pretty/*.kicad_mod and standalone .kicad_mod files
    const fpGroups = new Map<string, { dirPath: string; modPaths: string[] }>();
    const standaloneMods: string[] = [];

    for (const p of allPaths) {
      if (p.split('/').some((seg) => seg === '.git' || /^~.*\.lck$/i.test(seg))) continue;
      if (!isModFilename(p)) continue;

      const segments = p.split('/');
      let prettyDir: string | null = null;
      for (let i = segments.length - 2; i >= 0; i -= 1) {
        if (/\.pretty$/i.test(segments[i])) {
          prettyDir = segments.slice(0, i + 1).join('/');
          break;
        }
      }

      if (prettyDir) {
        if (disabledFpDirs.has(prettyDir)) continue;
        let group = fpGroups.get(prettyDir);
        if (!group) {
          group = { dirPath: prettyDir, modPaths: [] };
          fpGroups.set(prettyDir, group);
        }
        group.modPaths.push(p);
      } else {
        standaloneMods.push(p);
      }
    }

    for (const [prettyDir, group] of fpGroups) {
      const fallbackLibName = stripExt(basenameOf(prettyDir), /\.pretty$/i);
      const nicknames = mappedFpNicknames.get(prettyDir) ?? [fallbackLibName];

      for (const libName of nicknames) {
        const sourceId = makeProjectSourceId('kicad_pretty', libName, prettyDir);
        let itemCount = 0;
        for (const modPath of group.modPaths) {
          const bytes = files.get(modPath);
          if (!bytes) continue;
          const indexed = indexModFileContent({
            sourceId,
            sourceName: libName,
            scope: 'project',
            libraryName: libName,
            path: modPath,
            text: utf8Decoder.decode(bytes),
          });
          itemCount += indexed.entries.length;
          for (const entry of indexed.entries) {
            this.projectEntries.push(entry);
          }
          for (const item of indexed.sexprs) {
            this.projectSexprs.set(item.key, item.sexpr);
          }
        }
        this.projectSources.push({
          id: sourceId,
          name: libName,
          kind: 'kicad_pretty',
          format: 'kicad_pretty',
          scope: 'project',
          enabled: true,
          location: prettyDir,
          itemCount,
          updatedAt: nowIso,
          status: 'ready',
          readonly: true,
        });
      }
    }

    for (const modPath of standaloneMods) {
      const bytes = files.get(modPath);
      if (!bytes) continue;
      const fpStem = stripExt(basenameOf(modPath), /\.kicad_mod$/i);
      const parentDir = dirnameOf(modPath).replace(/\/+$/, '');
      const libName = parentDir ? basenameOf(parentDir) : 'Project';
      const sourceId = makeProjectSourceId('kicad_pretty', fpStem, modPath);
      const indexed = indexModFileContent({
        sourceId,
        sourceName: fpStem,
        scope: 'project',
        libraryName: libName,
        path: modPath,
        text: utf8Decoder.decode(bytes),
      });
      this.projectSources.push({
        id: sourceId,
        name: fpStem,
        kind: 'kicad_pretty',
        format: 'kicad_mod',
        scope: 'project',
        enabled: true,
        location: modPath,
        itemCount: indexed.entries.length,
        updatedAt: nowIso,
        status: 'ready',
        readonly: true,
      });
      for (const entry of indexed.entries) {
        this.projectEntries.push(entry);
      }
      for (const item of indexed.sexprs) {
        this.projectSexprs.set(item.key, item.sexpr);
      }
    }

    // 3. Scan .kicad_sch files for embedded (lib_symbols ...)
    for (const p of allPaths) {
      if (p.split('/').some((seg) => seg === '.git' || /^~.*\.lck$/i.test(seg))) continue;
      if (!/\.kicad_sch$/i.test(p)) continue;

      const bytes = files.get(p);
      if (!bytes) continue;
      const text = utf8Decoder.decode(bytes);
      const fileBase = basenameOf(p);
      const fallbackLibName = stripExt(fileBase, /\.kicad_sch$/i);
      const sourceName = `Embedded (${fileBase})`;
      const sourceId = makeProjectSourceId('kicad_sym', sourceName, p);

      const indexed = indexEmbeddedSchFileContent({
        sourceId,
        sourceName,
        libraryName: fallbackLibName,
        path: p,
        text,
      });

      if (indexed.entries.length === 0) continue;

      this.projectSources.push({
        id: sourceId,
        name: sourceName,
        kind: 'kicad_sym',
        format: 'kicad_sch_embedded',
        scope: 'project',
        enabled: true,
        location: p,
        itemCount: indexed.entries.length,
        updatedAt: nowIso,
        status: 'ready',
        readonly: true,
        embedded: true,
      });
      for (const entry of indexed.entries) {
        this.projectEntries.push(entry);
      }
      for (const item of indexed.sexprs) {
        this.projectSexprs.set(item.key, item.sexpr);
      }
    }

    this.notify();
  }

  // --------------------------------------------------------------------------
  // Global Hydration & Persistence
  // --------------------------------------------------------------------------

  private computeHydratedStatus(
    enabled: boolean,
    prevStatus: LibrarySourceStatus | undefined,
    entryCount: number,
  ): LibrarySourceStatus {
    if (!enabled) return 'disabled';
    if (prevStatus === 'needs_db') return 'needs_db';
    if (prevStatus === 'needs_bridge') return 'needs_bridge';
    if (prevStatus === 'missing_local') return 'missing_local';
    if (prevStatus === 'error') return 'error';
    if (prevStatus === 'needs_reconnect' && entryCount === 0) return 'needs_reconnect';
    return 'ready';
  }

  async hydrate(profileLibraries?: LibrarySourceConfig[]): Promise<LibrarySourceConfig[]> {
    const [cachedSources, cachedEntries, cachedSexprs] = await Promise.all([
      this.cache.getSources(),
      this.cache.getEntries(),
      this.cache.getAllSexprs(),
    ]);

    this.globalSources = [];
    this.globalEntriesBySource.clear();
    this.globalSexprs.clear();

    for (const [k, v] of cachedSexprs) {
      this.globalSexprs.set(k, v);
    }

    for (const entry of cachedEntries) {
      const list = this.globalEntriesBySource.get(entry.sourceId) ?? [];
      list.push(entry);
      this.globalEntriesBySource.set(entry.sourceId, list);
    }

    const cachedById = new Map<string, LibrarySourceConfig>();
    for (const src of cachedSources) {
      if (src.scope === 'global') {
        cachedById.set(src.id, cloneSourceConfig(src));
      }
    }

    const reconciledById = new Map<string, LibrarySourceConfig>();
    if (Array.isArray(profileLibraries)) {
      for (const profSrc of profileLibraries) {
        if (!profSrc || !profSrc.id || (profSrc.scope && profSrc.scope !== 'global')) {
          continue;
        }
        const cached = cachedById.get(profSrc.id);
        if (cached) {
          const entryCount =
            this.globalEntriesBySource.get(cached.id)?.length ?? cached.itemCount ?? 0;
          const nextStatus = this.computeHydratedStatus(
            Boolean(profSrc.enabled),
            cached.status,
            entryCount,
          );
          const merged: LibrarySourceConfig = {
            ...cached,
            name: profSrc.name || cached.name,
            enabled: Boolean(profSrc.enabled),
            itemCount: entryCount,
            status: nextStatus,
          };
          reconciledById.set(merged.id, merged);
          await this.cache.putSource(merged);
        } else {
          const preservedStatus: LibrarySourceStatus = !profSrc.enabled
            ? 'disabled'
            : profSrc.status === 'needs_db'
              ? 'needs_db'
              : profSrc.status === 'needs_bridge'
                ? 'needs_bridge'
                : profSrc.status === 'missing_local'
                  ? 'missing_local'
                  : 'needs_reconnect';
          const uncached: LibrarySourceConfig = {
            ...cloneSourceConfig(profSrc),
            scope: 'global',
            status: preservedStatus,
          };
          reconciledById.set(uncached.id, uncached);
        }
      }
    }

    // Preserve any cached global sources not present in profileLibraries
    for (const [id, cached] of cachedById) {
      if (!reconciledById.has(id)) {
        const entryCount =
          this.globalEntriesBySource.get(cached.id)?.length ?? cached.itemCount ?? 0;
        const status = this.computeHydratedStatus(cached.enabled, cached.status, entryCount);
        reconciledById.set(id, {
          ...cached,
          itemCount: entryCount,
          status,
        });
      }
    }

    this.globalSources = Array.from(reconciledById.values());
    this.notify();
    return this.getGlobalSources();
  }

  // --------------------------------------------------------------------------
  // Add / Index Global Sources
  // --------------------------------------------------------------------------

  async addFolderFromPicker(): Promise<LibrarySourceConfig[]> {
    if (typeof window === 'undefined') {
      throw new Error('File System Access API (showDirectoryPicker) is unavailable outside browser.');
    }
    const picker = (window as unknown as { showDirectoryPicker?: DirectoryPickerFn })
      .showDirectoryPicker;
    if (typeof picker !== 'function') {
      throw new Error('File System Access API (showDirectoryPicker) is not supported in this browser.');
    }

    const dirHandle = await picker({ mode: 'read' });
    return await this.addDirectoryHandle(dirHandle);
  }

  async addDirectoryHandle(dirHandle: unknown): Promise<LibrarySourceConfig[]> {
    const handle = dirHandle as FsLibDirectoryHandleLike | null | undefined;
    if (!handle || handle.kind !== 'directory') {
      throw new Error('Invalid directory handle provided.');
    }

    const filesMap = await this.readDirectoryHandleFiles(handle);
    if (filesMap.size === 0) {
      throw new Error(
        `No supported library files found in folder "${handle.name}". Supported formats: ${SUPPORTED_FORMATS_LIST}.`,
      );
    }

    const looseFiles = new Map<string, Uint8Array>();
    const zipEntries: Array<{ relPath: string; bytes: Uint8Array }> = [];
    for (const [relPath, bytes] of filesMap) {
      if (isZipFilename(relPath)) {
        zipEntries.push({ relPath, bytes });
      } else {
        looseFiles.set(relPath, bytes);
      }
    }

    const addedSources: LibrarySourceConfig[] = [];
    const warnings: string[] = [];
    const skippedFiles: string[] = [];

    if (looseFiles.size > 0) {
      const result = await this.indexAndStoreGlobalBatch({
        files: looseFiles,
        rootLabel: handle.name,
        dirHandle: handle,
      });
      addedSources.push(...result.addedSources);
      warnings.push(...result.warnings);
      skippedFiles.push(...result.skippedFiles);
    }

    for (const zip of zipEntries) {
      const extracted = extractLibraryZip(zip.bytes);
      skippedFiles.push(...extracted.skippedFiles);
      if (extracted.filesMap.size === 0) {
        warnings.push(`Archive "${zip.relPath}" contained no supported library files.`);
        continue;
      }
      const zipRoot = `${handle.name}/${stripExt(zip.relPath, /\.zip$/i)}`;
      const batch = await this.indexAndStoreGlobalBatch({
        files: extracted.filesMap,
        rootLabel: zipRoot,
      });
      addedSources.push(...batch.addedSources);
      warnings.push(...batch.warnings);
      skippedFiles.push(...batch.skippedFiles);
    }

    if (addedSources.length === 0) {
      throw new Error(
        `No supported library files found in folder "${handle.name}". Supported formats: ${SUPPORTED_FORMATS_LIST}.`,
      );
    }

    this.recordImportSummary(addedSources, warnings, skippedFiles);
    this.notify();
    return addedSources.map(cloneSourceConfig);
  }

  async addFilesFromPicker(): Promise<LibrarySourceConfig[]> {
    if (typeof window === 'undefined') {
      throw new Error('File System Access API (showOpenFilePicker) is unavailable outside browser.');
    }
    const picker = (window as unknown as { showOpenFilePicker?: OpenFilePickerFn })
      .showOpenFilePicker;
    if (typeof picker !== 'function') {
      throw new Error('File System Access API (showOpenFilePicker) is not supported in this browser.');
    }

    // Chromium rejects extensions containing underscores in showOpenFilePicker({ types }).
    // Call without `types` so users can pick any KiCad library format cleanly.
    const handles = await picker({ multiple: true });
    if (handles.length === 0) {
      return [];
    }

    const zipItems: Array<{ name: string; bytes: Uint8Array }> = [];
    const looseFiles = new Map<string, Uint8Array>();
    const fileHandles = new Map<string, FsLibFileHandleLike>();
    const skippedFiles: string[] = [];

    for (const handle of handles) {
      const file = await handle.getFile();
      if (isZipFilename(handle.name)) {
        const bytes = await readFileBytes(file);
        zipItems.push({ name: handle.name, bytes });
      } else if (isSupportedLibraryFilename(handle.name) || isLibraryTableFilename(handle.name)) {
        const bytes = await readFileBytes(file);
        looseFiles.set(handle.name, bytes);
        fileHandles.set(handle.name, handle);
      } else {
        skippedFiles.push(handle.name);
      }
    }

    if (zipItems.length === 0 && looseFiles.size === 0) {
      throw new Error(
        `Unsupported file(s) selected: ${skippedFiles.join(', ')}. Supported formats: ${SUPPORTED_FORMATS_LIST}.`,
      );
    }

    const addedSources: LibrarySourceConfig[] = [];
    const warnings: string[] = [];
    const allSkipped: string[] = [...skippedFiles];

    for (const zip of zipItems) {
      const extracted = extractLibraryZip(zip.bytes);
      allSkipped.push(...extracted.skippedFiles);
      if (extracted.filesMap.size === 0) {
        warnings.push(`Archive "${zip.name}" contained no supported library files.`);
        continue;
      }
      const batch = await this.indexAndStoreGlobalBatch({
        files: extracted.filesMap,
        rootLabel: stripExt(zip.name, /\.zip$/i),
      });
      addedSources.push(...batch.addedSources);
      warnings.push(...batch.warnings);
      allSkipped.push(...batch.skippedFiles);
    }

    if (looseFiles.size > 0) {
      const batch = await this.indexAndStoreGlobalBatch({
        files: looseFiles,
        fileHandles,
      });
      addedSources.push(...batch.addedSources);
      warnings.push(...batch.warnings);
      allSkipped.push(...batch.skippedFiles);
    }

    this.recordImportSummary(addedSources, warnings, allSkipped);
    if (addedSources.length > 0) {
      this.notify();
    }
    return addedSources.map(cloneSourceConfig);
  }

  async addFilesFromInput(
    filesInput: FileList | ReadonlyArray<FsLibFileLike>,
  ): Promise<LibrarySourceConfig[]> {
    const files = normalizeFileArray(filesInput);
    if (files.length === 0) {
      return [];
    }

    const folderBatches = new Map<string, Map<string, Uint8Array>>();
    const folderSkipped = new Map<string, string[]>();
    const zipItems: Array<{ name: string; bytes: Uint8Array }> = [];
    const looseFiles = new Map<string, Uint8Array>();
    const skippedFiles: string[] = [];

    for (const file of files) {
      const relRaw = (file.webkitRelativePath ?? '').replaceAll('\\', '/').trim();
      if (relRaw && relRaw.includes('/')) {
        const parts = relRaw.split('/').filter(Boolean);
        if (parts.length < 2) continue;
        const rootFolder = parts[0];
        const innerPath = parts.slice(1).join('/');
        if (parts.slice(1).some(shouldSkipPathSegment)) continue;

        if (!folderBatches.has(rootFolder)) {
          folderBatches.set(rootFolder, new Map<string, Uint8Array>());
          folderSkipped.set(rootFolder, []);
        }
        if (!isSupportedLibraryFilename(innerPath) && !isLibraryTableFilename(innerPath)) {
          folderSkipped.get(rootFolder)!.push(innerPath);
          continue;
        }
        const bytes = await readFileBytes(file);
        folderBatches.get(rootFolder)!.set(innerPath, bytes);
      } else if (isZipFilename(file.name)) {
        const bytes = await readFileBytes(file);
        zipItems.push({ name: file.name, bytes });
      } else if (isSupportedLibraryFilename(file.name) || isLibraryTableFilename(file.name)) {
        const bytes = await readFileBytes(file);
        looseFiles.set(file.name, bytes);
      } else {
        skippedFiles.push(file.name);
      }
    }

    if (folderBatches.size === 0 && zipItems.length === 0 && looseFiles.size === 0) {
      throw new Error(
        `Unsupported file(s) selected: ${skippedFiles.join(', ')}. Supported formats: ${SUPPORTED_FORMATS_LIST}.`,
      );
    }

    const addedSources: LibrarySourceConfig[] = [];
    const warnings: string[] = [];
    const allSkipped: string[] = [...skippedFiles];

    for (const [rootName, filesMap] of folderBatches) {
      allSkipped.push(...(folderSkipped.get(rootName) ?? []));
      if (filesMap.size === 0) {
        throw new Error(
          `No supported library files found in folder "${rootName}". Supported formats: ${SUPPORTED_FORMATS_LIST}.`,
        );
      }
      const batch = await this.indexAndStoreGlobalBatch({
        files: filesMap,
        rootLabel: rootName,
      });
      if (batch.addedSources.length === 0) {
        throw new Error(
          `No supported library files found in folder "${rootName}". Supported formats: ${SUPPORTED_FORMATS_LIST}.`,
        );
      }
      addedSources.push(...batch.addedSources);
      warnings.push(...batch.warnings);
      allSkipped.push(...batch.skippedFiles);
    }

    for (const zip of zipItems) {
      const extracted = extractLibraryZip(zip.bytes);
      allSkipped.push(...extracted.skippedFiles);
      if (extracted.filesMap.size === 0) {
        warnings.push(`Archive "${zip.name}" contained no supported library files.`);
        continue;
      }
      const batch = await this.indexAndStoreGlobalBatch({
        files: extracted.filesMap,
        rootLabel: stripExt(zip.name, /\.zip$/i),
      });
      addedSources.push(...batch.addedSources);
      warnings.push(...batch.warnings);
      allSkipped.push(...batch.skippedFiles);
    }

    if (looseFiles.size > 0) {
      const batch = await this.indexAndStoreGlobalBatch({
        files: looseFiles,
      });
      addedSources.push(...batch.addedSources);
      warnings.push(...batch.warnings);
      allSkipped.push(...batch.skippedFiles);
    }

    this.recordImportSummary(addedSources, warnings, allSkipped);
    if (addedSources.length > 0) {
      this.notify();
    }
    return addedSources.map(cloneSourceConfig);
  }

  async addSqliteFromInput(
    filesInput: FileList | ReadonlyArray<FsLibFileLike>,
    options?: { nickname?: string; attachToSourceId?: string },
  ): Promise<LibrarySourceConfig[]> {
    if (options?.attachToSourceId) {
      const attached = await this.attachSqliteToSource(options.attachToSourceId, filesInput);
      return attached ? [attached] : [];
    }

    const files = normalizeFileArray(filesInput);
    if (files.length === 0) {
      return [];
    }

    const filesMap = new Map<string, Uint8Array>();
    const skippedFiles: string[] = [];

    for (const file of files) {
      if (isDblFilename(file.name) || isSqliteFilename(file.name)) {
        filesMap.set(file.name, await readFileBytes(file));
      } else {
        skippedFiles.push(file.name);
      }
    }

    if (filesMap.size === 0) {
      throw new Error(
        'Please select a .kicad_dbl file and/or a SQLite database (.sqlite, .db, .sqlite3).',
      );
    }

    const batch = await this.indexAndStoreGlobalBatch({
      files: filesMap,
      overrideName: options?.nickname?.trim() || undefined,
    });

    this.recordImportSummary(batch.addedSources, batch.warnings, [
      ...skippedFiles,
      ...batch.skippedFiles,
    ]);
    if (batch.addedSources.length > 0) {
      this.notify();
    }
    return batch.addedSources.map(cloneSourceConfig);
  }

  async attachSqliteToSource(
    sourceId: string,
    filesInput: FileList | ReadonlyArray<FsLibFileLike>,
  ): Promise<LibrarySourceConfig | null> {
    const idx = this.globalSources.findIndex((s) => s.id === sourceId);
    if (idx < 0) {
      return null;
    }
    const current = this.globalSources[idx];
    if (
      current.format === 'postgres_dbl' ||
      current.format === 'mysql_dbl' ||
      current.format === 'odbc_dbl'
    ) {
      throw new Error(
        `Cannot attach a local .sqlite file to remote database library "${current.name}" (${current.format}). Re-index via DB bridge instead.`,
      );
    }

    const files = normalizeFileArray(filesInput);
    const sqliteFile = files.find((f) => isSqliteFilename(f.name));
    if (!sqliteFile) {
      throw new Error(
        'Please select a SQLite database file (.sqlite, .db, .sqlite3) to attach.',
      );
    }

    const rawDbl = await this.cache.getBlob<unknown>(`${sourceId}::dbl`);
    const dblText = typeof rawDbl === 'string' ? rawDbl : null;
    let parsedDblConfig: ParsedKicadDblConfig | null = null;
    if (dblText) {
      parsedDblConfig = parseKicadDblConfig(dblText);
      if (parsedDblConfig.driverKind !== 'sqlite') {
        throw new Error(
          `Cannot attach a local .sqlite file to remote database library "${current.name}" (${parsedDblConfig.driverKind}). Re-index via DB bridge instead.`,
        );
      }
    }

    const sqliteBytes = await readFileBytes(sqliteFile);
    await this.cache.putBlob(`${sourceId}::sqlite`, sqliteBytes);

    let entries: IndexedLibraryEntry[];
    let nextFormat: LibrarySourceFormat = current.format ?? 'sqlite_dbl';
    if (parsedDblConfig) {
      entries = await queryKicadDblDatabase(sqliteBytes, parsedDblConfig, {
        sourceId,
        sourceName: current.name,
        scope: 'global',
        path: current.location ?? sqliteFile.name,
      });
      nextFormat = 'sqlite_dbl';
    } else {
      entries = await autoDiscoverSqliteDatabase(sqliteBytes, {
        sourceId,
        sourceName: current.name,
        scope: 'global',
        path: current.location ?? sqliteFile.name,
      });
      nextFormat = 'sqlite_auto';
    }

    const updated: LibrarySourceConfig = {
      ...current,
      format: nextFormat,
      itemCount: entries.length,
      status: current.enabled ? 'ready' : 'disabled',
      error: undefined,
      updatedAt: new Date().toISOString(),
      location: current.location
        ? current.location.includes(sqliteFile.name)
          ? current.location
          : `${current.location} (${sqliteFile.name})`
        : sqliteFile.name,
    };

    await this.commitGlobalSource(updated, entries, []);
    this.notify();
    return cloneSourceConfig(updated);
  }

  async addHttpSource(config: LibraryHttpSourceInput): Promise<LibrarySourceConfig> {
    const rootUrl = validateHttpLibraryUrl(config.url);
    const token =
      typeof config.token === 'string' && config.token.trim().length > 0
        ? config.token.trim()
        : undefined;
    if (token && /[\r\n\0]/.test(token)) {
      throw new Error('HTTP library token must not contain CR, LF, or NUL characters.');
    }
    const authScheme: 'Token' | 'Bearer' = config.authScheme === 'Bearer' ? 'Bearer' : 'Token';
    const name = config.name?.trim() || new URL(rootUrl).hostname || 'HTTP Library';
    const sourceId = makeGlobalSourceId('http', name);

    const catalog = await fetchHttpLibraryCatalog({
      url: rootUrl,
      token,
      authScheme,
      sourceId,
      sourceName: name,
      scope: 'global',
    });

    const authBlob: StoredHttpAuthBlob = {
      url: rootUrl,
      ...(token ? { token } : {}),
      authScheme,
    };
    await this.cache.putBlob(`${sourceId}::http-auth`, JSON.stringify(authBlob));

    const source: LibrarySourceConfig = {
      id: sourceId,
      name,
      kind: 'http',
      format: 'http',
      scope: 'global',
      enabled: true,
      location: rootUrl,
      itemCount: catalog.entries.length,
      updatedAt: new Date().toISOString(),
      status: 'ready',
      hasToken: Boolean(token),
    };

    await this.commitGlobalSource(source, catalog.entries, []);
    this.recordImportSummary([source], [], []);
    this.notify();
    return cloneSourceConfig(source);
  }

  async syncHttpSource(id: string): Promise<LibrarySourceConfig | null> {
    const idx = this.globalSources.findIndex((s) => s.id === id);
    if (idx < 0) return null;

    const current = this.globalSources[idx];
    if (current.kind !== 'http') {
      return null;
    }

    const rawAuth = await this.cache.getBlob<unknown>(`${id}::http-auth`);
    const parsedAuth = parseStoredHttpAuth(rawAuth);
    const url = parsedAuth?.url ?? current.location ?? '';

    if (!url) {
      const missing: LibrarySourceConfig = {
        ...current,
        status: 'needs_reconnect',
        error: 'HTTP library URL is unavailable. Re-add the HTTP library source.',
        updatedAt: new Date().toISOString(),
      };
      this.globalSources[idx] = missing;
      await this.cache.putSource(missing);
      this.notify();
      return cloneSourceConfig(missing);
    }

    this.globalSources[idx] = {
      ...current,
      status: 'indexing',
      error: undefined,
    };
    this.notify();

    try {
      const catalog = await fetchHttpLibraryCatalog({
        url,
        token: parsedAuth?.token,
        authScheme: parsedAuth?.authScheme ?? 'Token',
        sourceId: current.id,
        sourceName: current.name,
        scope: 'global',
      });

      const updated: LibrarySourceConfig = {
        ...current,
        location: catalog.rootUrl,
        itemCount: catalog.entries.length,
        status: current.enabled ? 'ready' : 'disabled',
        error: undefined,
        hasToken: Boolean(parsedAuth?.token) || current.hasToken,
        updatedAt: new Date().toISOString(),
      };
      await this.commitGlobalSource(updated, catalog.entries, []);
      this.notify();
      return cloneSourceConfig(updated);
    } catch (err) {
      const failed: LibrarySourceConfig = {
        ...current,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        updatedAt: new Date().toISOString(),
      };
      const latestIdx = this.globalSources.findIndex((s) => s.id === id);
      if (latestIdx >= 0) {
        this.globalSources[latestIdx] = failed;
      }
      await this.cache.putSource(failed);
      this.notify();
      return cloneSourceConfig(failed);
    }
  }

  // --------------------------------------------------------------------------
  // Manage Global Sources (enable/disable, rename, remove, reindex)
  // --------------------------------------------------------------------------

  async renameSource(id: string, nextName: string): Promise<void> {
    const trimmed = nextName.trim();
    if (!trimmed) return;

    const idx = this.globalSources.findIndex((s) => s.id === id);
    if (idx < 0) return;

    const current = this.globalSources[idx];
    const isSymbolOrFootprintSource =
      current.kind === 'kicad_sym' ||
      current.kind === 'kicad_lib' ||
      current.kind === 'kicad_pretty';

    const existingEntries = this.globalEntriesBySource.get(id) ?? [];
    const updatedEntries: IndexedLibraryEntry[] = [];
    const updatedSexprs: Array<{ key: string; sourceId: string; sexpr: string }> = [];
    let sexprsChanged = false;

    for (const rawEntry of existingEntries) {
      const entry = cloneEntry(rawEntry);
      entry.sourceName = trimmed;
      entry.libraryName = trimmed;
      setSafeField(entry.fields, 'Library', trimmed);
      entry.libId = `${trimmed}:${entry.name}`;

      if (isSymbolOrFootprintSource && entry.itemKind !== 'part') {
        const oldSexprKey = entry.sexprKey;
        const sexprText =
          (oldSexprKey ? this.globalSexprs.get(oldSexprKey) : undefined) ??
          (oldSexprKey ? (await this.cache.getSexpr(oldSexprKey)) ?? undefined : undefined);

        if (entry.itemKind === 'symbol') {
          entry.symbolLibId = entry.libId;
          const newSexprKey = buildLibrarySexprCacheKey(id, 'symbol', entry.libId);
          entry.sexprKey = newSexprKey;
          if (sexprText !== undefined) {
            updatedSexprs.push({ key: newSexprKey, sourceId: id, sexpr: sexprText });
            if (oldSexprKey !== newSexprKey) {
              sexprsChanged = true;
            }
          }
        } else if (entry.itemKind === 'footprint') {
          entry.footprintLibId = entry.libId;
          setSafeField(entry.fields, 'Footprint', entry.libId);
          const newSexprKey = buildLibrarySexprCacheKey(id, 'footprint', entry.libId);
          entry.sexprKey = newSexprKey;
          if (sexprText !== undefined) {
            updatedSexprs.push({ key: newSexprKey, sourceId: id, sexpr: sexprText });
            if (oldSexprKey !== newSexprKey) {
              sexprsChanged = true;
            }
          }
        }
      }

      updatedEntries.push(entry);
    }

    const updatedSource: LibrarySourceConfig = {
      ...current,
      name: trimmed,
      updatedAt: new Date().toISOString(),
    };

    this.globalSources[idx] = updatedSource;
    this.globalEntriesBySource.set(id, updatedEntries.map(cloneEntry));

    if (sexprsChanged) {
      for (const key of Array.from(this.globalSexprs.keys())) {
        if (key.startsWith(`${id}::`)) {
          this.globalSexprs.delete(key);
        }
      }
      for (const item of updatedSexprs) {
        this.globalSexprs.set(item.key, item.sexpr);
      }
      await this.cache.deleteSexprsForSource(id);
      await this.cache.putSexprs(updatedSexprs);
    }

    await Promise.all([
      this.cache.replaceEntriesForSource(id, updatedEntries),
      this.cache.putSource(updatedSource),
    ]);
    this.notify();
  }

  async setSourceEnabled(id: string, enabled: boolean): Promise<void> {
    const idx = this.globalSources.findIndex((s) => s.id === id);
    if (idx < 0) return;

    const prev = this.globalSources[idx];
    const entryCount = this.globalEntriesBySource.get(id)?.length ?? prev.itemCount ?? 0;
    const nextStatus = this.computeHydratedStatus(enabled, prev.status, entryCount);

    const updated: LibrarySourceConfig = {
      ...prev,
      enabled,
      status: nextStatus,
      updatedAt: new Date().toISOString(),
    };
    this.globalSources[idx] = updated;
    await this.cache.putSource(updated);
    this.notify();
  }

  async removeSource(id: string): Promise<void> {
    const idx = this.globalSources.findIndex((s) => s.id === id);
    if (idx < 0) return;

    this.globalSources.splice(idx, 1);
    this.globalEntriesBySource.delete(id);
    for (const key of Array.from(this.globalSexprs.keys())) {
      if (key.startsWith(`${id}::`)) {
        this.globalSexprs.delete(key);
      }
    }

    await Promise.all([
      this.cache.deleteEntriesForSource(id),
      this.cache.deleteSexprsForSource(id),
      this.cache.deleteHandle(id),
      this.cache.deleteBlobsForSource(id),
      this.cache.deleteSource(id),
    ]);
    this.notify();
  }

  async reindexSource(id: string): Promise<void> {
    const idx = this.globalSources.findIndex((s) => s.id === id);
    if (idx < 0) return;

    const current = this.globalSources[idx];

    if (current.kind === 'http') {
      await this.syncHttpSource(id);
      return;
    }

    if (current.kind === 'sqlite_dbl') {
      await this.reindexSqliteSource(idx, current);
      return;
    }

    const unwrapped = unwrapStoredHandle(await this.cache.getHandle(id));
    if (!unwrapped) {
      const needsReconnect: LibrarySourceConfig = {
        ...current,
        status: 'needs_reconnect',
        error: 'Stored file or folder handle is unavailable. Re-add the library to reconnect.',
        updatedAt: new Date().toISOString(),
      };
      this.globalSources[idx] = needsReconnect;
      await this.cache.putSource(needsReconnect);
      this.notify();
      return;
    }

    const { handle, relPath } = unwrapped;
    if (!(await this.ensureHandleReadPermission(idx, current, handle))) {
      return;
    }

    this.globalSources[idx] = {
      ...current,
      status: 'indexing',
      error: undefined,
    };
    this.notify();

    try {
      if (handle.kind === 'directory') {
        if (relPath) {
          const target = await this.readRelPathFromDirectoryHandle(handle, relPath);
          if (target.kind === 'file') {
            await this.indexAndStoreSingleGlobalFile({
              sourceId: current.id,
              sourceName: current.name,
              fileName: target.name,
              location: current.location ?? `${handle.name}/${relPath}`,
              bytes: target.bytes,
              enabled: current.enabled,
            });
          } else {
            await this.reindexPrettyDirectoryFiles(current, target.files);
          }
        } else {
          const filesMap = await this.readDirectoryHandleFiles(handle);
          if (current.kind === 'kicad_pretty') {
            await this.reindexPrettyDirectoryFiles(current, filesMap);
          } else {
            const kind: LibrarySourceKind = /\.pretty$/i.test(handle.name) ? 'kicad_pretty' : current.kind;
            await this.indexAndStoreGlobalFolder({
              sourceId: current.id,
              name: current.name,
              kind,
              location: current.location ?? handle.name,
              files: filesMap,
              enabled: current.enabled,
            });
          }
        }
      } else {
        const file = await handle.getFile();
        const bytes = await readFileBytes(file);
        await this.indexAndStoreSingleGlobalFile({
          sourceId: current.id,
          sourceName: current.name,
          fileName: handle.name,
          location: current.location ?? handle.name,
          bytes,
          enabled: current.enabled,
        });
      }
    } catch (err) {
      const failed: LibrarySourceConfig = {
        ...current,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        updatedAt: new Date().toISOString(),
      };
      const latestIdx = this.globalSources.findIndex((s) => s.id === id);
      if (latestIdx >= 0) {
        this.globalSources[latestIdx] = failed;
      }
      await this.cache.putSource(failed);
    }

    this.notify();
  }

  private async ensureHandleReadPermission(
    idx: number,
    current: LibrarySourceConfig,
    handle: StoredLibraryHandle,
  ): Promise<boolean> {
    if (typeof handle.queryPermission !== 'function') {
      return true;
    }
    let perm = await handle.queryPermission({ mode: 'read' });
    if (perm !== 'granted' && typeof handle.requestPermission === 'function') {
      perm = await handle.requestPermission({ mode: 'read' });
    }
    if (perm !== 'granted') {
      const denied: LibrarySourceConfig = {
        ...current,
        status: 'needs_reconnect',
        error: 'Read permission was denied for this library source.',
        updatedAt: new Date().toISOString(),
      };
      this.globalSources[idx] = denied;
      await this.cache.putSource(denied);
      this.notify();
      return false;
    }
    return true;
  }

  private async reindexSqliteSource(idx: number, current: LibrarySourceConfig): Promise<void> {
    const id = current.id;
    const unwrapped = unwrapStoredHandle(await this.cache.getHandle(id));
    let sqliteBytes: Uint8Array | null = null;
    let dblText: string | null = null;

    if (unwrapped) {
      const { handle, relPath } = unwrapped;
      const permitted = await this.ensureHandleReadPermission(idx, current, handle);
      if (!permitted) {
        return;
      }

      try {
        if (handle.kind === 'directory' && relPath) {
          const target = await this.readRelPathFromDirectoryHandle(handle, relPath);
          if (target.kind === 'file') {
            if (isDblFilename(target.name)) {
              dblText = utf8Decoder.decode(target.bytes);
              await this.cache.putBlob(`${id}::dbl`, dblText);
              try {
                const parsedDbl = parseKicadDblConfig(dblText);
                if (parsedDbl.databaseFilename) {
                  const sibRelPath = `${dirnameOf(relPath)}${parsedDbl.databaseFilename}`;
                  const sibTarget = await this.readRelPathFromDirectoryHandle(handle, sibRelPath);
                  if (sibTarget.kind === 'file') {
                    sqliteBytes = sibTarget.bytes;
                    await this.cache.putBlob(`${id}::sqlite`, sqliteBytes);
                  }
                }
              } catch {
                // Keep cached sqliteBytes fallback if sibling cannot be read from directory
              }
            } else if (isSqliteFilename(target.name)) {
              sqliteBytes = target.bytes;
              await this.cache.putBlob(`${id}::sqlite`, sqliteBytes);
            }
          }
        } else if (handle.kind === 'file') {
          const file = await handle.getFile();
          const bytes = await readFileBytes(file);
          if (isDblFilename(handle.name)) {
            dblText = utf8Decoder.decode(bytes);
            await this.cache.putBlob(`${id}::dbl`, dblText);
          } else if (isSqliteFilename(handle.name)) {
            sqliteBytes = bytes;
            await this.cache.putBlob(`${id}::sqlite`, sqliteBytes);
          }
        }
      } catch (err) {
        const failed: LibrarySourceConfig = {
          ...current,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          updatedAt: new Date().toISOString(),
        };
        this.globalSources[idx] = failed;
        await this.cache.putSource(failed);
        this.notify();
        return;
      }
    }

    if (!dblText) {
      const cachedDbl = await this.cache.getBlob<unknown>(`${id}::dbl`);
      if (typeof cachedDbl === 'string') {
        dblText = cachedDbl;
      }
    }
    if (!sqliteBytes) {
      const cachedSq = await this.cache.getBlob<unknown>(`${id}::sqlite`);
      if (cachedSq instanceof Uint8Array) {
        sqliteBytes = cachedSq;
      }
    }

    if (!sqliteBytes && !dblText) {
      const needsReconnect: LibrarySourceConfig = {
        ...current,
        status: 'needs_reconnect',
        error: 'Stored SQLite database or .kicad_dbl data is unavailable.',
        updatedAt: new Date().toISOString(),
      };
      this.globalSources[idx] = needsReconnect;
      await this.cache.putSource(needsReconnect);
      this.notify();
      return;
    }

    let parsedDbl: ParsedKicadDblConfig | null = null;
    if (dblText) {
      try {
        parsedDbl = parseKicadDblConfig(dblText);
      } catch (err) {
        const failed: LibrarySourceConfig = {
          ...current,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          updatedAt: new Date().toISOString(),
        };
        this.globalSources[idx] = failed;
        await this.cache.putSource(failed);
        this.notify();
        return;
      }

      if (parsedDbl.driverKind === 'postgres' || parsedDbl.driverKind === 'mysql') {
        const format: LibrarySourceFormat =
          parsedDbl.driverKind === 'postgres' ? 'postgres_dbl' : 'mysql_dbl';
        this.globalSources[idx] = {
          ...current,
          format,
          location: parsedDbl.safeLocation,
          hasCredentials: parsedDbl.hasCredentials,
          status: 'indexing',
          error: undefined,
        };
        this.notify();

        try {
          const result = await queryRemoteDblViaBridge(parsedDbl, parsedDbl.connectionString, {
            sourceId: id,
            sourceName: current.name,
            scope: 'global',
            bridgeUrl: this.dblBridgeUrl,
          });
          const updated: LibrarySourceConfig = {
            ...current,
            format,
            location: parsedDbl.safeLocation,
            hasCredentials: parsedDbl.hasCredentials,
            ...(parsedDbl.description ? { description: parsedDbl.description } : {}),
            itemCount: result.entries.length,
            status: current.enabled ? 'ready' : 'disabled',
            error: undefined,
            updatedAt: new Date().toISOString(),
          };
          await this.commitGlobalSource(updated, result.entries, []);
        } catch (err) {
          if (err instanceof DblBridgeError && err.code === 'BRIDGE_UNAVAILABLE') {
            const needsBridge: LibrarySourceConfig = {
              ...current,
              format,
              location: parsedDbl.safeLocation,
              hasCredentials: parsedDbl.hasCredentials,
              ...(parsedDbl.description ? { description: parsedDbl.description } : {}),
              itemCount: 0,
              status: current.enabled ? 'needs_bridge' : 'disabled',
              error: `DB bridge (/api/dbl) is unavailable (${err.message}). ${parsedDbl.libraries.length} table(s) configured.`,
              updatedAt: new Date().toISOString(),
            };
            await this.commitGlobalSource(needsBridge, [], []);
          } else {
            const failed: LibrarySourceConfig = {
              ...current,
              format,
              location: parsedDbl.safeLocation,
              hasCredentials: parsedDbl.hasCredentials,
              itemCount: 0,
              status: 'error',
              error: err instanceof Error ? err.message : String(err),
              updatedAt: new Date().toISOString(),
            };
            const latestIdx = this.globalSources.findIndex((s) => s.id === id);
            if (latestIdx >= 0) {
              this.globalSources[latestIdx] = failed;
            }
            await this.cache.putSource(failed);
          }
        }
        this.notify();
        return;
      }

      if (parsedDbl.driverKind === 'odbc_other') {
        const odbcSource: LibrarySourceConfig = {
          ...current,
          format: 'odbc_dbl',
          location: parsedDbl.safeLocation,
          hasCredentials: parsedDbl.hasCredentials,
          ...(parsedDbl.description ? { description: parsedDbl.description } : {}),
          itemCount: 0,
          status: current.enabled ? 'needs_bridge' : 'disabled',
          error: `Unsupported remote ODBC driver in .kicad_dbl (PostgreSQL/MySQL only). ${parsedDbl.libraries.length} table(s) configured.`,
          updatedAt: new Date().toISOString(),
        };
        await this.commitGlobalSource(odbcSource, [], []);
        this.notify();
        return;
      }
    }

    if (!sqliteBytes && dblText) {
      const needsDb: LibrarySourceConfig = {
        ...current,
        status: current.enabled ? 'needs_db' : 'disabled',
        itemCount: 0,
        updatedAt: new Date().toISOString(),
      };
      await this.commitGlobalSource(needsDb, [], []);
      this.notify();
      return;
    }

    try {
      const entries = parsedDbl
        ? await queryKicadDblDatabase(sqliteBytes!, parsedDbl, {
            sourceId: id,
            sourceName: current.name,
            scope: 'global',
            path: current.location,
          })
        : await autoDiscoverSqliteDatabase(sqliteBytes!, {
            sourceId: id,
            sourceName: current.name,
            scope: 'global',
            path: current.location,
          });

      const updated: LibrarySourceConfig = {
        ...current,
        itemCount: entries.length,
        status: current.enabled ? 'ready' : 'disabled',
        error: undefined,
        updatedAt: new Date().toISOString(),
      };
      await this.commitGlobalSource(updated, entries, []);
    } catch (err) {
      const failed: LibrarySourceConfig = {
        ...current,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        updatedAt: new Date().toISOString(),
      };
      this.globalSources[idx] = failed;
      await this.cache.putSource(failed);
    }

    this.notify();
  }

  private async reindexPrettyDirectoryFiles(
    current: LibrarySourceConfig,
    filesMap: ReadonlyMap<string, Uint8Array>,
  ): Promise<void> {
    const entries: IndexedLibraryEntry[] = [];
    const sexprs: Array<{ key: string; sourceId: string; sexpr: string }> = [];
    const paths = Array.from(filesMap.keys()).sort((a, b) => a.localeCompare(b));

    for (const p of paths) {
      if (!isModFilename(p)) continue;
      const bytes = filesMap.get(p);
      if (!bytes) continue;
      const indexed = indexModFileContent({
        sourceId: current.id,
        sourceName: current.name,
        scope: 'global',
        libraryName: current.name,
        path: p,
        text: utf8Decoder.decode(bytes),
      });
      entries.push(...indexed.entries);
      sexprs.push(...indexed.sexprs);
    }

    const updated: LibrarySourceConfig = {
      ...current,
      itemCount: entries.length,
      status: current.enabled ? 'ready' : 'disabled',
      error: undefined,
      updatedAt: new Date().toISOString(),
    };
    await this.commitGlobalSource(updated, entries, sexprs);
  }

  // --------------------------------------------------------------------------
  // Strict Priority Resolution (Project > Enabled Global > Standard)
  // --------------------------------------------------------------------------

  async resolveSymbolSexpr(libId: string): Promise<string | null> {
    const res = await this.resolveSymbolSexprWithTier(libId);
    return res ? res.sexpr : null;
  }

  async resolveFootprintSexpr(libId: string): Promise<string | null> {
    const res = await this.resolveFootprintSexprWithTier(libId);
    return res ? res.sexpr : null;
  }

  async resolveSymbolSexprWithTier(
    libId: string,
  ): Promise<{ sexpr: string; tier: 'project' | 'global' | 'standard' } | null> {
    const target = libId.trim();
    if (!target) return null;

    const colonIdx = target.indexOf(':');
    const hasLibPrefix = colonIdx >= 0;
    const bareName = (hasLibPrefix ? target.slice(colonIdx + 1) : target).trim();
    if (!bareName) return null;

    const enabledGlobalIds = new Set(
      this.globalSources.filter((s) => s.enabled).map((s) => s.id),
    );
    const activeGlobalSymbols: IndexedLibraryEntry[] = [];
    for (const src of this.globalSources) {
      if (!enabledGlobalIds.has(src.id)) continue;
      for (const entry of this.globalEntriesBySource.get(src.id) ?? []) {
        if (entry.itemKind === 'symbol') {
          activeGlobalSymbols.push(entry);
        }
      }
    }
    const projectSymbols = this.projectEntries.filter((e) => e.itemKind === 'symbol');

    // Pass 1: exact "Lib:Item" match across Project -> Enabled Global -> Standard
    if (hasLibPrefix) {
      const projExact = projectSymbols.find(
        (e) => e.libId === target || e.symbolLibId === target,
      );
      if (projExact) {
        const sexpr = await this.getSexprForEntry(projExact);
        if (sexpr) return { sexpr, tier: 'project' };
      }

      const globalExact = activeGlobalSymbols.find(
        (e) => e.libId === target || e.symbolLibId === target,
      );
      if (globalExact) {
        const sexpr = await this.getSexprForEntry(globalExact);
        if (sexpr) return { sexpr, tier: 'global' };
      }

      const stdRecords = await this.standardProvider.query({});
      const stdExact = stdRecords.find((r) => r.symbolLibId === target || r.id === target);
      if (stdExact) {
        const payload = await this.standardProvider.resolvePayload(stdExact.id);
        if (payload.symbolData) {
          return { sexpr: payload.symbolData, tier: 'standard' };
        }
      }
      return null;
    }

    // Pass 2: bare "Item" fallback if unambiguous (matches.length === 1)
    const projBare = projectSymbols.filter((e) => e.name === bareName);
    if (projBare.length === 1) {
      const sexpr = await this.getSexprForEntry(projBare[0]);
      if (sexpr) return { sexpr, tier: 'project' };
    }

    const globalBare = activeGlobalSymbols.filter((e) => e.name === bareName);
    if (globalBare.length === 1) {
      const sexpr = await this.getSexprForEntry(globalBare[0]);
      if (sexpr) return { sexpr, tier: 'global' };
    }

    const stdRecords = await this.standardProvider.query({});
    const stdBareMatches = new Map<string, LibraryRecord>();
    for (const r of stdRecords) {
      const symId = r.symbolLibId ?? r.id;
      const symBare = symId.includes(':') ? symId.slice(symId.indexOf(':') + 1) : symId;
      if (symBare === bareName && !stdBareMatches.has(symId)) {
        stdBareMatches.set(symId, r);
      }
    }
    if (stdBareMatches.size === 1) {
      const only = Array.from(stdBareMatches.values())[0];
      const payload = await this.standardProvider.resolvePayload(only.id);
      if (payload.symbolData) {
        return { sexpr: payload.symbolData, tier: 'standard' };
      }
    }

    return null;
  }

  async resolveFootprintSexprWithTier(
    libId: string,
  ): Promise<{ sexpr: string; tier: 'project' | 'global' | 'standard' } | null> {
    const target = libId.trim();
    if (!target) return null;

    const colonIdx = target.indexOf(':');
    const hasLibPrefix = colonIdx >= 0;
    const bareName = (hasLibPrefix ? target.slice(colonIdx + 1) : target).trim();
    if (!bareName) return null;

    const enabledGlobalIds = new Set(
      this.globalSources.filter((s) => s.enabled).map((s) => s.id),
    );
    const activeGlobalFootprints: IndexedLibraryEntry[] = [];
    for (const src of this.globalSources) {
      if (!enabledGlobalIds.has(src.id)) continue;
      for (const entry of this.globalEntriesBySource.get(src.id) ?? []) {
        if (entry.itemKind === 'footprint') {
          activeGlobalFootprints.push(entry);
        }
      }
    }
    const projectFootprints = this.projectEntries.filter((e) => e.itemKind === 'footprint');

    // Pass 1: exact "Lib:Item" match across Project -> Enabled Global -> Standard
    if (hasLibPrefix) {
      const projExact = projectFootprints.find(
        (e) => e.libId === target || e.footprintLibId === target,
      );
      if (projExact) {
        const sexpr = await this.getSexprForEntry(projExact);
        if (sexpr) return { sexpr, tier: 'project' };
      }

      const globalExact = activeGlobalFootprints.find(
        (e) => e.libId === target || e.footprintLibId === target,
      );
      if (globalExact) {
        const sexpr = await this.getSexprForEntry(globalExact);
        if (sexpr) return { sexpr, tier: 'global' };
      }

      const stdRecords = await this.standardProvider.query({});
      const stdExact = stdRecords.find((r) => r.footprintLibId === target);
      if (stdExact) {
        const payload = await this.standardProvider.resolvePayload(stdExact.id);
        if (payload.footprintData) {
          return { sexpr: payload.footprintData, tier: 'standard' };
        }
      }
      return null;
    }

    // Pass 2: bare "Item" fallback if unambiguous (matches.length === 1)
    const projBare = projectFootprints.filter((e) => e.name === bareName);
    if (projBare.length === 1) {
      const sexpr = await this.getSexprForEntry(projBare[0]);
      if (sexpr) return { sexpr, tier: 'project' };
    }

    const globalBare = activeGlobalFootprints.filter((e) => e.name === bareName);
    if (globalBare.length === 1) {
      const sexpr = await this.getSexprForEntry(globalBare[0]);
      if (sexpr) return { sexpr, tier: 'global' };
    }

    const stdRecords = await this.standardProvider.query({});
    const stdBareMatches = new Map<string, LibraryRecord>();
    for (const r of stdRecords) {
      const fpId = r.footprintLibId;
      if (!fpId) continue;
      const fpBare = fpId.includes(':') ? fpId.slice(fpId.indexOf(':') + 1) : fpId;
      if (fpBare === bareName && !stdBareMatches.has(fpId)) {
        stdBareMatches.set(fpId, r);
      }
    }
    if (stdBareMatches.size === 1) {
      const only = Array.from(stdBareMatches.values())[0];
      const payload = await this.standardProvider.resolvePayload(only.id);
      if (payload.footprintData) {
        return { sexpr: payload.footprintData, tier: 'standard' };
      }
    }

    return null;
  }

  // --------------------------------------------------------------------------
  // Internal Global Indexing, Folder Expansion & Handle Walking
  // --------------------------------------------------------------------------

  private async iterateDirHandle(
    handle: FsLibDirectoryHandleLike,
  ): Promise<Array<[string, FsLibDirectoryHandleLike | FsLibFileHandleLike]>> {
    const out: Array<[string, FsLibDirectoryHandleLike | FsLibFileHandleLike]> = [];
    if (typeof handle.entries === 'function') {
      for await (const pair of handle.entries()) {
        out.push(pair);
      }
    } else if (typeof handle.values === 'function') {
      for await (const child of handle.values()) {
        out.push([child.name, child]);
      }
    }
    return out;
  }

  private async readDirectoryHandleFiles(
    rootHandle: FsLibDirectoryHandleLike,
  ): Promise<Map<string, Uint8Array>> {
    const files = new Map<string, Uint8Array>();

    const walk = async (handle: FsLibDirectoryHandleLike, prefix: string): Promise<void> => {
      for (const [entryName, entry] of await this.iterateDirHandle(handle)) {
        if (shouldSkipPathSegment(entryName)) continue;
        const relPath = prefix ? `${prefix}/${entryName}` : entryName;
        if (entry.kind === 'directory') {
          await walk(entry, relPath);
        } else if (
          isSupportedLibraryFilename(entryName) ||
          isLibraryTableFilename(entryName) ||
          isZipFilename(entryName)
        ) {
          const file = await entry.getFile();
          const bytes = await readFileBytes(file);
          files.set(relPath, bytes);
        }
      }
    };

    await walk(rootHandle, '');
    return files;
  }

  private async readRelPathFromDirectoryHandle(
    rootHandle: FsLibDirectoryHandleLike,
    relPath: string,
  ): Promise<
    | { kind: 'file'; name: string; bytes: Uint8Array }
    | { kind: 'directory'; name: string; files: Map<string, Uint8Array> }
  > {
    const segments = relPath.split('/').filter(Boolean);
    if (segments.length === 0) {
      return {
        kind: 'directory',
        name: rootHandle.name,
        files: await this.readDirectoryHandleFiles(rootHandle),
      };
    }

    let curDir: FsLibDirectoryHandleLike = rootHandle;
    for (let i = 0; i < segments.length; i += 1) {
      const targetSeg = segments[i];
      const children = await this.iterateDirHandle(curDir);
      const found = children.find(([name]) => name === targetSeg)?.[1];
      if (!found) {
        throw new Error(`Library path "${relPath}" was not found inside folder "${rootHandle.name}".`);
      }
      if (i === segments.length - 1) {
        if (found.kind === 'file') {
          const file = await found.getFile();
          return { kind: 'file', name: found.name, bytes: await readFileBytes(file) };
        }
        return {
          kind: 'directory',
          name: found.name,
          files: await this.readDirectoryHandleFiles(found),
        };
      }
      if (found.kind !== 'directory') {
        throw new Error(`Expected directory at "${segments.slice(0, i + 1).join('/')}" in "${rootHandle.name}".`);
      }
      curDir = found;
    }

    throw new Error(`Library path "${relPath}" could not be resolved.`);
  }

  private matchesExistingGlobalSource(entry: KiCadLibTableEntry): boolean {
    const normName = entry.name.trim().toLowerCase();
    const normUriBase = basenameOf(entry.uri.replaceAll('\\', '/').trim()).toLowerCase();
    for (const src of this.globalSources) {
      if (src.name.trim().toLowerCase() === normName) {
        return true;
      }
      if (normUriBase && src.location) {
        const srcBase = basenameOf(src.location.replaceAll('\\', '/')).toLowerCase();
        if (srcBase && srcBase === normUriBase) {
          return true;
        }
      }
    }
    return false;
  }

  private async indexAndStoreGlobalBatch(params: {
    files: ReadonlyMap<string, Uint8Array>;
    rootLabel?: string;
    dirHandle?: FsLibDirectoryHandleLike;
    fileHandles?: ReadonlyMap<string, FsLibFileHandleLike>;
    overrideName?: string;
  }): Promise<{
    addedSources: LibrarySourceConfig[];
    warnings: string[];
    skippedFiles: string[];
  }> {
    const addedSources: LibrarySourceConfig[] = [];
    const warnings: string[] = [];
    const skippedFiles: string[] = [];
    const nowIso = new Date().toISOString();

    const allPaths = Array.from(params.files.keys()).sort((a, b) => a.localeCompare(b));
    const mappedSymNicknames = new Map<string, string>();
    const mappedFpNicknames = new Map<string, string>();
    const disabledSymPaths = new Set<string>();
    const disabledFpDirs = new Set<string>();
    const tableRows: Array<{
      tableKind: 'sym' | 'fp';
      row: KiCadLibTableEntry;
      resolved: string | null;
    }> = [];

    const hasDirInBatch = (dirPath: string): boolean => {
      const prefix = `${dirPath}/`;
      return allPaths.some((p) => p === dirPath || p.startsWith(prefix));
    };

    for (const p of allPaths) {
      const base = basenameOf(p).toLowerCase();
      if (base !== 'sym-lib-table' && base !== 'fp-lib-table') continue;
      const tableKind: 'sym' | 'fp' = base === 'sym-lib-table' ? 'sym' : 'fp';
      const tableDir = dirnameOf(p);
      const bytes = params.files.get(p);
      if (!bytes) continue;

      for (const row of parseKiCadLibTable(utf8Decoder.decode(bytes))) {
        const resolved = resolveProjectUri(tableDir, row.uri, '');
        tableRows.push({ tableKind, row, resolved });
        if (!resolved) continue;
        if (row.disabled) {
          if (tableKind === 'sym') disabledSymPaths.add(resolved);
          else disabledFpDirs.add(resolved);
          continue;
        }
        if (tableKind === 'sym') {
          mappedSymNicknames.set(resolved, row.name);
        } else {
          mappedFpNicknames.set(resolved, row.name);
        }
      }
    }

    const formatLoc = (relPath: string): string =>
      params.rootLabel ? `${params.rootLabel}/${relPath}` : relPath;

    const persistHandleForPath = async (
      sourceId: string,
      relPath: string,
    ): Promise<void> => {
      if (params.dirHandle) {
        await this.cache.putHandle(
          sourceId,
          relPath ? { handle: params.dirHandle, relPath } : params.dirHandle,
        );
      } else {
        const fh = params.fileHandles?.get(relPath);
        if (fh) {
          await this.cache.putHandle(sourceId, fh);
        }
      }
    };

    // 1. .kicad_sym and legacy .lib files -> individual sources
    for (const p of allPaths) {
      const isSym = isSymFilename(p);
      const isLegacy = isLegacyLibFilename(p);
      if (!isSym && !isLegacy) continue;

      const bytes = params.files.get(p);
      if (!bytes) continue;

      const kind: LibrarySourceKind = isSym ? 'kicad_sym' : 'kicad_lib';
      const format: LibrarySourceFormat = isSym ? 'kicad_sym' : 'kicad_lib';
      const defaultName =
        mappedSymNicknames.get(p) ??
        stripExt(basenameOf(p), isSym ? /\.kicad_sym$/i : /\.lib$/i);
      const sourceName = params.overrideName || defaultName;
      const sourceId = makeGlobalSourceId(kind, sourceName);
      const enabled = !disabledSymPaths.has(p);

      const indexed = isSym
        ? indexSymFileContent({
            sourceId,
            sourceName,
            scope: 'global',
            libraryName: sourceName,
            path: p,
            text: utf8Decoder.decode(bytes),
          })
        : indexLegacyLibFileContent({
            sourceId,
            sourceName,
            scope: 'global',
            libraryName: sourceName,
            path: p,
            text: utf8Decoder.decode(bytes),
          });

      const source: LibrarySourceConfig = {
        id: sourceId,
        name: sourceName,
        kind,
        format,
        scope: 'global',
        enabled,
        location: formatLoc(p),
        itemCount: indexed.entries.length,
        updatedAt: nowIso,
        status: enabled ? 'ready' : 'disabled',
      };

      await this.commitGlobalSource(source, indexed.entries, indexed.sexprs);
      await persistHandleForPath(sourceId, p);
      addedSources.push(source);
    }

    // 2. .pretty/*.kicad_mod -> one kicad_pretty source per .pretty directory; standalone .kicad_mod -> individual source
    const fpGroups = new Map<string, string[]>();
    const standaloneMods: string[] = [];
    const rootIsPretty = Boolean(params.rootLabel && /\.pretty$/i.test(params.rootLabel));

    for (const p of allPaths) {
      if (!isModFilename(p)) continue;
      const segments = p.split('/');
      let prettyDir: string | null = null;
      for (let i = segments.length - 2; i >= 0; i -= 1) {
        if (/\.pretty$/i.test(segments[i])) {
          prettyDir = segments.slice(0, i + 1).join('/');
          break;
        }
      }
      if (prettyDir !== null) {
        let group = fpGroups.get(prettyDir);
        if (!group) {
          group = [];
          fpGroups.set(prettyDir, group);
        }
        group.push(p);
      } else if (rootIsPretty) {
        let group = fpGroups.get('');
        if (!group) {
          group = [];
          fpGroups.set('', group);
        }
        group.push(p);
      } else {
        standaloneMods.push(p);
      }
    }

    for (const [prettyDir, modPaths] of fpGroups) {
      const isRootPrettyGroup = prettyDir === '' && rootIsPretty;
      const libName =
        params.overrideName ||
        (prettyDir ? mappedFpNicknames.get(prettyDir) : undefined) ||
        stripExt(
          isRootPrettyGroup ? params.rootLabel! : basenameOf(prettyDir),
          /\.pretty$/i,
        );
      const sourceId = makeGlobalSourceId('kicad_pretty', libName);
      const enabled = prettyDir ? !disabledFpDirs.has(prettyDir) : true;
      const entries: IndexedLibraryEntry[] = [];
      const sexprs: Array<{ key: string; sourceId: string; sexpr: string }> = [];

      for (const modPath of modPaths) {
        const bytes = params.files.get(modPath);
        if (!bytes) continue;
        const indexed = indexModFileContent({
          sourceId,
          sourceName: libName,
          scope: 'global',
          libraryName: libName,
          path: modPath,
          text: utf8Decoder.decode(bytes),
        });
        entries.push(...indexed.entries);
        sexprs.push(...indexed.sexprs);
      }

      const source: LibrarySourceConfig = {
        id: sourceId,
        name: libName,
        kind: 'kicad_pretty',
        format: 'kicad_pretty',
        scope: 'global',
        enabled,
        location: isRootPrettyGroup ? params.rootLabel! : formatLoc(prettyDir),
        itemCount: entries.length,
        updatedAt: nowIso,
        status: enabled ? 'ready' : 'disabled',
      };

      await this.commitGlobalSource(source, entries, sexprs);
      await persistHandleForPath(sourceId, prettyDir);
      addedSources.push(source);
    }

    for (const modPath of standaloneMods) {
      const bytes = params.files.get(modPath);
      if (!bytes) continue;
      const fpStem = stripExt(basenameOf(modPath), /\.kicad_mod$/i);
      const sourceName = params.overrideName || fpStem;
      const libName = params.overrideName || extractPrettyLibName(modPath, 'Local');
      const sourceId = makeGlobalSourceId('kicad_pretty', sourceName);

      const indexed = indexModFileContent({
        sourceId,
        sourceName,
        scope: 'global',
        libraryName: libName,
        path: modPath,
        text: utf8Decoder.decode(bytes),
      });

      const source: LibrarySourceConfig = {
        id: sourceId,
        name: sourceName,
        kind: 'kicad_pretty',
        format: 'kicad_mod',
        scope: 'global',
        enabled: true,
        location: formatLoc(modPath),
        itemCount: indexed.entries.length,
        updatedAt: nowIso,
        status: 'ready',
      };

      await this.commitGlobalSource(source, indexed.entries, indexed.sexprs);
      await persistHandleForPath(sourceId, modPath);
      addedSources.push(source);
    }

    // 3. .kicad_dbl + paired .sqlite/.db/.sqlite3, and unmatched SQLite databases
    const dblPaths = allPaths.filter(isDblFilename);
    const sqlitePaths = allPaths.filter(isSqliteFilename);
    const matchedSqlitePaths = new Set<string>();

    const pickMatchingSqlite = (
      dblPath: string,
      dblConfig: ParsedKicadDblConfig | null,
    ): string | undefined => {
      const dblDir = dirnameOf(dblPath);
      const dblStem = stripExt(basenameOf(dblPath), /\.kicad_dbl$/i).toLowerCase();

      if (dblConfig?.databaseFilename) {
        const targetLower = dblConfig.databaseFilename.toLowerCase();
        const sameDirExact = sqlitePaths.find(
          (sq) =>
            !matchedSqlitePaths.has(sq) &&
            dirnameOf(sq) === dblDir &&
            basenameOf(sq).toLowerCase() === targetLower,
        );
        if (sameDirExact) return sameDirExact;

        const anyDirExact = sqlitePaths.find(
          (sq) => !matchedSqlitePaths.has(sq) && basenameOf(sq).toLowerCase() === targetLower,
        );
        if (anyDirExact) return anyDirExact;
      }

      const sameStem = sqlitePaths.find(
        (sq) =>
          !matchedSqlitePaths.has(sq) &&
          dirnameOf(sq) === dblDir &&
          stripExt(basenameOf(sq), /\.(?:sqlite|db|sqlite3)$/i).toLowerCase() === dblStem,
      );
      if (sameStem) return sameStem;

      if (dblPaths.length === 1 && sqlitePaths.length === 1 && !matchedSqlitePaths.has(sqlitePaths[0])) {
        return sqlitePaths[0];
      }

      return undefined;
    };

    for (const dblPath of dblPaths) {
      const bytes = params.files.get(dblPath);
      if (!bytes) continue;
      const dblText = utf8Decoder.decode(bytes);
      const fileStem = stripExt(basenameOf(dblPath), /\.kicad_dbl$/i);

      let dblConfig: ParsedKicadDblConfig | null = null;
      let parseError: string | undefined;
      try {
        dblConfig = parseKicadDblConfig(dblText);
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }

      const sourceName =
        params.overrideName ||
        (dblConfig?.name && dblConfig.name !== 'Database Library' ? dblConfig.name : fileStem) ||
        fileStem;
      const sourceId = makeGlobalSourceId('sqlite_dbl', sourceName);

      await this.cache.putBlob(`${sourceId}::dbl`, dblText);

      if (parseError || !dblConfig) {
        const failedSource: LibrarySourceConfig = {
          id: sourceId,
          name: sourceName,
          kind: 'sqlite_dbl',
          format: 'sqlite_dbl',
          scope: 'global',
          enabled: true,
          location: formatLoc(dblPath),
          itemCount: 0,
          updatedAt: nowIso,
          status: 'error',
          error: parseError ?? 'Failed to parse .kicad_dbl configuration.',
        };
        await this.commitGlobalSource(failedSource, [], []);
        await persistHandleForPath(sourceId, dblPath);
        addedSources.push(failedSource);
        warnings.push(`${dblPath}: ${failedSource.error}`);
        continue;
      }

      if (dblConfig.driverKind === 'postgres' || dblConfig.driverKind === 'mysql') {
        const format: LibrarySourceFormat =
          dblConfig.driverKind === 'postgres' ? 'postgres_dbl' : 'mysql_dbl';
        try {
          const result = await queryRemoteDblViaBridge(dblConfig, dblConfig.connectionString, {
            sourceId,
            sourceName,
            scope: 'global',
            bridgeUrl: this.dblBridgeUrl,
          });
          const readySource: LibrarySourceConfig = {
            id: sourceId,
            name: sourceName,
            kind: 'sqlite_dbl',
            format,
            scope: 'global',
            enabled: true,
            location: dblConfig.safeLocation,
            hasCredentials: dblConfig.hasCredentials,
            ...(dblConfig.description ? { description: dblConfig.description } : {}),
            itemCount: result.entries.length,
            updatedAt: nowIso,
            status: 'ready',
          };
          await this.commitGlobalSource(readySource, result.entries, []);
          await persistHandleForPath(sourceId, dblPath);
          addedSources.push(readySource);
          for (const w of result.warnings) {
            warnings.push(`${sourceName}: ${w}`);
          }
        } catch (err) {
          if (err instanceof DblBridgeError && err.code === 'BRIDGE_UNAVAILABLE') {
            const needsBridgeSource: LibrarySourceConfig = {
              id: sourceId,
              name: sourceName,
              kind: 'sqlite_dbl',
              format,
              scope: 'global',
              enabled: true,
              location: dblConfig.safeLocation,
              hasCredentials: dblConfig.hasCredentials,
              ...(dblConfig.description ? { description: dblConfig.description } : {}),
              itemCount: 0,
              updatedAt: nowIso,
              status: 'needs_bridge',
              error: `DB bridge (/api/dbl) is unavailable (${err.message}). ${dblConfig.libraries.length} table(s) detected in ${basenameOf(dblPath)}.`,
            };
            await this.commitGlobalSource(needsBridgeSource, [], []);
            await persistHandleForPath(sourceId, dblPath);
            addedSources.push(needsBridgeSource);
            warnings.push(
              `${sourceName}: DB bridge unavailable (${dblConfig.libraries.length} table(s) detected).`,
            );
          } else {
            const errMsg = err instanceof Error ? err.message : String(err);
            const failedSource: LibrarySourceConfig = {
              id: sourceId,
              name: sourceName,
              kind: 'sqlite_dbl',
              format,
              scope: 'global',
              enabled: true,
              location: dblConfig.safeLocation,
              hasCredentials: dblConfig.hasCredentials,
              ...(dblConfig.description ? { description: dblConfig.description } : {}),
              itemCount: 0,
              updatedAt: nowIso,
              status: 'error',
              error: errMsg,
            };
            await this.commitGlobalSource(failedSource, [], []);
            await persistHandleForPath(sourceId, dblPath);
            addedSources.push(failedSource);
            warnings.push(`${sourceName}: ${errMsg}`);
          }
        }
        continue;
      }

      if (dblConfig.driverKind === 'odbc_other') {
        const odbcSource: LibrarySourceConfig = {
          id: sourceId,
          name: sourceName,
          kind: 'sqlite_dbl',
          format: 'odbc_dbl',
          scope: 'global',
          enabled: true,
          location: dblConfig.safeLocation,
          hasCredentials: dblConfig.hasCredentials,
          ...(dblConfig.description ? { description: dblConfig.description } : {}),
          itemCount: 0,
          updatedAt: nowIso,
          status: 'needs_bridge',
          error: `Unsupported remote ODBC driver in ${basenameOf(dblPath)} (PostgreSQL/MySQL only). ${dblConfig.libraries.length} table(s) detected.`,
        };
        await this.commitGlobalSource(odbcSource, [], []);
        await persistHandleForPath(sourceId, dblPath);
        addedSources.push(odbcSource);
        warnings.push(
          `${sourceName}: unsupported remote ODBC driver (${dblConfig.libraries.length} table(s) detected).`,
        );
        continue;
      }

      const matchedSqPath = pickMatchingSqlite(dblPath, dblConfig);
      if (!matchedSqPath) {
        const needsDbSource: LibrarySourceConfig = {
          id: sourceId,
          name: sourceName,
          kind: 'sqlite_dbl',
          format: 'sqlite_dbl',
          scope: 'global',
          enabled: true,
          location: formatLoc(dblPath),
          ...(dblConfig.description ? { description: dblConfig.description } : {}),
          itemCount: 0,
          updatedAt: nowIso,
          status: 'needs_db',
          error: dblConfig.databaseFilename
            ? `Attach SQLite database file "${dblConfig.databaseFilename}"`
            : 'Attach SQLite database file (.sqlite, .db, .sqlite3)',
        };
        await this.commitGlobalSource(needsDbSource, [], []);
        await persistHandleForPath(sourceId, dblPath);
        addedSources.push(needsDbSource);
        warnings.push(`${sourceName}: waiting for SQLite database attachment.`);
        continue;
      }

      matchedSqlitePaths.add(matchedSqPath);
      const sqBytes = params.files.get(matchedSqPath)!;
      await this.cache.putBlob(`${sourceId}::sqlite`, sqBytes);

      try {
        const entries = await queryKicadDblDatabase(sqBytes, dblConfig, {
          sourceId,
          sourceName,
          scope: 'global',
          path: formatLoc(dblPath),
        });
        const readySource: LibrarySourceConfig = {
          id: sourceId,
          name: sourceName,
          kind: 'sqlite_dbl',
          format: 'sqlite_dbl',
          scope: 'global',
          enabled: true,
          location: `${formatLoc(dblPath)} (${basenameOf(matchedSqPath)})`,
          ...(dblConfig.description ? { description: dblConfig.description } : {}),
          itemCount: entries.length,
          updatedAt: nowIso,
          status: 'ready',
        };
        await this.commitGlobalSource(readySource, entries, []);
        await persistHandleForPath(sourceId, dblPath);
        addedSources.push(readySource);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const failedSource: LibrarySourceConfig = {
          id: sourceId,
          name: sourceName,
          kind: 'sqlite_dbl',
          format: 'sqlite_dbl',
          scope: 'global',
          enabled: true,
          location: formatLoc(dblPath),
          ...(dblConfig.description ? { description: dblConfig.description } : {}),
          itemCount: 0,
          updatedAt: nowIso,
          status: 'error',
          error: errMsg,
        };
        await this.commitGlobalSource(failedSource, [], []);
        await persistHandleForPath(sourceId, dblPath);
        addedSources.push(failedSource);
        warnings.push(`${sourceName}: ${errMsg}`);
      }
    }

    for (const sqPath of sqlitePaths) {
      if (matchedSqlitePaths.has(sqPath)) continue;
      const sqBytes = params.files.get(sqPath);
      if (!sqBytes) continue;

      const fileStem = stripExt(basenameOf(sqPath), /\.(?:sqlite|db|sqlite3)$/i);
      const sourceName = params.overrideName || fileStem;
      const sourceId = makeGlobalSourceId('sqlite_dbl', sourceName);

      await this.cache.putBlob(`${sourceId}::sqlite`, sqBytes);

      try {
        const entries = await autoDiscoverSqliteDatabase(sqBytes, {
          sourceId,
          sourceName,
          scope: 'global',
          path: formatLoc(sqPath),
        });
        const source: LibrarySourceConfig = {
          id: sourceId,
          name: sourceName,
          kind: 'sqlite_dbl',
          format: 'sqlite_auto',
          scope: 'global',
          enabled: true,
          location: formatLoc(sqPath),
          itemCount: entries.length,
          updatedAt: nowIso,
          status: 'ready',
        };
        await this.commitGlobalSource(source, entries, []);
        await persistHandleForPath(sourceId, sqPath);
        addedSources.push(source);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const failedSource: LibrarySourceConfig = {
          id: sourceId,
          name: sourceName,
          kind: 'sqlite_dbl',
          format: 'sqlite_auto',
          scope: 'global',
          enabled: true,
          location: formatLoc(sqPath),
          itemCount: 0,
          updatedAt: nowIso,
          status: 'error',
          error: errMsg,
        };
        await this.commitGlobalSource(failedSource, [], []);
        await persistHandleForPath(sourceId, sqPath);
        addedSources.push(failedSource);
        warnings.push(`${sourceName}: ${errMsg}`);
      }
    }

    // 4. .kicad_httplib files
    for (const httpPath of allPaths) {
      if (!isHttplibFilename(httpPath)) continue;
      const bytes = params.files.get(httpPath);
      if (!bytes) continue;

      const fileStem = stripExt(basenameOf(httpPath), /\.kicad_httplib$/i);
      let cfg;
      try {
        cfg = parseKicadHttplibConfig(utf8Decoder.decode(bytes));
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const sourceId = makeGlobalSourceId('http', fileStem);
        const failedSource: LibrarySourceConfig = {
          id: sourceId,
          name: params.overrideName || fileStem,
          kind: 'http',
          format: 'httplib',
          scope: 'global',
          enabled: true,
          location: formatLoc(httpPath),
          itemCount: 0,
          updatedAt: nowIso,
          status: 'error',
          error: errMsg,
        };
        await this.commitGlobalSource(failedSource, [], []);
        addedSources.push(failedSource);
        warnings.push(`${httpPath}: ${errMsg}`);
        continue;
      }

      const sourceName = params.overrideName || cfg.name || fileStem;
      const sourceId = makeGlobalSourceId('http', sourceName);
      const authBlob: StoredHttpAuthBlob = {
        url: cfg.rootUrl,
        ...(cfg.token ? { token: cfg.token } : {}),
        authScheme: cfg.authScheme,
      };
      await this.cache.putBlob(`${sourceId}::http-auth`, JSON.stringify(authBlob));

      try {
        const catalog = await fetchHttpLibraryCatalog({
          url: cfg.rootUrl,
          token: cfg.token,
          authScheme: cfg.authScheme,
          sourceId,
          sourceName,
          scope: 'global',
          timeoutMs: cfg.timeoutMs,
        });
        const readySource: LibrarySourceConfig = {
          id: sourceId,
          name: sourceName,
          kind: 'http',
          format: 'httplib',
          scope: 'global',
          enabled: true,
          location: cfg.rootUrl,
          ...(cfg.description ? { description: cfg.description } : {}),
          itemCount: catalog.entries.length,
          updatedAt: nowIso,
          status: 'ready',
          hasToken: Boolean(cfg.token),
        };
        await this.commitGlobalSource(readySource, catalog.entries, []);
        addedSources.push(readySource);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const errSource: LibrarySourceConfig = {
          id: sourceId,
          name: sourceName,
          kind: 'http',
          format: 'httplib',
          scope: 'global',
          enabled: true,
          location: cfg.rootUrl,
          ...(cfg.description ? { description: cfg.description } : {}),
          itemCount: 0,
          updatedAt: nowIso,
          status: 'error',
          error: errMsg,
          hasToken: Boolean(cfg.token),
        };
        await this.commitGlobalSource(errSource, [], []);
        addedSources.push(errSource);
        warnings.push(`${sourceName}: ${errMsg}`);
      }
    }

    // 5. Unresolved entries from sym-lib-table / fp-lib-table
    for (const item of tableRows) {
      const resolvedInBatch =
        item.resolved !== null &&
        (item.tableKind === 'sym'
          ? params.files.has(item.resolved)
          : hasDirInBatch(item.resolved));

      if (resolvedInBatch) continue;
      if (this.matchesExistingGlobalSource(item.row)) continue;

      const kind: LibrarySourceKind = item.tableKind === 'sym' ? 'kicad_sym' : 'kicad_pretty';
      const format: LibrarySourceFormat =
        item.tableKind === 'sym' ? 'sym_lib_table' : 'fp_lib_table';
      const enabled = !item.row.disabled;
      const sourceId = makeGlobalSourceId(kind, item.row.name);

      const missingSource: LibrarySourceConfig = {
        id: sourceId,
        name: item.row.name,
        kind,
        format,
        scope: 'global',
        enabled,
        location: item.row.uri,
        ...(item.row.descr ? { description: item.row.descr } : {}),
        itemCount: 0,
        updatedAt: nowIso,
        status: enabled ? 'missing_local' : 'disabled',
      };
      await this.commitGlobalSource(missingSource, [], []);
      addedSources.push(missingSource);
    }

    return { addedSources, warnings, skippedFiles };
  }

  private async indexAndStoreGlobalFolder(params: {
    sourceId: string;
    name: string;
    kind: LibrarySourceKind;
    location: string;
    files: ReadonlyMap<string, Uint8Array>;
    enabled: boolean;
  }): Promise<LibrarySourceConfig> {
    const entries: IndexedLibraryEntry[] = [];
    const sexprs: Array<{ key: string; sourceId: string; sexpr: string }> = [];

    const allPaths = Array.from(params.files.keys()).sort((a, b) => a.localeCompare(b));
    const mappedSymNicknames = new Map<string, string>();
    const mappedFpNicknames = new Map<string, string>();
    const disabledSymPaths = new Set<string>();
    const disabledFpDirs = new Set<string>();

    for (const p of allPaths) {
      const base = basenameOf(p).toLowerCase();
      if (base !== 'sym-lib-table' && base !== 'fp-lib-table') continue;
      const tableDir = dirnameOf(p);
      const bytes = params.files.get(p);
      if (!bytes) continue;
      for (const row of parseKiCadLibTable(utf8Decoder.decode(bytes))) {
        const resolved = resolveProjectUri(tableDir, row.uri, '');
        if (!resolved) continue;
        if (row.disabled) {
          if (base === 'sym-lib-table') disabledSymPaths.add(resolved);
          else disabledFpDirs.add(resolved);
          continue;
        }
        if (base === 'sym-lib-table') {
          mappedSymNicknames.set(resolved, row.name);
        } else {
          mappedFpNicknames.set(resolved, row.name);
        }
      }
    }

    for (const p of allPaths) {
      const bytes = params.files.get(p);
      if (!bytes) continue;

      if (isSymFilename(p)) {
        if (disabledSymPaths.has(p)) continue;
        const libName = mappedSymNicknames.get(p) ?? stripExt(basenameOf(p), /\.kicad_sym$/i);
        const indexed = indexSymFileContent({
          sourceId: params.sourceId,
          sourceName: params.name,
          scope: 'global',
          libraryName: libName,
          path: p,
          text: utf8Decoder.decode(bytes),
        });
        entries.push(...indexed.entries);
        sexprs.push(...indexed.sexprs);
      } else if (isLegacyLibFilename(p)) {
        if (disabledSymPaths.has(p)) continue;
        const libName = mappedSymNicknames.get(p) ?? stripExt(basenameOf(p), /\.lib$/i);
        const indexed = indexLegacyLibFileContent({
          sourceId: params.sourceId,
          sourceName: params.name,
          scope: 'global',
          libraryName: libName,
          path: p,
          text: utf8Decoder.decode(bytes),
        });
        entries.push(...indexed.entries);
        sexprs.push(...indexed.sexprs);
      } else if (isModFilename(p)) {
        const segments = p.split('/');
        let prettyDir: string | null = null;
        for (let i = segments.length - 2; i >= 0; i -= 1) {
          if (/\.pretty$/i.test(segments[i])) {
            prettyDir = segments.slice(0, i + 1).join('/');
            break;
          }
        }
        if (prettyDir && disabledFpDirs.has(prettyDir)) continue;
        const libName =
          (prettyDir ? mappedFpNicknames.get(prettyDir) : undefined) ??
          extractPrettyLibName(p, params.name);
        const indexed = indexModFileContent({
          sourceId: params.sourceId,
          sourceName: params.name,
          scope: 'global',
          libraryName: libName,
          path: p,
          text: utf8Decoder.decode(bytes),
        });
        entries.push(...indexed.entries);
        sexprs.push(...indexed.sexprs);
      }
    }

    const source: LibrarySourceConfig = {
      id: params.sourceId,
      name: params.name,
      kind: params.kind,
      scope: 'global',
      enabled: params.enabled,
      location: params.location,
      itemCount: entries.length,
      updatedAt: new Date().toISOString(),
      status: params.enabled ? 'ready' : 'disabled',
    };

    await this.commitGlobalSource(source, entries, sexprs);
    return source;
  }

  private async indexAndStoreSingleGlobalFile(params: {
    sourceId?: string;
    sourceName?: string;
    fileName: string;
    location: string;
    bytes: Uint8Array;
    enabled?: boolean;
  }): Promise<LibrarySourceConfig | null> {
    const text = utf8Decoder.decode(params.bytes);
    const enabled = params.enabled ?? true;
    let kind: LibrarySourceKind;
    let format: LibrarySourceFormat;
    let entries: IndexedLibraryEntry[] = [];
    let sexprs: Array<{ key: string; sourceId: string; sexpr: string }> = [];
    let sourceId = params.sourceId;
    const sourceName = params.sourceName ?? params.fileName;

    if (isSymFilename(params.fileName)) {
      kind = 'kicad_sym';
      format = 'kicad_sym';
      sourceId = sourceId ?? makeGlobalSourceId(kind, params.fileName);
      const libName =
        params.sourceName && !isSymFilename(params.sourceName)
          ? params.sourceName
          : stripExt(basenameOf(params.fileName), /\.kicad_sym$/i);
      const indexed = indexSymFileContent({
        sourceId,
        sourceName,
        scope: 'global',
        libraryName: libName,
        path: params.fileName,
        text,
      });
      entries = indexed.entries;
      sexprs = indexed.sexprs;
    } else if (isLegacyLibFilename(params.fileName)) {
      kind = 'kicad_lib';
      format = 'kicad_lib';
      sourceId = sourceId ?? makeGlobalSourceId(kind, params.fileName);
      const libName =
        params.sourceName && !isLegacyLibFilename(params.sourceName)
          ? params.sourceName
          : stripExt(basenameOf(params.fileName), /\.lib$/i);
      const indexed = indexLegacyLibFileContent({
        sourceId,
        sourceName,
        scope: 'global',
        libraryName: libName,
        path: params.fileName,
        text,
      });
      entries = indexed.entries;
      sexprs = indexed.sexprs;
    } else if (isModFilename(params.fileName)) {
      kind = 'kicad_pretty';
      format = 'kicad_mod';
      sourceId = sourceId ?? makeGlobalSourceId(kind, params.fileName);
      const libName = extractPrettyLibName(params.location, 'Local');
      const indexed = indexModFileContent({
        sourceId,
        sourceName,
        scope: 'global',
        libraryName: libName,
        path: params.fileName,
        text,
      });
      entries = indexed.entries;
      sexprs = indexed.sexprs;
    } else {
      return null;
    }

    const source: LibrarySourceConfig = {
      id: sourceId,
      name: sourceName,
      kind,
      format,
      scope: 'global',
      enabled,
      location: params.location,
      itemCount: entries.length,
      updatedAt: new Date().toISOString(),
      status: enabled ? 'ready' : 'disabled',
    };

    await this.commitGlobalSource(source, entries, sexprs);
    return source;
  }

  private async commitGlobalSource(
    source: LibrarySourceConfig,
    entries: IndexedLibraryEntry[],
    sexprs: Array<{ key: string; sourceId: string; sexpr: string }>,
  ): Promise<void> {
    const existingIdx = this.globalSources.findIndex((s) => s.id === source.id);
    if (existingIdx >= 0) {
      this.globalSources[existingIdx] = source;
    } else {
      this.globalSources.push(source);
    }

    this.globalEntriesBySource.set(source.id, entries.map(cloneEntry));
    for (const key of Array.from(this.globalSexprs.keys())) {
      if (key.startsWith(`${source.id}::`)) {
        this.globalSexprs.delete(key);
      }
    }
    for (const item of sexprs) {
      this.globalSexprs.set(item.key, item.sexpr);
    }

    await this.cache.deleteSexprsForSource(source.id);
    await Promise.all([
      this.cache.putSexprs(sexprs),
      this.cache.replaceEntriesForSource(source.id, entries),
      this.cache.putSource(source),
    ]);
  }
}

// ============================================================================
// 4. BaseLibraryProvider (implements LibraryProvider)
// ============================================================================

const STANDARD_BASE_FIELDS: LibraryFieldDef[] = [
  { id: 'Description', label: 'Description', groupable: false, defaultVisible: true },
  { id: 'Value', label: 'Value', groupable: false, defaultVisible: true },
  { id: 'Footprint', label: 'Footprint', groupable: false, defaultVisible: false },
  { id: 'Datasheet', label: 'Datasheet', groupable: false, defaultVisible: false },
  { id: 'Kind', label: 'Type', groupable: true, defaultVisible: false },
  { id: 'Library', label: 'Library', groupable: true, defaultVisible: true },
  { id: 'Folder', label: 'Folder', groupable: true, defaultVisible: false },
  { id: 'Scope', label: 'Scope', groupable: true, defaultVisible: true },
  { id: 'Mount', label: 'Mount', groupable: true, defaultVisible: false },
  { id: 'Pads', label: 'Pads', groupable: true, defaultVisible: false },
  { id: 'Tags', label: 'Tags', groupable: false, defaultVisible: false },
];

function classifyEntryKindLabel(
  entry: IndexedLibraryEntry,
  source?: LibrarySourceConfig,
): string {
  if (entry.itemKind === 'symbol') return 'Symbols';
  if (entry.itemKind === 'footprint') return 'Footprints';
  if (source?.format === 'postgres_dbl') return 'PostgreSQL DB';
  if (source?.format === 'mysql_dbl') return 'MySQL DB';
  if (source?.kind === 'sqlite_dbl') return 'SQLite DB';
  if (source?.kind === 'http') return 'HTTP';
  return 'Components';
}

function extractEntryFolderGroup(
  entry: IndexedLibraryEntry,
  source?: LibrarySourceConfig,
): string {
  const raw = (source?.location ?? entry.path ?? '').replaceAll('\\', '/').trim();
  if (!raw || /^(?:https?|postgresql|mysql|odbc):\/\//i.test(raw)) {
    return source?.name || entry.libraryName || 'Root';
  }
  const parts = raw.split('/').filter(Boolean);
  if (parts.length <= 1) {
    return 'Root';
  }
  // Drop filename (and .pretty directory segment) to show meaningful parent folder
  const dirParts = parts.slice(0, -1);
  if (dirParts.length > 1 && /\.pretty$/i.test(dirParts[dirParts.length - 1])) {
    dirParts.pop();
  }
  return dirParts.join('/') || parts[0];
}

function matchesLibraryQuery(
  record: LibraryRecord,
  params: { search?: string; filters?: Record<string, string> },
): boolean {
  if (params.filters) {
    for (const [key, expected] of Object.entries(params.filters)) {
      if (!expected) continue;
      const actual = record.fields[key] ?? '';
      if (actual.toLocaleLowerCase() !== expected.toLocaleLowerCase()) {
        return false;
      }
    }
  }
  const q = params.search?.trim().toLocaleLowerCase();
  if (!q) return true;
  const haystack = [
    record.id,
    record.name,
    record.refPrefix,
    record.sourceName ?? '',
    record.symbolLibId ?? '',
    record.footprintLibId ?? '',
    ...Object.values(record.fields),
  ]
    .join(' ')
    .toLocaleLowerCase();
  return haystack.includes(q);
}

export interface BaseLibraryProviderOptions {
  /** Include built-in demo standard parts in query() results (default true for backwards compatibility). */
  includeStandardFallback?: boolean;
}

export class BaseLibraryProvider implements LibraryProvider {
  readonly id = 'base-libraries';
  readonly label = 'KiCad Base Libraries';
  readonly scope = 'global' as const;

  private readonly standardProvider: StandardLibraryProvider;
  private readonly includeStandardFallback: boolean;

  constructor(
    private readonly registry: BaseLibraryRegistry,
    standardProvider?: StandardLibraryProvider,
    options?: BaseLibraryProviderOptions,
  ) {
    this.standardProvider = standardProvider ?? new StandardLibraryProvider();
    this.includeStandardFallback = options?.includeStandardFallback ?? true;
  }

  async listFields(): Promise<LibraryFieldDef[]> {
    const defs: LibraryFieldDef[] = STANDARD_BASE_FIELDS.map((f) => ({ ...f }));
    const seen = new Set(defs.map((f) => f.id));

    for (const entry of this.registry.getIndexedEntries()) {
      for (const key of Object.keys(entry.fields)) {
        if (!key || UNSAFE_KEYS.has(key) || seen.has(key)) continue;
        seen.add(key);
        defs.push({
          id: key,
          label: key,
          groupable: true,
          defaultVisible: false,
        });
      }
    }

    return defs;
  }

  private async collectAllRecords(signal?: AbortSignal): Promise<LibraryRecord[]> {
    throwIfAborted(signal);
    const records: LibraryRecord[] = [];
    const entries = this.registry.getIndexedEntries();
    const sourcesById = new Map<string, LibrarySourceConfig>();
    for (const src of this.registry.getSources()) {
      sourcesById.set(src.id, src);
    }

    for (const entry of entries) {
      const cachedSexpr = this.registry.getSexprForEntrySync(entry);
      const source = sourcesById.get(entry.sourceId);
      const fields = cloneFields(entry.fields);
      if (!fields.Kind) {
        setSafeField(fields, 'Kind', classifyEntryKindLabel(entry, source));
      }
      if (!fields.Folder) {
        setSafeField(fields, 'Folder', extractEntryFolderGroup(entry, source));
      }
      const rec: LibraryRecord = {
        id: entry.id,
        providerId: this.id,
        name: entry.name,
        refPrefix: entry.refPrefix,
        ...(entry.symbolLibId ? { symbolLibId: entry.symbolLibId } : {}),
        ...(entry.footprintLibId ? { footprintLibId: entry.footprintLibId } : {}),
        fields,
        scope: entry.scope,
        sourceId: entry.sourceId,
        sourceName: entry.sourceName,
        itemKind: entry.itemKind,
        ...(entry.itemKind === 'symbol' && cachedSexpr ? { symbolSexpr: cachedSexpr } : {}),
        ...(entry.itemKind === 'footprint' && cachedSexpr ? { footprintSexpr: cachedSexpr } : {}),
      };
      records.push(rec);
    }

    if (this.includeStandardFallback) {
      const stdRecords = await this.standardProvider.query({}, signal);
      for (const std of stdRecords) {
        if (std.fields.Scope === 'Project') continue;
        const fields = cloneFields(std.fields);
        if (!fields.Kind) {
          setSafeField(fields, 'Kind', 'Standard');
        }
        if (!fields.Library) {
          const lib = (std.symbolLibId ?? std.id).split(':')[0] || 'Standard';
          setSafeField(fields, 'Library', lib);
        }
        if (!fields.Folder) {
          setSafeField(fields, 'Folder', 'Standard');
        }
        if (!fields.Scope) {
          setSafeField(fields, 'Scope', 'Standard');
        }
        if (!fields.Value) {
          setSafeField(fields, 'Value', std.name);
        }
        records.push({
          ...std,
          providerId: this.id,
          fields,
          scope: 'standard',
          sourceId: 'standard',
          sourceName: 'Standard',
          itemKind: 'part',
        });
      }
    }

    records.sort((a, b) => {
      const kCmp = (a.fields.Kind ?? '').localeCompare(b.fields.Kind ?? '', undefined, {
        numeric: true,
        sensitivity: 'base',
      });
      if (kCmp !== 0) return kCmp;
      const lCmp = (a.fields.Library ?? '').localeCompare(b.fields.Library ?? '', undefined, {
        numeric: true,
        sensitivity: 'base',
      });
      if (lCmp !== 0) return lCmp;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });

    return records;
  }

  async query(
    params: { search?: string; filters?: Record<string, string>; limit?: number },
    signal?: AbortSignal,
  ): Promise<LibraryRecord[]> {
    const all = await this.collectAllRecords(signal);
    throwIfAborted(signal);
    const matched = all.filter((rec) => matchesLibraryQuery(rec, params));
    const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : matched.length;
    return matched.slice(0, limit);
  }

  async getPreview(
    recordId: string,
    signal?: AbortSignal,
  ): Promise<{ symbolSvg?: string; footprintSvg?: string }> {
    throwIfAborted(signal);
    const all = await this.collectAllRecords(signal);
    const record = all.find((r) => r.id === recordId);
    if (!record) {
      throw new Error(`Library record not found: ${recordId}`);
    }

    let symbolSvg: string | undefined;
    let footprintSvg: string | undefined;

    if (record.scope === 'standard') {
      const symId = record.symbolLibId ?? record.id;
      const symResolved = await this.registry.resolveSymbolSexprWithTier(symId);
      throwIfAborted(signal);
      if (symResolved && symResolved.tier !== 'standard') {
        symbolSvg = renderSymbolSvgPreview(symResolved.sexpr, undefined, record.name) ?? undefined;
      }

      if (record.footprintLibId) {
        const fpResolved = await this.registry.resolveFootprintSexprWithTier(record.footprintLibId);
        throwIfAborted(signal);
        if (fpResolved && fpResolved.tier !== 'standard') {
          footprintSvg = renderFootprintSvgPreview(fpResolved.sexpr) ?? undefined;
        }
      }

      if ((!symbolSvg || !footprintSvg) && this.standardProvider.getPreview) {
        const fallback = await this.standardProvider.getPreview(record.id, signal);
        symbolSvg = symbolSvg ?? fallback.symbolSvg;
        footprintSvg = footprintSvg ?? fallback.footprintSvg;
      }

      return {
        ...(symbolSvg ? { symbolSvg } : {}),
        ...(footprintSvg ? { footprintSvg } : {}),
      };
    }

    const symLibId = record.symbolLibId;
    if (symLibId || record.symbolSexpr) {
      let symSexpr = record.symbolSexpr ?? null;
      if (!symSexpr && symLibId) {
        symSexpr = await this.registry.resolveSymbolSexpr(symLibId);
        throwIfAborted(signal);
      }
      if (symSexpr) {
        const targetSymName =
          record.itemKind === 'part' && symLibId
            ? symLibId.includes(':')
              ? symLibId.split(':').at(-1)
              : symLibId
            : record.name;
        symbolSvg = renderSymbolSvgPreview(symSexpr, undefined, targetSymName) ?? undefined;
      }
    }

    const fpLibId = record.footprintLibId;
    if (fpLibId || record.footprintSexpr) {
      let fpSexpr = record.footprintSexpr ?? null;
      if (!fpSexpr && fpLibId) {
        fpSexpr = await this.registry.resolveFootprintSexpr(fpLibId);
        throwIfAborted(signal);
      }
      if (fpSexpr) {
        footprintSvg = renderFootprintSvgPreview(fpSexpr) ?? undefined;
      }
    }

    return {
      ...(symbolSvg ? { symbolSvg } : {}),
      ...(footprintSvg ? { footprintSvg } : {}),
    };
  }

  async resolvePayload(recordId: string, signal?: AbortSignal): Promise<KiCadLibraryPayload> {
    throwIfAborted(signal);
    const all = await this.collectAllRecords(signal);
    const record = all.find((r) => r.id === recordId);
    if (!record) {
      throw new Error(`Library record not found: ${recordId}`);
    }

    let symbolData: string | undefined;
    let footprintData: string | undefined;

    if (record.symbolLibId) {
      symbolData = (await this.registry.resolveSymbolSexpr(record.symbolLibId)) ?? undefined;
      throwIfAborted(signal);
    }
    if (!symbolData && record.symbolSexpr) {
      symbolData = record.symbolSexpr;
    }

    if (record.footprintLibId) {
      footprintData = (await this.registry.resolveFootprintSexpr(record.footprintLibId)) ?? undefined;
      throwIfAborted(signal);
    }
    if (!footprintData && record.footprintSexpr) {
      footprintData = record.footprintSexpr;
    }

    if (record.scope === 'standard' && (!symbolData || !footprintData)) {
      const fallback = await this.standardProvider.resolvePayload(record.id, signal);
      symbolData = symbolData ?? fallback.symbolData;
      footprintData = footprintData ?? fallback.footprintData;
    }

    return {
      recordId: record.id,
      name: record.name,
      refPrefix: record.refPrefix,
      ...(record.symbolLibId ? { symbolLibId: record.symbolLibId } : {}),
      ...(record.footprintLibId ? { footprintLibId: record.footprintLibId } : {}),
      fields: cloneFields(record.fields),
      ...(symbolData ? { symbolData } : {}),
      ...(footprintData ? { footprintData } : {}),
    };
  }
}
