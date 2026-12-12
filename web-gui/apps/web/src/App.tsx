import React, { useEffect, useState } from 'react';
import type {
  EditorKind,
  HostConfig,
  LibraryProvider,
  WorkspaceProvider,
  WorkspaceServices,
} from '@kicad-web-gui/protocol';
import {
  createTranslator,
  loadHostConfig,
  useLocaleStore,
  useTaskStore,
  useWorkspaceStore,
} from '@kicad-web-gui/core';
import { createEngineAdapter } from '@kicad-web-gui/engine-wasm';
import {
  DemoProvider,
  FflateArchiveExporter,
  FileSystemAccessProvider,
  NewProjectProvider,
  SqliteDblLibraryProvider,
  StandardLibraryProvider,
  ZipAndFolderFallbackProvider,
} from '@kicad-web-gui/providers';
import { WorkbenchShell } from '@kicad-web-gui/ui';

function getActiveProjectFiles(): ReadonlyMap<string, Uint8Array> | undefined {
  const ws = useWorkspaceStore.getState();
  const activeTab = ws.tabs.find((tab) => tab.id === ws.activeTabId);
  const activeProject = activeTab
    ? ws.projects.get(activeTab.projectId)
    : ws.projects.values().next().value;
  return activeProject?.vfs.snapshot();
}

function resolveRequestedEngineMode(config?: HostConfig): 'auto' | 'wasm' | 'mock' {
  if (typeof window !== 'undefined') {
    const param = new URLSearchParams(window.location.search).get('engine');
    if (param === 'wasm' || param === 'mock') return param;
  }
  return config?.engine?.mode ?? 'auto';
}

async function detectBundledWasmRuntime(wasmUrl: string, signal?: AbortSignal): Promise<boolean> {
  if (typeof fetch !== 'function' || typeof window === 'undefined' || window.location.protocol === 'file:') {
    return false;
  }
  try {
    const res = await fetch(wasmUrl, { method: 'HEAD', signal, mode: 'same-origin', cache: 'no-store' });
    const ct = res.headers.get('content-type') ?? '';
    return res.ok && !ct.includes('text/html');
  } catch {
    return false;
  }
}

function createStandaloneServices(wasmUrl?: string): WorkspaceServices {
  const workspaceProviders: WorkspaceProvider[] = [
    new FileSystemAccessProvider(),
    new ZipAndFolderFallbackProvider(),
    new NewProjectProvider(),
    new DemoProvider(),
  ];

  const libraryProviders: LibraryProvider[] = [
    new SqliteDblLibraryProvider(),
    new StandardLibraryProvider(getActiveProjectFiles),
  ];

  return {
    engineFactory: (kind: EditorKind) =>
      wasmUrl ? createEngineAdapter('wasm', { kind, wasmUrl }) : createEngineAdapter('mock', { kind }),
    archiveExporter: new FflateArchiveExporter(),
    workspaceProviders,
    libraryProviders,
  };
}

export const App: React.FC = () => {
  const [hostConfig, setHostConfig] = useState<HostConfig>({});

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    const standalone = createStandaloneServices();
    useWorkspaceStore.getState().registerServices(standalone);

    void (async () => {
      let loadedConfig: HostConfig = {};
      try {
        loadedConfig = await loadHostConfig('host.json', controller.signal);
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        const t = createTranslator(useLocaleStore.getState().locale);
        const detail = err instanceof Error ? err.message : String(err);
        useTaskStore.getState().pushNotice(`${t('errors.hostInvalidConfig')} (${detail})`, 'error');
        loadedConfig = {};
      }

      if (cancelled) {
        return;
      }

      setHostConfig(loadedConfig);

      const wasmUrl = loadedConfig.engine?.wasmUrl ?? 'engine/kicad_editor.js';
      const requestedMode = resolveRequestedEngineMode(loadedConfig);
      const useWasm =
        requestedMode === 'wasm' ||
        (requestedMode === 'auto' && (await detectBundledWasmRuntime(wasmUrl, controller.signal)));

      if (cancelled) {
        return;
      }

      const activeStandalone = useWasm ? createStandaloneServices(wasmUrl) : standalone;
      if (useWasm) {
        useWorkspaceStore.getState().registerServices(activeStandalone);
      }

      if (!loadedConfig.edaCore) {
        return;
      }

      try {
        const hostModule = await import('@kicad-web-gui/providers/host-eda-core');
        if (cancelled) {
          return;
        }
        const bundle = hostModule.createEdaCoreProviders(loadedConfig);
        if (!bundle) {
          return;
        }

        const workspaceProviders: WorkspaceProvider[] = [
          bundle.workspaceProvider,
          ...activeStandalone.workspaceProviders,
        ];
        const libraryProviders: LibraryProvider[] = bundle.libraryProvider
          ? [...activeStandalone.libraryProviders, bundle.libraryProvider]
          : [...activeStandalone.libraryProviders];

        useWorkspaceStore.getState().registerServices({
          ...activeStandalone,
          workspaceProviders,
          libraryProviders,
        });
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        const t = createTranslator(useLocaleStore.getState().locale);
        useTaskStore.getState().pushNotice(
          t('errors.openFailed', {
            reason: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  return <WorkbenchShell hostConfig={hostConfig} />;
};
