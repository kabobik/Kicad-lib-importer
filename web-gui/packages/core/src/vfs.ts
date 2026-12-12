import type { FileDelta, ProjectVFS } from '@kicad-web-gui/protocol';
import { validateProjectPath } from './file-utils.js';
import {
  mergeKiCadProSources,
  parseKiCadProJson,
  VfsMergeConflictError,
  VfsValidationError,
} from './pro-merge.js';

function isKiCadProPath(path: string): boolean {
  return /\.kicad_pro$/i.test(path);
}

function bytesEqual(a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function cloneBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

export class ProjectVFSImpl implements ProjectVFS {
  readonly projectId: string;
  private readonly baseFiles = new Map<string, Uint8Array>();
  private readonly currentFiles = new Map<string, Uint8Array>();
  private readonly dirtyPaths = new Set<string>();
  private readonly sourceEdits = new Map<string, Map<string, Uint8Array | null>>();
  private readonly listeners = new Set<(changedPaths: string[]) => void>();
  private disposed = false;

  constructor(projectId: string, initialFiles?: ReadonlyMap<string, Uint8Array>) {
    this.projectId = projectId;
    if (initialFiles) {
      for (const [rawPath, bytes] of initialFiles) {
        const path = validateProjectPath(rawPath);
        const copy = cloneBytes(bytes);
        this.baseFiles.set(path, copy);
        this.currentFiles.set(path, copy);
      }
    }
  }

  getFile(path: string): Uint8Array | undefined {
    return this.currentFiles.get(path);
  }

  listFiles(): string[] {
    return [...this.currentFiles.keys()].sort();
  }

  snapshot(): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    for (const [path, bytes] of this.currentFiles) {
      out.set(path, cloneBytes(bytes));
    }
    return out;
  }

  /**
   * Returns deltas between `baseFiles` and `currentFiles` for persistence.
   */
  getPendingDeltas(): FileDelta[] {
    const deltas: FileDelta[] = [];
    for (const path of [...this.dirtyPaths].sort()) {
      deltas.push({
        path,
        bytes: this.currentFiles.has(path) ? cloneBytes(this.currentFiles.get(path)!) : null,
      });
    }
    return deltas;
  }

  /**
   * Applies file deltas from `sourceId` atomically.
   * - Validates all paths and `.kicad_pro` UTF-8/JSON before mutating state.
   * - Performs 3-way structural JSON merge on `.kicad_pro` files across distinct `sourceId`s.
   * - Sequential saves by the same `sourceId` replace that source's prior pending edit without self-conflict.
   * - For non-`.kicad_pro` files, differing bytes from distinct `sourceId`s throw `VfsMergeConflictError`.
   */
  applyChanges(sourceId: string, deltas: FileDelta[]): void {
    if (this.disposed) {
      throw new Error(`ProjectVFS "${this.projectId}" has been disposed.`);
    }
    if (!sourceId || typeof sourceId !== 'string') {
      throw new VfsValidationError('sourceId must be a non-empty string.');
    }
    if (deltas.length === 0) {
      return;
    }

    // Stage all validations and merges before mutating any VFS maps.
    const stagedSourceCopies = new Map<string, Map<string, Uint8Array | null>>();
    for (const [src, edits] of this.sourceEdits) {
      stagedSourceCopies.set(src, new Map(edits));
    }
    let currentSourceMap = stagedSourceCopies.get(sourceId);
    if (!currentSourceMap) {
      currentSourceMap = new Map<string, Uint8Array | null>();
      stagedSourceCopies.set(sourceId, currentSourceMap);
    }

    const stagedCurrentFiles = new Map<string, Uint8Array | null>();
    const stagedDirty = new Map<string, boolean>();
    const changedPaths: string[] = [];

    for (const delta of deltas) {
      let path: string;
      try {
        path = validateProjectPath(delta.path);
      } catch (err) {
        throw new VfsValidationError(err instanceof Error ? err.message : String(err), delta.path);
      }

      const nextBytes = delta.bytes === null ? null : cloneBytes(delta.bytes);
      currentSourceMap.set(path, nextBytes);

      if (isKiCadProPath(path)) {
        const activeObjects = new Map<string, Record<string, unknown>>();
        let deleteSources = 0;
        let nonDeleteSources = 0;

        for (const [src, edits] of stagedSourceCopies) {
          if (!edits.has(path)) {
            continue;
          }
          const editBytes = edits.get(path) ?? null;
          if (editBytes === null) {
            deleteSources += 1;
          } else {
            nonDeleteSources += 1;
            activeObjects.set(src, parseKiCadProJson(path, editBytes));
          }
        }

        if (deleteSources > 0 && nonDeleteSources > 0) {
          throw new VfsMergeConflictError(path, [path]);
        }

        if (deleteSources > 0) {
          stagedCurrentFiles.set(path, null);
          stagedDirty.set(path, this.baseFiles.has(path));
        } else {
          const baseBytes = this.baseFiles.get(path);
          const merged = mergeKiCadProSources(path, baseBytes, activeObjects);
          // Preserve exact caller bytes when only a single source modified this file and no merge was needed.
          const finalBytes =
            activeObjects.size === 1 && nextBytes !== null && merged.hasChanges
              ? nextBytes
              : merged.mergedBytes;
          stagedCurrentFiles.set(path, finalBytes);
          stagedDirty.set(path, !bytesEqual(finalBytes, baseBytes ?? null));
        }
      } else {
        // Non-.kicad_pro file: reject conflicting bytes from distinct sourceIds in the same unsaved cycle.
        for (const [otherSourceId, edits] of stagedSourceCopies) {
          if (otherSourceId === sourceId || !edits.has(path)) {
            continue;
          }
          const otherBytes = edits.get(path) ?? null;
          if (!bytesEqual(otherBytes, nextBytes)) {
            throw new VfsMergeConflictError(path, [path]);
          }
        }
        stagedCurrentFiles.set(path, nextBytes);
        const baseBytes = this.baseFiles.get(path) ?? null;
        stagedDirty.set(path, !bytesEqual(nextBytes, baseBytes));
      }

      if (!changedPaths.includes(path)) {
        changedPaths.push(path);
      }
    }

    // Commit staged state atomically.
    this.sourceEdits.clear();
    for (const [src, edits] of stagedSourceCopies) {
      if (edits.size > 0) {
        this.sourceEdits.set(src, edits);
      }
    }

    for (const [path, fileBytes] of stagedCurrentFiles) {
      if (fileBytes === null) {
        this.currentFiles.delete(path);
      } else {
        this.currentFiles.set(path, fileBytes);
      }
    }

    for (const [path, isPathDirty] of stagedDirty) {
      if (isPathDirty) {
        this.dirtyPaths.add(path);
      } else {
        this.dirtyPaths.delete(path);
        for (const edits of this.sourceEdits.values()) {
          edits.delete(path);
        }
      }
    }

    if (changedPaths.length > 0) {
      for (const listener of [...this.listeners]) {
        listener([...changedPaths]);
      }
    }
  }

  isDirty(path?: string): boolean {
    if (path !== undefined) {
      return this.dirtyPaths.has(path);
    }
    return this.dirtyPaths.size > 0;
  }

  markSaved(paths?: string[]): void {
    if (this.disposed) {
      return;
    }
    const targetPaths = paths ?? [...this.dirtyPaths];
    for (const path of targetPaths) {
      if (this.currentFiles.has(path)) {
        this.baseFiles.set(path, cloneBytes(this.currentFiles.get(path)!));
      } else {
        this.baseFiles.delete(path);
      }
      this.dirtyPaths.delete(path);
      for (const edits of this.sourceEdits.values()) {
        edits.delete(path);
      }
    }
  }

  subscribe(listener: (changedPaths: string[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.baseFiles.clear();
    this.currentFiles.clear();
    this.dirtyPaths.clear();
    this.sourceEdits.clear();
  }
}
