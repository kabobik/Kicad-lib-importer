import type {
  ProjectRef,
  ProjectSnapshot,
  ProjectSummary,
  WorkspaceInputKind,
  WorkspaceProvider,
} from '@kicad-web-gui/protocol';
import {
  EdaCoreClient,
  EdaCoreConfigError,
  EdaCoreSnapshotError,
  type EdaCoreLazyDescriptor,
} from './client';

function parseSourceId(rawId: string): number {
  const normalized = rawId.startsWith('eda-') ? rawId.slice(4) : rawId;
  if (!/^\d+$/.test(normalized)) {
    throw new EdaCoreConfigError(`Invalid EDA Core project ID: ${rawId}`);
  }
  const num = Number(normalized);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new EdaCoreConfigError(`Invalid EDA Core project ID: ${rawId}`);
  }
  return num;
}

function pickManifestPath(files: ReadonlyMap<string, Uint8Array>): string | undefined {
  const manifests = Array.from(files.keys())
    .filter((p) => /\.kicad_pro$/i.test(p))
    .sort((a, b) => a.localeCompare(b));
  if (manifests.length === 0) return undefined;
  return manifests.find((p) => !p.includes('/')) ?? manifests[0];
}

export class EdaCoreWorkspaceProvider implements WorkspaceProvider {
  readonly id = 'eda-core';
  readonly labelKey = 'providers.hostCatalog';
  readonly inputKind: WorkspaceInputKind = 'catalog';
  readonly capabilities: WorkspaceProvider['capabilities'] = {
    canBrowse: true,
    canSaveInPlace: false,
    canCreateProject: false,
    isHostIntegration: true,
  };

  private readonly lazyByProject = new Map<string, Map<string, EdaCoreLazyDescriptor>>();

  constructor(private readonly client: EdaCoreClient) {}

  async listProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
    const entries = await this.client.catalog(signal);
    return entries.map((entry) => ({
      providerId: this.id,
      id: `eda-${entry.id}`,
      name: entry.name,
      hint: entry.hint,
    }));
  }

  async openProject(ref: ProjectRef, signal?: AbortSignal): Promise<ProjectSnapshot> {
    const sourceId = parseSourceId(ref.id);
    const result = await this.client.readProject(sourceId, signal);
    const projectId = ref.id || `eda-${sourceId}`;
    this.lazyByProject.set(projectId, result.lazyDescriptors);
    const manifestPath = ref.manifestPath ?? pickManifestPath(result.files);

    return {
      ref: {
        providerId: this.id,
        id: projectId,
        name: ref.name || result.sourceName,
        manifestPath,
      },
      files: result.files,
      ...(result.lazyFiles.length > 0 ? { lazyFiles: result.lazyFiles } : {}),
    };
  }

  async readLazyFile(
    ref: ProjectRef,
    path: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const descriptors = this.lazyByProject.get(ref.id);
    const descriptor = descriptors?.get(path);
    if (!descriptor) {
      throw new EdaCoreSnapshotError(
        `Lazy file "${path}" is not registered for project "${ref.name}" (${ref.id}).`,
      );
    }
    return this.client.readLazyFile(descriptor, signal);
  }
}
