import { unzipSync, zipSync } from 'fflate';
import type {
  ProjectArchiveExporter,
  ProjectRef,
  ProjectSnapshot,
  WorkspaceInputKind,
  WorkspaceProvider,
} from '@kicad-web-gui/protocol';
import {
  MAX_WORKSPACE_BYTES,
  createBudget,
  shouldIncludeProjectPath,
  validateProjectPath,
} from '@kicad-web-gui/core';

const UNSAFE_SEGMENTS = new Set(['', '.', '..', '__proto__', 'constructor', 'prototype']);

function assertSafeRawPath(rawPath: string): void {
  if (
    typeof rawPath !== 'string' ||
    !rawPath ||
    rawPath.startsWith('/') ||
    /[\\\x00-\x1f]/.test(rawPath) ||
    rawPath.split('/').some((segment) => UNSAFE_SEGMENTS.has(segment))
  ) {
    throw new Error(`Invalid project file path: ${rawPath}`);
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

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `files-${crypto.randomUUID()}`;
  }
  return `files-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeFileList(input: File | FileList): File[] {
  if (typeof File !== 'undefined' && input instanceof File) {
    return [input];
  }
  if ('arrayBuffer' in input && typeof (input as File).arrayBuffer === 'function' && 'name' in input) {
    return [input as File];
  }
  const list = input as FileList;
  const result: File[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item) result.push(item);
  }
  return result;
}

function pickManifestAndName(
  files: ReadonlyMap<string, Uint8Array>,
  fallbackName: string,
): { manifestPath?: string; name: string } {
  const manifests = Array.from(files.keys())
    .filter((p) => /\.kicad_pro$/i.test(p))
    .sort((a, b) => a.localeCompare(b));
  if (manifests.length !== 1) {
    return { name: fallbackName || 'Project' };
  }
  const manifestPath = manifests[0];
  const base = manifestPath.split('/').at(-1) ?? fallbackName;
  const name = base.replace(/\.kicad_pro$/i, '') || fallbackName || 'Project';
  return { manifestPath, name };
}

function cloneFilesMap(source: ReadonlyMap<string, Uint8Array>): Map<string, Uint8Array> {
  const cloned = new Map<string, Uint8Array>();
  for (const [path, bytes] of source) {
    cloned.set(path, new Uint8Array(bytes));
  }
  return cloned;
}

export class FflateArchiveExporter implements ProjectArchiveExporter {
  exportZip(files: ReadonlyMap<string, Uint8Array>): Uint8Array {
    // Use a null-prototype object so fflate cannot inspect Object.prototype keys
    // and entries are differentiated strictly by instanceof Uint8Array.
    const entries: Record<string, Uint8Array> = Object.create(null);
    const checkBudget = createBudget();
    for (const [rawPath, bytes] of files) {
      assertSafeRawPath(rawPath);
      const safePath = validateProjectPath(rawPath);
      checkBudget(bytes.byteLength);
      entries[safePath] = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    return zipSync(entries, { level: 3 });
  }
}

export function downloadProjectZip(
  files: ReadonlyMap<string, Uint8Array>,
  projectName: string,
  exporter: ProjectArchiveExporter = new FflateArchiveExporter(),
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('Browser download is unavailable outside a DOM environment.');
  }
  const bytes = exporter.exportZip(files);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const url = URL.createObjectURL(new Blob([copy], { type: 'application/zip' }));
  const link = document.createElement('a');
  const safeFileName = (projectName || 'kicad-project').replace(/[^\p{L}\p{N}._-]/gu, '_');
  link.download = safeFileName.toLowerCase().endsWith('.zip') ? safeFileName : `${safeFileName}.zip`;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export class ZipAndFolderFallbackProvider implements WorkspaceProvider {
  readonly id = 'zip-folder';
  readonly labelKey = 'providers.zipFolder';
  readonly inputKind: WorkspaceInputKind = 'files';
  readonly capabilities: WorkspaceProvider['capabilities'] = {
    canBrowse: false,
    canSaveInPlace: false,
    canCreateProject: false,
  };

  private readonly snapshots = new Map<string, ProjectSnapshot>();

  async openFromFiles(filesInput: File | FileList, signal?: AbortSignal): Promise<ProjectSnapshot> {
    throwIfAborted(signal);
    const items = normalizeFileList(filesInput);
    if (items.length === 0) {
      throw new Error('No files were provided.');
    }

    let filesMap: Map<string, Uint8Array>;
    let fallbackName = 'Project';

    if (items.length === 1 && /\.zip$/i.test(items[0].name)) {
      const zipFile = items[0];
      fallbackName = zipFile.name.replace(/\.zip$/i, '') || 'Project';
      if (Number.isSafeInteger(zipFile.size) && zipFile.size > MAX_WORKSPACE_BYTES) {
        throw new Error(`Archive exceeds the ${MAX_WORKSPACE_BYTES} byte workspace limit.`);
      }
      const zipBytes = new Uint8Array(await zipFile.arrayBuffer());
      throwIfAborted(signal);
      filesMap = this.unzipProjectBytes(zipBytes);
    } else {
      const firstRel = items[0].webkitRelativePath;
      if (firstRel && firstRel.includes('/')) {
        fallbackName = firstRel.split('/')[0] || fallbackName;
      }
      filesMap = await this.readFolderFiles(items, signal);
    }

    const { manifestPath, name } = pickManifestAndName(filesMap, fallbackName);
    const id = generateId();
    const snapshot: ProjectSnapshot = {
      ref: {
        providerId: this.id,
        id,
        name,
        manifestPath,
      },
      files: filesMap,
    };
    this.snapshots.set(id, snapshot);
    return {
      ref: { ...snapshot.ref },
      files: cloneFilesMap(snapshot.files),
    };
  }

  async openProject(ref: ProjectRef, signal?: AbortSignal): Promise<ProjectSnapshot> {
    throwIfAborted(signal);
    const cached = this.snapshots.get(ref.id);
    if (!cached) {
      throw new Error(`Project "${ref.name}" (${ref.id}) must be opened via openFromFiles().`);
    }
    return {
      ref: { ...cached.ref },
      files: cloneFilesMap(cached.files),
    };
  }

  unzipProjectBytes(zipBytes: Uint8Array): Map<string, Uint8Array> {
    if (zipBytes.byteLength > MAX_WORKSPACE_BYTES) {
      throw new Error(`Archive exceeds the ${MAX_WORKSPACE_BYTES} byte workspace limit.`);
    }

    const headerBudget = createBudget();
    const seen = new Set<string>();
    const rawEntries = unzipSync(zipBytes, {
      filter: (entry) => {
        if (entry.name.endsWith('/')) return false;
        assertSafeRawPath(entry.name);
        // Run shouldIncludeProjectPath BEFORE validateProjectPath and budget
        if (!shouldIncludeProjectPath(entry.name)) return false;
        const safePath = validateProjectPath(entry.name);
        if (seen.has(safePath)) {
          throw new Error(`Duplicate path in archive: ${safePath}`);
        }
        seen.add(safePath);
        headerBudget(entry.originalSize);
        return true;
      },
    });

    const safeMapObj: Record<string, Uint8Array> = Object.assign(Object.create(null), rawEntries);
    const actualBudget = createBudget();
    const files = new Map<string, Uint8Array>();

    for (const key of Object.keys(safeMapObj)) {
      const bytes = safeMapObj[key];
      assertSafeRawPath(key);
      const safePath = validateProjectPath(key);
      actualBudget(bytes.byteLength);
      files.set(safePath, new Uint8Array(bytes));
    }
    return files;
  }

  private async readFolderFiles(
    items: File[],
    signal?: AbortSignal,
  ): Promise<Map<string, Uint8Array>> {
    const files = new Map<string, Uint8Array>();
    const checkBudget = createBudget();

    for (const file of items) {
      throwIfAborted(signal);
      const rel = file.webkitRelativePath;
      const rawName = rel && rel.includes('/') ? rel.split('/').slice(1).join('/') : file.name;
      assertSafeRawPath(rawName);
      // Run shouldIncludeProjectPath BEFORE validateProjectPath and budget
      if (!shouldIncludeProjectPath(rawName)) {
        continue;
      }
      const safePath = validateProjectPath(rawName);
      if (files.has(safePath)) {
        throw new Error(`Duplicate project file path: ${safePath}`);
      }
      checkBudget(file.size);
      const bytes = new Uint8Array(await file.arrayBuffer());
      throwIfAborted(signal);
      files.set(safePath, bytes);
    }

    return files;
  }
}
