import type {
  ProfileProvider,
  ProfileProviderKind,
  UserProfileV1,
} from '@kicad-web-gui/protocol';
import { normalizeUserProfile } from '@kicad-web-gui/core';

export const PROFILE_DB_NAME = 'kicad-web-gui-profile';
export const PROFILE_DB_VERSION = 1;
export const PROFILE_STORE_NAME = 'profile';
export const PROJECT_STATE_STORE_NAME = 'project_state';
export const PROFILE_STORAGE_KEY = 'user_profile_v1';

export const LOCAL_PROFILE_FILENAME = 'kicad-web-gui-profile.v1.json';
export const LOCAL_PROJECT_STATE_DIR = 'project-state';
export const DEFAULT_HTTP_PROFILE_TIMEOUT_MS = 10_000;

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export interface FsProfileWritableLike {
  write(data: Uint8Array | ArrayBuffer | string): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface FsProfileFileHandleLike {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<{
    text?: () => Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
  }>;
  createWritable(): Promise<FsProfileWritableLike>;
}

export interface FsProfileDirectoryHandleLike {
  readonly kind: 'directory';
  readonly name: string;
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<FsProfileDirectoryHandleLike>;
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<FsProfileFileHandleLike>;
  removeEntry(name: string): Promise<void>;
  queryPermission?(descriptor?: {
    mode?: 'read' | 'readwrite';
  }): Promise<'granted' | 'denied' | 'prompt'>;
  requestPermission?(descriptor?: {
    mode?: 'read' | 'readwrite';
  }): Promise<'granted' | 'denied' | 'prompt'>;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface HttpProfileProviderOptions {
  endpoint: string;
  headers?: Record<string, string>;
  withCredentials?: boolean;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export class ProfileProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileProviderError';
  }
}

export class ProfileAuthError extends ProfileProviderError {
  readonly status: number;

  constructor(message: string, status = 401) {
    super(message);
    this.name = 'ProfileAuthError';
    this.status = status;
  }
}

export class ProfileHttpError extends ProfileProviderError {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ProfileHttpError';
    this.status = status;
  }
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

function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'NotFoundError'
  );
}

export function sanitizeProfileProjectKey(projectKey: string): string {
  if (typeof projectKey !== 'string') {
    throw new ProfileProviderError('Project key must be a string.');
  }
  const trimmed = projectKey.trim();
  if (!trimmed || trimmed.includes('..')) {
    throw new ProfileProviderError(`Invalid project key: "${projectKey}"`);
  }
  const sanitized = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 120);
  if (!sanitized || sanitized === '.' || sanitized === '..' || sanitized.includes('..')) {
    throw new ProfileProviderError(`Invalid project key: "${projectKey}"`);
  }
  return sanitized;
}

function cloneProfile(profile: UserProfileV1): UserProfileV1 {
  return normalizeUserProfile(JSON.parse(JSON.stringify(profile)));
}

