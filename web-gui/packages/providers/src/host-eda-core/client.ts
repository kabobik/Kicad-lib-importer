import type { HostConfig } from '@kicad-web-gui/protocol';
import {
  createBudget,
  shouldIncludeProjectPath,
  validateProjectPath,
} from '@kicad-web-gui/core';

export class EdaCoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EdaCoreError';
  }
}

export class EdaCoreAuthError extends EdaCoreError {
  constructor(message = 'Authentication required. Please sign in to EDA Core and reopen the editor.') {
    super(message);
    this.name = 'EdaCoreAuthError';
  }
}

export class EdaCorePermissionError extends EdaCoreError {
  constructor(message = 'Permission denied for the requested EDA Core resource.') {
    super(message);
    this.name = 'EdaCorePermissionError';
  }
}

export class EdaCoreConfigError extends EdaCoreError {
  constructor(message: string) {
    super(message);
    this.name = 'EdaCoreConfigError';
  }
}

export class EdaCoreSnapshotError extends EdaCoreError {
  constructor(message: string) {
    super(message);
    this.name = 'EdaCoreSnapshotError';
  }
}

export interface EdaCoreCatalogNode {
  node_type: string;
  source_id?: number;
  name: string;
  children?: EdaCoreCatalogNode[];
}

export interface EdaCoreCatalogEntry {
  id: number;
  name: string;
  hint: string;
}

export interface EdaCoreFileEntry {
  id: number;
  source_id: number;
  snapshot_id: number;
  relative_path: string;
  entry_type?: string;
  size_bytes?: number;
  viewer?: unknown;
  lazy?: boolean;
}

export interface EdaCoreFilesResponse {
  source?: { id?: number; name?: string };
  latest_snapshot?: { id?: number } | null;
  files: EdaCoreFileEntry[];
}

export interface EdaCoreLazyDescriptor {
  id: number;
  snapshotId: number;
  path: string;
  sizeBytes?: number;
}

export interface EdaCoreProjectReadResult {
  sourceId: number;
  sourceName: string;
  snapshotId: number;
  files: Map<string, Uint8Array>;
  lazyFiles: string[];
  lazyDescriptors: Map<string, EdaCoreLazyDescriptor>;
}

const UNSAFE_SEGMENTS = new Set(['', '.', '..', '__proto__', 'constructor', 'prototype']);
const ESSENTIAL_ENTRY_TYPES = new Set([
  'project',
  'schematic',
  'board',
  'symbol_library',
  'footprint',
  'model',
]);
const ESSENTIAL_PATH_RE =
  /(?:^|\/)(?:sym-lib-table|fp-lib-table|design-block-lib-table)$|\.kicad_(?:dru|wks|jobset)$/i;
const MODEL_EXTENSION_RE = /\.(?:step|stp|wrl|igs|iges)$/i;

export const DEFAULT_EDA_CORE_CONCURRENCY = 6;

function getOrigin(): string {
  if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
    return location.origin;
  }
  return 'https://localhost';
}

function assertSafeRawPath(rawPath: string): void {
  if (
    typeof rawPath !== 'string' ||
    !rawPath ||
    rawPath.startsWith('/') ||
    /[\\\x00-\x1f]/.test(rawPath) ||
    rawPath.split('/').some((segment) => UNSAFE_SEGMENTS.has(segment))
  ) {
    throw new EdaCoreSnapshotError(`Invalid project file path: ${rawPath}`);
  }
}

export function sitePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.startsWith('//')) {
    throw new EdaCoreConfigError(`Invalid same-origin EDA Core path: ${String(rawPath)}`);
  }
  const origin = getOrigin();
  let parsed: URL;
  try {
    parsed = new URL(rawPath, origin);
  } catch {
    throw new EdaCoreConfigError(`Malformed EDA Core path: ${rawPath}`);
  }
  if (parsed.origin !== origin) {
    throw new EdaCoreConfigError(`Cross-origin EDA Core path rejected: ${rawPath}`);
  }
  return parsed.pathname + parsed.search;
}

export function sourcePath(template: string, id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0 || !template.includes('/0/')) {
    throw new EdaCoreConfigError(`Invalid EDA Core resource ID or template: ${id}`);
  }
  return template.replace('/0/', `/${id}/`);
}

