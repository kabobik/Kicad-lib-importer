import type {
  BaseLibraryResolver,
  KiCadLibraryPayload,
  LibraryFieldDef,
  LibraryManagerService,
  LibraryProvider,
  LibraryRecord,
  LibrarySourceConfig,
  LibrarySourceKind,
  LibrarySourceScope,
  LibrarySourceStatus,
} from '@kicad-web-gui/protocol';
import {
  parseKiCadLibTable,
  parseKiCadMod,
  parseKiCadSymLibrary,
  renderFootprintSvgPreview,
  renderSymbolSvgPreview,
  resolveProjectUri,
} from '@kicad-web-gui/core';
import { StandardLibraryProvider } from './libraries.js';

export const LIBRARY_CACHE_DB_NAME = 'kicad-web-gui-libraries';
export const LIBRARY_CACHE_DB_VERSION = 1;
export const LIBRARY_SOURCES_STORE = 'sources';
export const LIBRARY_ENTRIES_STORE = 'entries';
export const LIBRARY_SEXPRS_STORE = 'sexprs';
export const LIBRARY_HANDLES_STORE = 'handles';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();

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

type DirectoryPickerFn = (options?: {
  mode?: 'read' | 'readwrite';
}) => Promise<FsLibDirectoryHandleLike>;