async function readHandleText(fileHandle: FsProfileFileHandleLike): Promise<string> {
  const file = await fileHandle.getFile();
  if (typeof file.text === 'function') {
    return await file.text();
  }
  const buf = await file.arrayBuffer();
  return utf8Decoder.decode(new Uint8Array(buf));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export class MemoryProfileProvider implements ProfileProvider {
  readonly id = 'memory-profile';
  readonly label = 'Memory Profile';
  readonly kind: ProfileProviderKind = 'memory';

  private storedProfile: UserProfileV1 | null;
  private readonly projectStates = new Map<string, string>();

  constructor(initialProfile: UserProfileV1 | null = null) {
    this.storedProfile = initialProfile ? cloneProfile(initialProfile) : null;
  }

  async loadProfile(signal?: AbortSignal): Promise<UserProfileV1 | null> {
    throwIfAborted(signal);
    return this.storedProfile ? cloneProfile(this.storedProfile) : null;
  }

  async saveProfile(profile: UserProfileV1, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    this.storedProfile = cloneProfile(profile);
  }

  async loadProjectLocalState(projectKey: string, signal?: AbortSignal): Promise<string | null> {
    throwIfAborted(signal);
    const safeKey = sanitizeProfileProjectKey(projectKey);
    return this.projectStates.get(safeKey) ?? null;
  }

  async saveProjectLocalState(
    projectKey: string,
    prlJson: string,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const safeKey = sanitizeProfileProjectKey(projectKey);
    this.projectStates.set(safeKey, prlJson);
  }

  async resetProfile(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    this.storedProfile = null;
  }
}

export class IndexedDbProfileProvider implements ProfileProvider {
  readonly id = 'indexeddb-profile';
  readonly label = 'IndexedDB Profile';
  readonly kind: ProfileProviderKind = 'indexeddb';

  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private fallbackProfile: UserProfileV1 | null = null;
  private readonly fallbackProjectStates = new Map<string, string>();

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
        const request = factory.open(PROFILE_DB_NAME, PROFILE_DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(PROFILE_STORE_NAME)) {
            db.createObjectStore(PROFILE_STORE_NAME);
          }
          if (!db.objectStoreNames.contains(PROJECT_STATE_STORE_NAME)) {
            db.createObjectStore(PROJECT_STATE_STORE_NAME);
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

  async loadProfile(signal?: AbortSignal): Promise<UserProfileV1 | null> {
    throwIfAborted(signal);
    const res = await this.runStoreRequest<unknown>(PROFILE_STORE_NAME, 'readonly', (store) =>
      store.get(PROFILE_STORAGE_KEY),
    );
    throwIfAborted(signal);
    if (!res.ok) {
      return this.fallbackProfile ? cloneProfile(this.fallbackProfile) : null;
    }
    if (res.value === undefined || res.value === null) {
      return null;
    }
    return normalizeUserProfile(res.value);
  }

  async saveProfile(profile: UserProfileV1, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const normalized = cloneProfile(profile);
    this.fallbackProfile = normalized;
    const res = await this.runStoreRequest<IDBValidKey>(
      PROFILE_STORE_NAME,
      'readwrite',
      (store) => store.put(normalized, PROFILE_STORAGE_KEY),
    );
    throwIfAborted(signal);
    void res;
  }

  async loadProjectLocalState(projectKey: string, signal?: AbortSignal): Promise<string | null> {
    throwIfAborted(signal);
    const safeKey = sanitizeProfileProjectKey(projectKey);
    const res = await this.runStoreRequest<unknown>(
      PROJECT_STATE_STORE_NAME,
      'readonly',
      (store) => store.get(safeKey),
    );
    throwIfAborted(signal);
    if (!res.ok) {
      return this.fallbackProjectStates.get(safeKey) ?? null;
    }
    return typeof res.value === 'string' ? res.value : null;
  }

  async saveProjectLocalState(
    projectKey: string,
    prlJson: string,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const safeKey = sanitizeProfileProjectKey(projectKey);
    this.fallbackProjectStates.set(safeKey, prlJson);
    const res = await this.runStoreRequest<IDBValidKey>(
      PROJECT_STATE_STORE_NAME,
      'readwrite',
      (store) => store.put(prlJson, safeKey),
    );
    throwIfAborted(signal);
    void res;
  }

  async resetProfile(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    this.fallbackProfile = null;
    const res = await this.runStoreRequest<undefined>(
      PROFILE_STORE_NAME,
      'readwrite',
      (store) => store.delete(PROFILE_STORAGE_KEY),
    );
    throwIfAborted(signal);
    void res;
  }
}

export class LocalDirProfileProvider implements ProfileProvider {
  readonly id = 'local-dir-profile';
  readonly label = 'Local Folder Profile';
  readonly kind: ProfileProviderKind = 'local-dir';

  constructor(private readonly dirHandle: FsProfileDirectoryHandleLike) {}

  private async ensurePermission(mode: 'read' | 'readwrite'): Promise<void> {
    if (typeof this.dirHandle.queryPermission !== 'function') {
      return;
    }
    const current = await this.dirHandle.queryPermission({ mode });
    if (current === 'granted') {
      return;
    }
    if (typeof this.dirHandle.requestPermission === 'function') {
      const requested = await this.dirHandle.requestPermission({ mode });
      if (requested !== 'granted') {
        throw new ProfileProviderError(
          `Permission (${mode}) to the local profile directory was denied.`,
        );
      }
      return;
    }
    if (current === 'denied') {
      throw new ProfileProviderError(
        `Permission (${mode}) to the local profile directory was denied.`,
      );
    }
  }

  private async writeTextFile(
    dir: FsProfileDirectoryHandleLike,
    fileName: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const fileHandle = await dir.getFileHandle(fileName, { create: true });
    throwIfAborted(signal);
    const writable = await fileHandle.createWritable();
    try {
      const bytes = utf8Encoder.encode(content);
      await writable.write(bytes);
      await writable.close();
    } catch (err) {
      await writable.abort?.(err).catch(() => {});
      throw err;
    }
  }

  async loadProfile(signal?: AbortSignal): Promise<UserProfileV1 | null> {
    throwIfAborted(signal);
    await this.ensurePermission('read');
    throwIfAborted(signal);

    let fileHandle: FsProfileFileHandleLike;
    try {
      fileHandle = await this.dirHandle.getFileHandle(LOCAL_PROFILE_FILENAME, { create: false });
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw err;
    }

    throwIfAborted(signal);
    const rawText = await readHandleText(fileHandle);
    throwIfAborted(signal);
    if (!rawText.trim()) {
      return null;
    }
    const parsed: unknown = JSON.parse(rawText);
    return normalizeUserProfile(parsed);
  }

  async saveProfile(profile: UserProfileV1, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await this.ensurePermission('readwrite');
    const normalized = cloneProfile(profile);
    await this.writeTextFile(
      this.dirHandle,
      LOCAL_PROFILE_FILENAME,
      JSON.stringify(normalized, null, 2),
      signal,
    );
  }

  async loadProjectLocalState(projectKey: string, signal?: AbortSignal): Promise<string | null> {
    throwIfAborted(signal);
    const safeKey = sanitizeProfileProjectKey(projectKey);
    await this.ensurePermission('read');
    throwIfAborted(signal);

    let stateDir: FsProfileDirectoryHandleLike;
    try {
      stateDir = await this.dirHandle.getDirectoryHandle(LOCAL_PROJECT_STATE_DIR, {
        create: false,
      });
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw err;
    }

    throwIfAborted(signal);
    let fileHandle: FsProfileFileHandleLike;
    try {
      fileHandle = await stateDir.getFileHandle(`${safeKey}.kicad_prl.json`, { create: false });
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw err;
    }

    throwIfAborted(signal);
    const text = await readHandleText(fileHandle);
    return text.trim().length > 0 ? text : null;
  }

  async saveProjectLocalState(
    projectKey: string,
    prlJson: string,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const safeKey = sanitizeProfileProjectKey(projectKey);
    await this.ensurePermission('readwrite');
    throwIfAborted(signal);

    const stateDir = await this.dirHandle.getDirectoryHandle(LOCAL_PROJECT_STATE_DIR, {
      create: true,
    });
    await this.writeTextFile(stateDir, `${safeKey}.kicad_prl.json`, prlJson, signal);
  }

  async resetProfile(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await this.ensurePermission('readwrite');
    throwIfAborted(signal);

    try {
      await this.dirHandle.removeEntry(LOCAL_PROFILE_FILENAME);
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw err;
      }
    }
  }
}

export class HttpProfileProvider implements ProfileProvider {
  readonly id = 'http-profile';
  readonly label = 'Remote Profile';
  readonly kind: ProfileProviderKind = 'http';

  readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly withCredentials: boolean;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: HttpProfileProviderOptions) {
    if (!options || typeof options.endpoint !== 'string') {
      throw new ProfileProviderError('HttpProfileProvider requires a valid endpoint string.');
    }
    const trimmed = options.endpoint.trim();
    if (!trimmed || trimmed.startsWith('//') || /[\r\n]/.test(trimmed)) {
      throw new ProfileProviderError(`Invalid profile endpoint: "${options.endpoint}"`);
    }
    if (trimmed.startsWith('/')) {
      let resolved: URL;
      try {
        resolved = new URL(trimmed, 'http://localhost');
      } catch {
        throw new ProfileProviderError(`Invalid profile endpoint: "${options.endpoint}"`);
      }
      if (resolved.origin !== 'http://localhost') {
        throw new ProfileProviderError(`Invalid profile endpoint: "${options.endpoint}"`);
      }
    } else {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new ProfileProviderError(`Invalid profile endpoint: "${options.endpoint}"`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ProfileProviderError(
          `Unsupported profile endpoint protocol "${parsed.protocol}": only http(s) or "/" relative paths are allowed.`,
        );
      }
    }
    const stripped = trimmed.replace(/\/+$/, '');
    this.endpoint = stripped;

    const cleanHeaders: Record<string, string> = {};
    if (options.headers) {
      for (const [key, val] of Object.entries(options.headers)) {
        if (UNSAFE_OBJECT_KEYS.has(key) || typeof val !== 'string') {
          continue;
        }
        if (/[\r\n]/.test(key) || /[\r\n]/.test(val)) {
          throw new ProfileProviderError(`Invalid header "${key}": CR/LF characters not allowed.`);
        }
        cleanHeaders[key] = val;
      }
    }
    this.headers = cleanHeaders;
    this.withCredentials = Boolean(options.withCredentials);
    this.timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_HTTP_PROFILE_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private buildUrl(suffix: string): string {
    return `${this.endpoint}${suffix}`;
  }

  private async request(
    url: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    throwIfAborted(signal);

    const controller = new AbortController();
    const onExternalAbort = (): void => {
      controller.abort(signal?.reason);
    };
    if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      const timeoutErr = new Error(`Profile request timed out after ${this.timeoutMs} ms`);
      timeoutErr.name = 'TimeoutError';
      controller.abort(timeoutErr);
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
        credentials: this.withCredentials ? 'include' : 'same-origin',
        cache: 'no-store',
        redirect: 'manual',
      });

      if (
        response.redirected ||
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400)
      ) {
        throw new ProfileAuthError(
          `Profile request redirected (HTTP ${response.status}); authentication may be required.`,
          response.status || 302,
        );
      }
      if (response.status === 401) {
        throw new ProfileAuthError('Authentication required for profile service (HTTP 401).', 401);
      }
      if (response.status === 403) {
        throw new ProfileAuthError('Permission denied by profile service (HTTP 403).', 403);
      }

      return response;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async loadProfile(signal?: AbortSignal): Promise<UserProfileV1 | null> {
    const response = await this.request(
      this.buildUrl('/profile'),
      {
        method: 'GET',
        headers: {
          ...this.headers,
          Accept: 'application/json',
        },
      },
      signal,
    );

    if (response.status === 404 || response.status === 204) {
      return null;
    }
    if (!response.ok) {
      throw new ProfileHttpError(
        `Failed to load remote profile (HTTP ${response.status}).`,
        response.status,
      );
    }

    const text = await response.text();
    if (!text.trim()) {
      return null;
    }
    const parsed: unknown = JSON.parse(text);
    return normalizeUserProfile(parsed);
  }

  async saveProfile(profile: UserProfileV1, signal?: AbortSignal): Promise<void> {
    const normalized = cloneProfile(profile);
    const response = await this.request(
      this.buildUrl('/profile'),
      {
        method: 'PUT',
        headers: {
          ...this.headers,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(normalized),
      },
      signal,
    );

    if (!response.ok) {
      throw new ProfileHttpError(
        `Failed to save remote profile (HTTP ${response.status}).`,
        response.status,
      );
    }
  }

  async resetProfile(signal?: AbortSignal): Promise<void> {
    const response = await this.request(
      this.buildUrl('/profile'),
      {
        method: 'DELETE',
        headers: {
          ...this.headers,
          Accept: 'application/json',
        },
      },
      signal,
    );

    if (response.status === 404 || response.status === 204 || response.ok) {
      return;
    }
    throw new ProfileHttpError(
      `Failed to reset remote profile (HTTP ${response.status}).`,
      response.status,
    );
  }

  async loadProjectLocalState(projectKey: string, signal?: AbortSignal): Promise<string | null> {
    const safeKey = sanitizeProfileProjectKey(projectKey);
    const response = await this.request(
      this.buildUrl(`/projects/${encodeURIComponent(safeKey)}/local-state`),
      {
        method: 'GET',
        headers: {
          ...this.headers,
          Accept: 'application/json',
        },
      },
      signal,
    );

    if (response.status === 404 || response.status === 204) {
      return null;
    }
    if (!response.ok) {
      throw new ProfileHttpError(
        `Failed to load project local state (HTTP ${response.status}).`,
        response.status,
      );
    }

    const text = await response.text();
    if (!text.trim()) {
      return null;
    }

    const parsed: unknown = JSON.parse(text);
    if (isPlainObject(parsed)) {
      if (typeof parsed.prlJson === 'string') {
        return parsed.prlJson;
      }
      return JSON.stringify(parsed);
    }
    if (typeof parsed === 'string') {
      return parsed;
    }
    return null;
  }

  async saveProjectLocalState(
    projectKey: string,
    prlJson: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const safeKey = sanitizeProfileProjectKey(projectKey);
    const response = await this.request(
      this.buildUrl(`/projects/${encodeURIComponent(safeKey)}/local-state`),
      {
        method: 'PUT',
        headers: {
          ...this.headers,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prlJson }),
      },
      signal,
    );

    if (!response.ok) {
      throw new ProfileHttpError(
        `Failed to save project local state (HTTP ${response.status}).`,
        response.status,
      );
    }
  }
}