function isLazyModelEntry(entry: EdaCoreFileEntry, safePath: string): boolean {
  if (entry.entry_type === 'model') return true;
  return entry.lazy === true && MODEL_EXTENSION_RE.test(safePath);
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

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class EdaCoreClient {
  readonly catalogPath: string;
  readonly filesTemplate: string;
  readonly rawTemplate: string | null;
  readonly viewerTemplate: string | null;
  readonly libraryQueryPath: string | null;
  readonly concurrency: number;
  private readonly fetchImpl: FetchLike;

  constructor(
    config: NonNullable<HostConfig['edaCore']>,
    options?: { fetchImpl?: FetchLike; concurrency?: number },
  ) {
    if (typeof location !== 'undefined' && location.protocol === 'file:') {
      throw new EdaCoreConfigError('EDA Core integration cannot operate under file: protocol.');
    }
    this.catalogPath = sitePath(config.catalog);
    this.filesTemplate = sitePath(config.files);
    if (!this.filesTemplate.includes('/0/')) {
      throw new EdaCoreConfigError('EDA Core files template must include "/0/".');
    }

    this.rawTemplate = config.raw ? sitePath(config.raw) : null;
    if (this.rawTemplate && !this.rawTemplate.includes('/0/')) {
      throw new EdaCoreConfigError('EDA Core raw template must include "/0/".');
    }

    this.viewerTemplate = config.viewer ? sitePath(config.viewer) : null;
    if (this.viewerTemplate && !this.viewerTemplate.includes('/0/')) {
      throw new EdaCoreConfigError('EDA Core viewer template must include "/0/".');
    }

    this.libraryQueryPath = config.libraryQuery ? sitePath(config.libraryQuery) : null;
    this.concurrency = Math.max(1, options?.concurrency ?? DEFAULT_EDA_CORE_CONCURRENCY);
    this.fetchImpl = options?.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private assertAuthorizedResponse(response: Response, resourceLabel: string): void {
    if (response.status === 403) {
      throw new EdaCorePermissionError(`Access denied for ${resourceLabel}.`);
    }
    if (
      response.status === 401 ||
      response.redirected ||
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new EdaCoreAuthError();
    }
  }

  async readJson<T>(url: string, signal?: AbortSignal): Promise<T> {
    throwIfAborted(signal);
    const safeUrl = sitePath(url);
    const response = await this.fetchImpl(safeUrl, {
      signal,
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
      headers: { Accept: 'application/json' },
    });
    this.assertAuthorizedResponse(response, safeUrl);
    const contentType = response.headers?.get('Content-Type') ?? '';
    if (!response.ok || !contentType.includes('application/json')) {
      throw new EdaCoreError(`Failed to read JSON from ${safeUrl} (HTTP ${response.status}).`);
    }
    return (await response.json()) as T;
  }

  async fetchRaw(url: string, path: string, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal);
    const safeUrl = sitePath(url);
    const response = await this.fetchImpl(safeUrl, {
      signal,
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
    });
    this.assertAuthorizedResponse(response, path);
    if (!response.ok) {
      const reason = (await response.json().catch(() => ({}))) as { error?: string };
      throw new EdaCoreError(`${path}: ${reason.error || `HTTP ${response.status}`}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async catalog(signal?: AbortSignal): Promise<EdaCoreCatalogEntry[]> {
    const data = await this.readJson<{ roots?: EdaCoreCatalogNode[] }>(this.catalogPath, signal);
    if (!Array.isArray(data.roots)) {
      throw new EdaCoreError('Malformed EDA Core catalog response: missing roots array.');
    }
    const rows: EdaCoreCatalogEntry[] = [];
    const collect = (nodes: EdaCoreCatalogNode[], parents: string[]): void => {
      for (const node of nodes) {
        if (node.node_type === 'project' && Number.isSafeInteger(node.source_id)) {
          rows.push({
            id: node.source_id as number,
            name: node.name,
            hint: parents.join(' / '),
          });
        } else if (Array.isArray(node.children)) {
          collect(node.children, [...parents, node.name]);
        }
      }
    };
    collect(data.roots, []);
    return rows;
  }

  async index(sourceId: number, signal?: AbortSignal): Promise<EdaCoreFilesResponse> {
    const url = sourcePath(this.filesTemplate, sourceId);
    const data = await this.readJson<EdaCoreFilesResponse>(url, signal);
    if (data.source?.id !== sourceId || !Array.isArray(data.files)) {
      throw new EdaCoreSnapshotError(`Invalid index response for project ${sourceId}.`);
    }
    return data;
  }

  async readProject(sourceId: number, signal?: AbortSignal): Promise<EdaCoreProjectReadResult> {
    if (!this.rawTemplate) {
      throw new EdaCoreConfigError('EDA Core raw file endpoint is not configured.');
    }
    const data = await this.index(sourceId, signal);
    const snapshotId = data.latest_snapshot?.id;
    if (!Number.isSafeInteger(snapshotId) || (snapshotId as number) <= 0) {
      throw new EdaCoreSnapshotError(
        'Project has no indexed snapshot. Synchronize the workspace in EDA Core first.',
      );
    }
    const validSnapshotId = snapshotId as number;

    // Essential KiCad files without viewer access MUST fail before any /raw? fetch.
    const unavailable = data.files.find(
      (f) =>
        !f.viewer &&
        (ESSENTIAL_ENTRY_TYPES.has(f.entry_type ?? '') ||
          ESSENTIAL_PATH_RE.test(f.relative_path ?? '')),
    );
    if (unavailable) {
      throw new EdaCoreSnapshotError(
        `Essential project file is not readable in workspace snapshot: ${unavailable.relative_path}`,
      );
    }

    const eligible = data.files.filter((f) => Boolean(f.viewer));
    const expectedBudget = createBudget();
    const seenPaths = new Set<string>();
    const eagerEntries: Array<{ entry: EdaCoreFileEntry; safePath: string }> = [];
    const lazyDescriptors = new Map<string, EdaCoreLazyDescriptor>();
    const lazyFiles: string[] = [];

    for (const f of eligible) {
      if (f.snapshot_id !== validSnapshotId || f.source_id !== sourceId) {
        throw new EdaCoreSnapshotError('Project snapshot version changed. Please reopen the project.');
      }
      assertSafeRawPath(f.relative_path);
      if (!shouldIncludeProjectPath(f.relative_path)) {
        continue;
      }
      const safePath = validateProjectPath(f.relative_path);
      if (seenPaths.has(safePath)) {
        throw new EdaCoreSnapshotError(`Duplicate path in project index: ${safePath}`);
      }
      seenPaths.add(safePath);

      if (isLazyModelEntry(f, safePath)) {
        lazyFiles.push(safePath);
        lazyDescriptors.set(safePath, {
          id: f.id,
          snapshotId: validSnapshotId,
          path: safePath,
          sizeBytes: f.size_bytes,
        });
      } else {
        expectedBudget(f.size_bytes ?? 0);
        eagerEntries.push({ entry: f, safePath });
      }
    }

    const files = new Map<string, Uint8Array>();
    const actualBudget = createBudget();
    const rawTemplate = this.rawTemplate;

    const poolController = new AbortController();
    const onExternalAbort = (): void => {
      poolController.abort(signal?.reason);
    };
    if (signal) {
      if (signal.aborted) {
        poolController.abort(signal.reason);
        throwIfAborted(signal);
      }
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    let nextIndex = 0;
    let firstError: unknown = null;

    const runWorker = async (): Promise<void> => {
      while (true) {
        if (poolController.signal.aborted) return;
        const idx = nextIndex++;
        if (idx >= eagerEntries.length) return;
        const { entry, safePath } = eagerEntries[idx];
        const url = `${sourcePath(rawTemplate, entry.id)}?remote_snapshot=${validSnapshotId}`;
        try {
          const bytes = await this.fetchRaw(url, safePath, poolController.signal);
          actualBudget(bytes.byteLength);
          if (Number.isSafeInteger(entry.size_bytes) && bytes.byteLength !== entry.size_bytes) {
            throw new EdaCoreSnapshotError(`File size mismatch for ${safePath}.`);
          }
          files.set(safePath, bytes);
        } catch (error) {
          if (firstError === null) {
            firstError = error;
          }
          poolController.abort(error);
          return;
        }
      }
    };

    try {
      const workerCount = Math.min(this.concurrency, eagerEntries.length);
      if (workerCount > 0) {
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      }
      if (firstError !== null) {
        throw firstError;
      }
      throwIfAborted(signal);
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
    }

    return {
      sourceId,
      sourceName: data.source?.name || `Project ${sourceId}`,
      snapshotId: validSnapshotId,
      files,
      lazyFiles,
      lazyDescriptors,
    };
  }

  async readLazyFile(
    descriptor: EdaCoreLazyDescriptor,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (!this.rawTemplate) {
      throw new EdaCoreConfigError('EDA Core raw file endpoint is not configured.');
    }
    const url = `${sourcePath(this.rawTemplate, descriptor.id)}?remote_snapshot=${descriptor.snapshotId}`;
    const bytes = await this.fetchRaw(url, descriptor.path, signal);
    if (
      Number.isSafeInteger(descriptor.sizeBytes) &&
      bytes.byteLength !== descriptor.sizeBytes
    ) {
      throw new EdaCoreSnapshotError(`File size mismatch for ${descriptor.path}.`);
    }
    return bytes;
  }
}
