import type { HostConfig, LibraryProvider, WorkspaceProvider } from '@kicad-web-gui/protocol';
import { EdaCoreClient, type FetchLike } from './client';
import { EdaCoreWorkspaceProvider } from './workspace-provider';
import { EdaCoreLibraryProvider } from './library-provider';

export {
  EdaCoreClient,
  EdaCoreError,
  EdaCoreAuthError,
  EdaCorePermissionError,
  EdaCoreConfigError,
  EdaCoreSnapshotError,
  DEFAULT_EDA_CORE_CONCURRENCY,
  sitePath,
  sourcePath,
  type FetchLike,
  type EdaCoreCatalogNode,
  type EdaCoreCatalogEntry,
  type EdaCoreFileEntry,
  type EdaCoreFilesResponse,
  type EdaCoreLazyDescriptor,
  type EdaCoreProjectReadResult,
} from './client';
export { EdaCoreWorkspaceProvider } from './workspace-provider';
export { EdaCoreLibraryProvider } from './library-provider';

export interface EdaCoreProviderBundle {
  client: EdaCoreClient;
  workspaceProvider: WorkspaceProvider;
  libraryProvider?: LibraryProvider;
}

export function createEdaCoreProviders(
  config: HostConfig,
  options?: { fetchImpl?: FetchLike; concurrency?: number },
): EdaCoreProviderBundle | null {
  if (!config.edaCore) {
    return null;
  }
  if (typeof location !== 'undefined' && location.protocol === 'file:') {
    return null;
  }
  const client = new EdaCoreClient(config.edaCore, options);
  const workspaceProvider = new EdaCoreWorkspaceProvider(client);
  const libraryProvider = client.libraryQueryPath
    ? new EdaCoreLibraryProvider(client)
    : undefined;
  return {
    client,
    workspaceProvider,
    ...(libraryProvider ? { libraryProvider } : {}),
  };
}
