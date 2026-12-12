import type {
  FileDelta,
  ProjectRef,
  ProjectSnapshot,
  WorkspaceInputKind,
  WorkspaceProvider,
} from '@kicad-web-gui/protocol';
import {
  createBudget,
  shouldIncludeProjectPath,
  validateProjectPath,
} from '@kicad-web-gui/core';

interface FsWritableLike {
  write(data: Uint8Array | ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

interface FsFileHandleLike {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<FsWritableLike>;
}

interface FsDirectoryHandleLike {
  readonly kind: 'directory';
  readonly name: string;
  entries(): AsyncIterableIterator<[string, FsDirectoryHandleLike | FsFileHandleLike]>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FsDirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FsFileHandleLike>;
  removeEntry(name: string): Promise<void>;
  queryPermission?(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<'granted' | 'denied' | 'prompt'>;
  requestPermission?(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<'granted' | 'denied' | 'prompt'>;
}

type DirectoryPickerFn = (options?: {
  mode?: 'read' | 'readwrite';
}) => Promise<FsDirectoryHandleLike>;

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
    return `fs-${crypto.randomUUID()}`;
  }
  return `fs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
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

export class FileSystemAccessProvider implements WorkspaceProvider {
  readonly id = 'fs-access';
  readonly labelKey = 'providers.fsAccess';
  readonly inputKind: WorkspaceInputKind = 'directory-picker';

  private readonly handles = new Map<string, FsDirectoryHandleLike>();

  get capabilities(): WorkspaceProvider['capabilities'] {
    const canSaveInPlace =
      typeof window !== 'undefined' && 'showDirectoryPicker' in window;
    return {
      canBrowse: false,
      canSaveInPlace,
      canCreateProject: false,
    };
  }

  async openFromPicker(signal?: AbortSignal): Promise<ProjectSnapshot> {
    throwIfAborted(signal);
    if (typeof window === 'undefined' || !('showDirectoryPicker' in window)) {
      throw new Error('File System Access API (showDirectoryPicker) is not available in this browser.');
    }
    const picker = (window as unknown as { showDirectoryPicker?: DirectoryPickerFn })
      .showDirectoryPicker;
    if (typeof picker !== 'function') {
      throw new Error('File System Access API (showDirectoryPicker) is not supported.');
    }

    const dirHandle = await picker({ mode: 'readwrite' });
    throwIfAborted(signal);

    const projectId = generateId();
    this.handles.set(projectId, dirHandle);

    try {
      const files = await this.readDirectoryTree(dirHandle, signal);
      const { manifestPath, name } = pickManifestAndName(files, dirHandle.name);
      return {
        ref: {
          providerId: this.id,
          id: projectId,
          name,
          manifestPath,
        },
        files,
      };
    } catch (error) {
      this.handles.delete(projectId);
      throw error;
    }
  }

  async openProject(ref: ProjectRef, signal?: AbortSignal): Promise<ProjectSnapshot> {
    throwIfAborted(signal);
    const dirHandle = this.handles.get(ref.id);
    if (!dirHandle) {
      throw new Error(`No cached directory handle for project "${ref.name}" (${ref.id}).`);
    }
    const files = await this.readDirectoryTree(dirHandle, signal);
    const { manifestPath, name } = pickManifestAndName(files, ref.name || dirHandle.name);
    return {
      ref: {
        providerId: this.id,
        id: ref.id,
        name: ref.name || name,
        manifestPath: ref.manifestPath ?? manifestPath,
      },
      files,
    };
  }

  async saveProject(
    ref: ProjectRef,
    changes: FileDelta[],
    _allFiles: ReadonlyMap<string, Uint8Array>,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const rootHandle = this.handles.get(ref.id);
    if (!rootHandle) {
      throw new Error(
        `Cannot save in place: directory handle for "${ref.name}" (${ref.id}) is not available.`,
      );
    }

    if (typeof rootHandle.queryPermission === 'function') {
      const currentPerm = await rootHandle.queryPermission({ mode: 'readwrite' });
      if (currentPerm !== 'granted' && typeof rootHandle.requestPermission === 'function') {
        const requested = await rootHandle.requestPermission({ mode: 'readwrite' });
        if (requested !== 'granted') {
          throw new Error('Write permission to the project directory was denied.');
        }
      }
    }

    for (const delta of changes) {
      throwIfAborted(signal);
      assertSafeRawPath(delta.path);
      const safePath = validateProjectPath(delta.path);
      const segments = safePath.split('/');
      const fileName = segments.pop();
      if (!fileName) {
        throw new Error(`Invalid target path: ${delta.path}`);
      }

      if (delta.bytes === null) {
        let dir: FsDirectoryHandleLike | null = rootHandle;
        for (const segment of segments) {
          try {
            dir = await dir.getDirectoryHandle(segment, { create: false });
          } catch {
            dir = null;
            break;
          }
        }
        if (dir) {
          try {
            await dir.removeEntry(fileName);
          } catch (error) {
            if ((error as { name?: string })?.name !== 'NotFoundError') {
              throw error;
            }
          }
        }
        continue;
      }

      let dir = rootHandle;
      for (const segment of segments) {
        dir = await dir.getDirectoryHandle(segment, { create: true });
      }
      const fileHandle = await dir.getFileHandle(fileName, { create: true });
      const writable = await fileHandle.createWritable();
      try {
        const copy = new Uint8Array(delta.bytes.byteLength);
        copy.set(delta.bytes);
        await writable.write(copy);
        await writable.close();
      } catch (error) {
        await writable.abort?.(error).catch(() => {});
        throw error;
      }
    }
  }

  releaseHandle(projectId: string): void {
    this.handles.delete(projectId);
  }

  private async readDirectoryTree(
    rootHandle: FsDirectoryHandleLike,
    signal?: AbortSignal,
  ): Promise<Map<string, Uint8Array>> {
    const files = new Map<string, Uint8Array>();
    const checkBudget = createBudget();

    const walk = async (handle: FsDirectoryHandleLike, prefix: string): Promise<void> => {
      throwIfAborted(signal);
      for await (const [entryName, entry] of handle.entries()) {
        throwIfAborted(signal);
        const relPath = prefix ? `${prefix}/${entryName}` : entryName;
        assertSafeRawPath(relPath);

        // Enforce shouldIncludeProjectPath BEFORE validateProjectPath & createBudget
        if (!shouldIncludeProjectPath(relPath)) {
          continue;
        }

        if (entry.kind === 'directory') {
          await walk(entry, relPath);
          continue;
        }

        const safePath = validateProjectPath(relPath);
        if (files.has(safePath)) {
          throw new Error(`Duplicate project file path: ${safePath}`);
        }
        const file = await entry.getFile();
        throwIfAborted(signal);
        checkBudget(file.size);
        const bytes = new Uint8Array(await file.arrayBuffer());
        throwIfAborted(signal);
        files.set(safePath, bytes);
      }
    };

    await walk(rootHandle, '');
    return files;
  }
}