type OpenFilePickerFn = (options?: {
  multiple?: boolean;
  excludeAcceptAllOption?: boolean;
  types?: Array<{
    description?: string;
    accept?: Record<string, string[]>;
  }>;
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

export interface BaseLibraryRegistryOptions {
  cache?: IndexedDbLibraryCache;
  standardProvider?: StandardLibraryProvider;
  getProjectFiles?: () => ReadonlyMap<string, Uint8Array> | undefined;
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

export function buildLibrarySexprCacheKey(
  sourceId: string,
  itemKind: 'symbol' | 'footprint' | 'part',
  libId: string,
): string {
  return `${sourceId}::${itemKind}::${libId}`;
}

function makeGlobalSourceId(kind: LibrarySourceKind, name: string): string {
  const slug = name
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

function shouldSkipPathSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return true;
  if (segment === '.git' || segment === 'node_modules') return true;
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

function isSupportedLibraryFilename(name: string): boolean {
  return /\.(?:kicad_sym|kicad_mod|kicad_dbl)$/i.test(name);
}

function isLibraryTableFilename(name: string): boolean {
  const base = basenameOf(name).toLowerCase();
  return base === 'sym-lib-table' || base === 'fp-lib-table';
}

// ============================================================================
// 1. IndexedDbLibraryCache
// ============================================================================

export class IndexedDbLibraryCache {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private readonly memorySources = new Map<string, LibrarySourceConfig>();
  private readonly memoryEntries = new Map<string, IndexedLibraryEntry>();
  private readonly memorySexprs = new Map<string, StoredSexprRecord>();
  private readonly memoryHandles = new Map<string, StoredLibraryHandle>();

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

  async getHandle(sourceId: string): Promise<StoredLibraryHandle | null> {
    try {
      const res = await this.runStoreRequest<unknown>(LIBRARY_HANDLES_STORE, 'readonly', (store) =>
        store.get(sourceId),
      );
      if (res.ok && res.value !== undefined && res.value !== null) {
        return res.value as StoredLibraryHandle;
      }
    } catch {
      // Fallback to in-memory handles map
    }
    return this.memoryHandles.get(sourceId) ?? null;
  }

  async putHandle(sourceId: string, handle: StoredLibraryHandle): Promise<void> {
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

  async clear(): Promise<void> {
    this.memorySources.clear();
    this.memoryEntries.clear();
    this.memorySexprs.clear();
    this.memoryHandles.clear();
    for (const storeName of [
      LIBRARY_SOURCES_STORE,
      LIBRARY_ENTRIES_STORE,
      LIBRARY_SEXPRS_STORE,
      LIBRARY_HANDLES_STORE,
    ]) {
      await this.runStoreTransaction(storeName, 'readwrite', (store) => {
        store.clear();
      });
    }
  }
}

// ============================================================================
// 2. Indexing Helpers (.kicad_sym, .kicad_mod, .kicad_dbl)
// ============================================================================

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
  const parsedSymbols = parseKiCadSymLibrary(params.text);
  const entries: IndexedLibraryEntry[] = [];
  const sexprs: Array<{ key: string; sourceId: string; sexpr: string }> = [];
  const seenIds = new Set<string>();

  for (const sym of parsedSymbols) {
    const libId = `${params.libraryName}:${sym.name}`;
    const entryId =
      params.scope === 'project'
        ? `ProjectSym:${libId}`
        : `GlobalSym:${params.sourceId}:${libId}`;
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
      setSafeField(fields, 'Value', sym.name);
    }
    setSafeField(fields, 'Library', params.libraryName);
    setSafeField(fields, 'Scope', params.scope === 'project' ? 'Project' : 'Global');

    const footprintProp = fields.Footprint?.trim() || undefined;
    const sexprKey = buildLibrarySexprCacheKey(params.sourceId, 'symbol', libId);

    entries.push({
      id: entryId,
      sourceId: params.sourceId,
      sourceName: params.sourceName,
      scope: params.scope,
      itemKind: 'symbol',
      name: sym.name,
      libraryName: params.libraryName,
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

function indexDblFileContent(params: {
  sourceId: string;
  sourceName: string;
  scope: LibrarySourceScope;
  path: string;
  text: string;
}): IndexedLibraryEntry[] {
  const fileStem = stripExt(basenameOf(params.path), /\.kicad_dbl$/i);
  let dblName = fileStem;
  let dblDescr = '';
  const tableNames: string[] = [];

  try {
    const parsed = JSON.parse(params.text) as {
      name?: unknown;
      description?: unknown;
      libraries?: Array<{ name?: unknown }>;
    };
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.name === 'string' && parsed.name.trim()) {
        dblName = parsed.name.trim();
      }
      if (typeof parsed.description === 'string' && parsed.description.trim()) {
        dblDescr = parsed.description.trim();
      }
      if (Array.isArray(parsed.libraries)) {
        for (const lib of parsed.libraries) {
          if (lib && typeof lib.name === 'string' && lib.name.trim()) {
            tableNames.push(lib.name.trim());
          }
        }
      }
    }
  } catch {
    // Keep metadata fallback even if .kicad_dbl JSON has syntax issues
  }

  const stageNote = 'Metadata indexed (SQLite querying in Stage 2D)';
  const targets = tableNames.length > 0 ? tableNames : [dblName];
  return targets.map((tableName, idx) => {
    const fields: Record<string, string> = {};
    setSafeField(fields, 'Description', dblDescr ? `${dblDescr} — ${stageNote}` : stageNote);
    setSafeField(fields, 'Library', dblName);
    setSafeField(fields, 'Type', 'sqlite_dbl');
    setSafeField(fields, 'Scope', params.scope === 'project' ? 'Project' : 'Global');
    return {
      id: `GlobalDBL:${params.sourceId}:${fileStem}:${idx}:${tableName}`,
      sourceId: params.sourceId,
      sourceName: params.sourceName,
      scope: params.scope,
      itemKind: 'part',
      name: tableName,
      libraryName: dblName,
      libId: `${dblName}:${tableName}`,
      refPrefix: 'U',
      fields,
      path: params.path,
    };
  });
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

  constructor(options?: BaseLibraryRegistryOptions) {
    this.cache = options?.cache ?? new IndexedDbLibraryCache();
    this.standardProvider = options?.standardProvider ?? new StandardLibraryProvider();
    if (options?.getProjectFiles) {
      this.syncProjectFiles(options.getProjectFiles());
    }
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
        if (!resolved) {
          continue;
        }
        if (isTableInclude && files.has(resolved)) {
          collectTableMappings(resolved, expectedKind, projectDir, visited);
          continue;
        }

        if (entry.disabled) {
          if (expectedKind === 'sym') {
            disabledSymPaths.add(resolved);
            this.projectSources.push({
              id: makeProjectSourceId('kicad_sym', entry.name, resolved),
              name: entry.name,
              kind: 'kicad_sym',
              scope: 'project',
              enabled: false,
              location: resolved,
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
              scope: 'project',
              enabled: false,
              location: resolved,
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

    // 1. Index .kicad_sym files
    for (const p of allPaths) {
      if (p.split('/').some((seg) => seg === '.git' || /^~.*\.lck$/i.test(seg))) continue;
      if (!/\.kicad_sym$/i.test(p)) continue;
      if (disabledSymPaths.has(p)) continue;

      const bytes = files.get(p);
      if (!bytes) continue;
      const text = utf8Decoder.decode(bytes);
      const fallbackLibName = stripExt(basenameOf(p), /\.kicad_sym$/i);
      const nicknames = mappedSymNicknames.get(p) ?? [fallbackLibName];

      for (const libName of nicknames) {
        const sourceId = makeProjectSourceId('kicad_sym', libName, p);
        const indexed = indexSymFileContent({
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
          kind: 'kicad_sym',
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
      if (!/\.kicad_mod$/i.test(p)) continue;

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

    this.notify();
  }

  // --------------------------------------------------------------------------
  // Global Hydration & Persistence
  // --------------------------------------------------------------------------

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
          const nextStatus: LibrarySourceStatus = !profSrc.enabled
            ? 'disabled'
            : cached.status === 'error'
              ? 'error'
              : cached.status === 'needs_reconnect' && entryCount === 0
                ? 'needs_reconnect'
                : 'ready';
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
          const uncached: LibrarySourceConfig = {
            ...cloneSourceConfig(profSrc),
            scope: 'global',
            status: profSrc.enabled ? 'needs_reconnect' : 'disabled',
          };
          reconciledById.set(uncached.id, uncached);
        }
      }
    }

    // Preserve any cached global sources not present in profileLibraries (e.g. fresh/unflushed profile)
    for (const [id, cached] of cachedById) {
      if (!reconciledById.has(id)) {
        const entryCount =
          this.globalEntriesBySource.get(cached.id)?.length ?? cached.itemCount ?? 0;
        const status: LibrarySourceStatus = !cached.enabled
          ? 'disabled'
          : cached.status === 'error'
            ? 'error'
            : cached.status === 'needs_reconnect' && entryCount === 0
              ? 'needs_reconnect'
              : 'ready';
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
    const filesMap = await this.readDirectoryHandleFiles(dirHandle);
    const kind: LibrarySourceKind = /\.pretty$/i.test(dirHandle.name) ? 'kicad_pretty' : 'folder';
    const sourceId = makeGlobalSourceId(kind, dirHandle.name);

    const source = await this.indexAndStoreGlobalFolder({
      sourceId,
      name: dirHandle.name,
      kind,
      location: dirHandle.name,
      files: filesMap,
      enabled: true,
    });
    await this.cache.putHandle(source.id, dirHandle);
    this.notify();
    return [cloneSourceConfig(source)];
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

    const handles = await picker({
      multiple: true,
      excludeAcceptAllOption: false,
      types: [
        {
          description: 'KiCad Library Files (.kicad_sym, .kicad_mod, .kicad_dbl)',
          accept: {
            'text/plain': ['.kicad_sym', '.kicad_mod'],
            'application/json': ['.kicad_dbl'],
          },
        },
      ],
    });

    const added: LibrarySourceConfig[] = [];
    for (const handle of handles) {
      if (!isSupportedLibraryFilename(handle.name)) continue;
      const file = await handle.getFile();
      const bytes = await readFileBytes(file);
      const source = await this.indexAndStoreSingleGlobalFile({
        fileName: handle.name,
        location: handle.name,
        bytes,
      });
      if (source) {
        await this.cache.putHandle(source.id, handle);
        added.push(cloneSourceConfig(source));
      }
    }

    if (added.length > 0) {
      this.notify();
    }
    return added;
  }

  async addFilesFromInput(
    filesInput: FileList | ReadonlyArray<FsLibFileLike>,
  ): Promise<LibrarySourceConfig[]> {
    const files: ReadonlyArray<FsLibFileLike> = Array.isArray(filesInput)
      ? (filesInput as ReadonlyArray<FsLibFileLike>)
      : Array.from(filesInput as ArrayLike<FsLibFileLike>);

    if (files.length === 0) {
      return [];
    }

    const folderBatches = new Map<string, Map<string, Uint8Array>>();
    const standaloneFiles: Array<{ name: string; bytes: Uint8Array }> = [];

    for (const file of files) {
      const relRaw = (file.webkitRelativePath ?? '').replaceAll('\\', '/').trim();
      if (relRaw && relRaw.includes('/')) {
        const parts = relRaw.split('/').filter(Boolean);
        if (parts.length < 2) continue;
        const rootFolder = parts[0];
        const innerPath = parts.slice(1).join('/');
        if (parts.slice(1).some(shouldSkipPathSegment)) continue;
        if (!isSupportedLibraryFilename(innerPath) && !isLibraryTableFilename(innerPath)) {
          continue;
        }
        const bytes = await readFileBytes(file);
        let map = folderBatches.get(rootFolder);
        if (!map) {
          map = new Map<string, Uint8Array>();
          folderBatches.set(rootFolder, map);
        }
        map.set(innerPath, bytes);
      } else {
        if (!isSupportedLibraryFilename(file.name)) continue;
        const bytes = await readFileBytes(file);
        standaloneFiles.push({ name: file.name, bytes });
      }
    }

    const added: LibrarySourceConfig[] = [];

    for (const [rootName, filesMap] of folderBatches) {
      const kind: LibrarySourceKind = /\.pretty$/i.test(rootName) ? 'kicad_pretty' : 'folder';
      const sourceId = makeGlobalSourceId(kind, rootName);
      const source = await this.indexAndStoreGlobalFolder({
        sourceId,
        name: rootName,
        kind,
        location: rootName,
        files: filesMap,
        enabled: true,
      });
      added.push(cloneSourceConfig(source));
    }

    for (const item of standaloneFiles) {
      const source = await this.indexAndStoreSingleGlobalFile({
        fileName: item.name,
        location: item.name,
        bytes: item.bytes,
      });
      if (source) {
        added.push(cloneSourceConfig(source));
      }
    }

    if (added.length > 0) {
      this.notify();
    }
    return added;
  }

  // --------------------------------------------------------------------------
  // Manage Global Sources (enable/disable, remove, reindex)
  // --------------------------------------------------------------------------

  async setSourceEnabled(id: string, enabled: boolean): Promise<void> {
    const idx = this.globalSources.findIndex((s) => s.id === id);
    if (idx < 0) return;

    const prev = this.globalSources[idx];
    const entryCount = this.globalEntriesBySource.get(id)?.length ?? prev.itemCount ?? 0;
    const nextStatus: LibrarySourceStatus = !enabled
      ? 'disabled'
      : prev.status === 'error'
        ? 'error'
        : prev.status === 'needs_reconnect' && entryCount === 0
          ? 'needs_reconnect'
          : 'ready';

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
      this.cache.deleteSource(id),
    ]);
    this.notify();
  }

  async reindexSource(id: string): Promise<void> {
    const idx = this.globalSources.findIndex((s) => s.id === id);
    if (idx < 0) return;

    const current = this.globalSources[idx];
    const handle = await this.cache.getHandle(id);
    if (!handle) {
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

    if (typeof handle.queryPermission === 'function') {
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
        return;
      }
    }

    this.globalSources[idx] = {
      ...current,
      status: 'indexing',
      error: undefined,
    };
    this.notify();

    try {
      if (handle.kind === 'directory') {
        const filesMap = await this.readDirectoryHandleFiles(handle);
        const kind: LibrarySourceKind = /\.pretty$/i.test(handle.name) ? 'kicad_pretty' : current.kind;
        await this.indexAndStoreGlobalFolder({
          sourceId: current.id,
          name: current.name,
          kind,
          location: current.location ?? handle.name,
          files: filesMap,
          enabled: current.enabled,
        });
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
  // Internal Global Indexing & Handle Walking
  // --------------------------------------------------------------------------

  private async readDirectoryHandleFiles(
    rootHandle: FsLibDirectoryHandleLike,
  ): Promise<Map<string, Uint8Array>> {
    const files = new Map<string, Uint8Array>();

    const walk = async (handle: FsLibDirectoryHandleLike, prefix: string): Promise<void> => {
      const iterEntries: AsyncIterable<[string, FsLibDirectoryHandleLike | FsLibFileHandleLike]> =
        typeof handle.entries === 'function'
          ? handle.entries()
          : {
              async *[Symbol.asyncIterator]() {
                if (typeof handle.values === 'function') {
                  for await (const child of handle.values()) {
                    yield [child.name, child];
                  }
                }
              },
            };

      for await (const [entryName, entry] of iterEntries) {
        if (shouldSkipPathSegment(entryName)) continue;
        const relPath = prefix ? `${prefix}/${entryName}` : entryName;
        if (entry.kind === 'directory') {
          await walk(entry, relPath);
        } else if (isSupportedLibraryFilename(entryName) || isLibraryTableFilename(entryName)) {
          const file = await entry.getFile();
          const bytes = await readFileBytes(file);
          files.set(relPath, bytes);
        }
      }
    };

    await walk(rootHandle, '');
    return files;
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

      if (/\.kicad_sym$/i.test(p)) {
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
      } else if (/\.kicad_mod$/i.test(p)) {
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
      } else if (/\.kicad_dbl$/i.test(p)) {
        const dblEntries = indexDblFileContent({
          sourceId: params.sourceId,
          sourceName: params.name,
          scope: 'global',
          path: p,
          text: utf8Decoder.decode(bytes),
        });
        entries.push(...dblEntries);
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
    let entries: IndexedLibraryEntry[] = [];
    let sexprs: Array<{ key: string; sourceId: string; sexpr: string }> = [];
    let sourceId = params.sourceId;
    const sourceName = params.sourceName ?? params.fileName;

    if (/\.kicad_sym$/i.test(params.fileName)) {
      kind = 'kicad_sym';
      sourceId = sourceId ?? makeGlobalSourceId(kind, params.fileName);
      const libName = stripExt(basenameOf(params.fileName), /\.kicad_sym$/i);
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
    } else if (/\.kicad_mod$/i.test(params.fileName)) {
      kind = 'kicad_pretty';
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
    } else if (/\.kicad_dbl$/i.test(params.fileName)) {
      kind = 'sqlite_dbl';
      sourceId = sourceId ?? makeGlobalSourceId(kind, params.fileName);
      entries = indexDblFileContent({
        sourceId,
        sourceName,
        scope: 'global',
        path: params.fileName,
        text,
      });
    } else {
      return null;
    }

    const source: LibrarySourceConfig = {
      id: sourceId,
      name: sourceName,
      kind,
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
  { id: 'Library', label: 'Library', groupable: true, defaultVisible: true },
  { id: 'Scope', label: 'Scope', groupable: true, defaultVisible: true },
  { id: 'Mount', label: 'Mount', groupable: true, defaultVisible: false },
  { id: 'Pads', label: 'Pads', groupable: true, defaultVisible: false },
  { id: 'Tags', label: 'Tags', groupable: false, defaultVisible: false },
];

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

export class BaseLibraryProvider implements LibraryProvider {
  readonly id = 'base-libraries';
  readonly label = 'KiCad Base Libraries';
  readonly scope = 'global' as const;

  private readonly standardProvider: StandardLibraryProvider;

  constructor(
    private readonly registry: BaseLibraryRegistry,
    standardProvider?: StandardLibraryProvider,
  ) {
    this.standardProvider = standardProvider ?? new StandardLibraryProvider();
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

    for (const entry of entries) {
      const cachedSexpr = this.registry.getSexprForEntrySync(entry);
      const rec: LibraryRecord = {
        id: entry.id,
        providerId: this.id,
        name: entry.name,
        refPrefix: entry.refPrefix,
        ...(entry.symbolLibId ? { symbolLibId: entry.symbolLibId } : {}),
        ...(entry.footprintLibId ? { footprintLibId: entry.footprintLibId } : {}),
        fields: cloneFields(entry.fields),
        scope: entry.scope,
        sourceId: entry.sourceId,
        sourceName: entry.sourceName,
        itemKind: entry.itemKind,
        ...(entry.itemKind === 'symbol' && cachedSexpr ? { symbolSexpr: cachedSexpr } : {}),
        ...(entry.itemKind === 'footprint' && cachedSexpr ? { footprintSexpr: cachedSexpr } : {}),
      };
      records.push(rec);
    }

    const stdRecords = await this.standardProvider.query({}, signal);
    for (const std of stdRecords) {
      if (std.fields.Scope === 'Project') continue;
      const fields = cloneFields(std.fields);
      if (!fields.Library) {
        const lib = (std.symbolLibId ?? std.id).split(':')[0] || 'Standard';
        setSafeField(fields, 'Library', lib);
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
        symbolSvg = renderSymbolSvgPreview(symSexpr, undefined, record.name) ?? undefined;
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
