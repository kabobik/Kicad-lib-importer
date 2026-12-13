import React, { useEffect, useState } from 'react';
import type {
  EditorKind,
  HostConfig,
  LibraryProvider,
  ProfileProvider,
  UserProfileV1,
  WorkspaceProvider,
  WorkspaceServices,
} from '@kicad-web-gui/protocol';
import {
  buildKiCadConfigFilesFromProfile,
  createTranslator,
  loadHostConfig,
  type OpenProjectEntry,
  useLocaleStore,
  useProfileStore,
  useTaskStore,
  useWorkspaceStore,
} from '@kicad-web-gui/core';
import { createEngineAdapter } from '@kicad-web-gui/engine-wasm';
import {
  BaseLibraryProvider,
  BaseLibraryRegistry,
  DemoProvider,
  FflateArchiveExporter,
  FileSystemAccessProvider,
  HttpProfileProvider,
  IndexedDbProfileProvider,
  LocalDirProfileProvider,
  NewProjectProvider,
  SqliteDblLibraryProvider,
  StandardLibraryProvider,
  ZipAndFolderFallbackProvider,
  type FsProfileDirectoryHandleLike,
} from '@kicad-web-gui/providers';
import { WorkbenchShell } from '@kicad-web-gui/ui';

function getActiveProjectEntry(): OpenProjectEntry | undefined {
  const ws = useWorkspaceStore.getState();
  const activeTab = ws.tabs.find((tab) => tab.id === ws.activeTabId);
  return activeTab
    ? ws.projects.get(activeTab.projectId)
    : ws.projects.values().next().value;
}

function getActiveProjectFiles(): ReadonlyMap<string, Uint8Array> | undefined {
  return getActiveProjectEntry()?.vfs.snapshot();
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

interface ProfileServicesWiring {
  profileProvider?: ProfileProvider;
  connectLocalProfileDir?: () => Promise<void>;
  onGridChanged?: (kind: EditorKind, visible: boolean, stepMm: number) => void;
  baseLibraryRegistry: BaseLibraryRegistry;
  baseLibraryProvider: BaseLibraryProvider;
  standardLibraryProvider: StandardLibraryProvider;
}

function createStandaloneServices(
  wasmUrl: string | undefined,
  wiring: ProfileServicesWiring,
): WorkspaceServices {
  const workspaceProviders: WorkspaceProvider[] = [
    new FileSystemAccessProvider(),
    new ZipAndFolderFallbackProvider(),
    new NewProjectProvider(),
    new DemoProvider(),
  ];

  const libraryProviders: LibraryProvider[] = [
    wiring.baseLibraryProvider,
    new SqliteDblLibraryProvider(),
    wiring.standardLibraryProvider,
  ];

  return {
    engineFactory: (kind: EditorKind) => {
      const engineOptions = {
        kind,
        wasmUrl,
        getInitialProfile: () => useProfileStore.getState().profile,
        buildProfileConfigFiles: (profile: UserProfileV1) =>
          buildKiCadConfigFilesFromProfile(profile),
        onGridChanged: (edKind: EditorKind, visible: boolean, stepMm: number) => {
          if (wiring.onGridChanged) {
            wiring.onGridChanged(edKind, visible, stepMm);
          } else if (useProfileStore.getState().loaded) {
            useProfileStore.getState().updateEditorGrid(edKind, { visible, stepMm });
          }
        },
      };
      return wasmUrl
        ? createEngineAdapter('wasm', engineOptions)
        : createEngineAdapter('mock', engineOptions);
    },
    archiveExporter: new FflateArchiveExporter(),
    workspaceProviders,
    libraryProviders,
    baseLibraryResolver: wiring.baseLibraryRegistry,
    libraryManager: wiring.baseLibraryRegistry,
    profileProvider: wiring.profileProvider,
    connectLocalProfileDir: wiring.connectLocalProfileDir,
  };
}

export const App: React.FC = () => {
  const [hostConfig, setHostConfig] = useState<HostConfig>({});

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    let suppressLocaleToProfile = false;
    let applyingProfileSync = false;

    const standardLibraryProvider = new StandardLibraryProvider(getActiveProjectFiles);
    const baseLibraryRegistry = new BaseLibraryRegistry({
      standardProvider: standardLibraryProvider,
    });
    const baseLibraryProvider = new BaseLibraryProvider(
      baseLibraryRegistry,
      standardLibraryProvider,
    );

    let currentProjectVfs: OpenProjectEntry['vfs'] | null = null;
    let unsubProjectVfs: (() => void) | null = null;

    const syncActiveProjectVfs = (): void => {
      const activeProject = getActiveProjectEntry();
      const nextVfs = activeProject?.vfs ?? null;
      if (nextVfs === currentProjectVfs) {
        return;
      }
      if (unsubProjectVfs) {
        unsubProjectVfs();
        unsubProjectVfs = null;
      }
      currentProjectVfs = nextVfs;
      baseLibraryRegistry.syncProjectFiles(nextVfs?.snapshot());
      if (nextVfs) {
        unsubProjectVfs = nextVfs.subscribe(() => {
          baseLibraryRegistry.syncProjectFiles(nextVfs.snapshot());
        });
      }
    };

    syncActiveProjectVfs();
    const unsubWorkspace = useWorkspaceStore.subscribe(() => {
      syncActiveProjectVfs();
    });

    const handleEngineGridChanged = (edKind: EditorKind, visible: boolean, stepMm: number): void => {
      if (applyingProfileSync) {
        return;
      }
      if (useProfileStore.getState().loaded) {
        useProfileStore.getState().updateEditorGrid(edKind, { visible, stepMm });
      }
    };

    const connectLocalProfileDir = async (): Promise<void> => {
      if (typeof window === 'undefined' || !('showDirectoryPicker' in window)) {
        throw new Error('File System Access API (showDirectoryPicker) is not available in this browser.');
      }
      const picker = (
        window as unknown as {
          showDirectoryPicker?: (options?: {
            mode?: 'read' | 'readwrite';
          }) => Promise<FsProfileDirectoryHandleLike>;
        }
      ).showDirectoryPicker;
      if (typeof picker !== 'function') {
        throw new Error('File System Access API (showDirectoryPicker) is not supported.');
      }

      const dirHandle = await picker({ mode: 'readwrite' });
      const localProvider = new LocalDirProfileProvider(dirHandle);

      const existing = await localProvider.loadProfile();
      if (existing) {
        suppressLocaleToProfile = true;
        try {
          await useProfileStore.getState().initProfile(localProvider);
        } finally {
          suppressLocaleToProfile = false;
        }
        try {
          await baseLibraryRegistry.hydrate(useProfileStore.getState().profile.libraries);
        } catch {
          // Non-fatal: preserve existing registry state if hydration fails.
        }
      } else {
        useProfileStore.getState().setProvider(localProvider);
        await useProfileStore.getState().replaceProfile(useProfileStore.getState().profile);
      }

      const ws = useWorkspaceStore.getState();
      if (ws.services) {
        ws.registerServices({
          ...ws.services,
          profileProvider: localProvider,
          connectLocalProfileDir,
        });
      }
    };

    let lastLoaded = useProfileStore.getState().loaded;
    let lastProfile = useProfileStore.getState().profile;

    const unsubProfile = useProfileStore.subscribe((state) => {
      if (!state.loaded) {
        lastLoaded = false;
        return;
      }
      const becameLoaded = !lastLoaded && state.loaded;
      const profileChanged = state.profile !== lastProfile;
      if (!becameLoaded && !profileChanged) {
        return;
      }
      lastLoaded = true;
      lastProfile = state.profile;

      const engines = useWorkspaceStore.getState().engines;
      applyingProfileSync = true;
      try {
        for (const engine of engines.values()) {
          if (engine.ready === true && typeof engine.applyUserProfile === 'function') {
            void engine.applyUserProfile(state.profile).catch(() => {});
          }
        }
      } finally {
        applyingProfileSync = false;
      }
    });

    const unsubLocale = useLocaleStore.subscribe((state, prevState) => {
      if (suppressLocaleToProfile || state.locale === prevState.locale) {
        return;
      }
      const profState = useProfileStore.getState();
      if (profState.loaded && profState.profile.ui.locale !== state.locale) {
        profState.updateProfile({ ui: { locale: state.locale } });
      }
    });

    const standalone = createStandaloneServices(undefined, {
      connectLocalProfileDir,
      onGridChanged: handleEngineGridChanged,
      baseLibraryRegistry,
      baseLibraryProvider,
      standardLibraryProvider,
    });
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
      baseLibraryRegistry.setDblBridgeUrl(loadedConfig.dblBridgeUrl);

      const initialProfileProvider: ProfileProvider = loadedConfig.profile?.endpoint
        ? new HttpProfileProvider(loadedConfig.profile)
        : new IndexedDbProfileProvider();

      suppressLocaleToProfile = true;
      try {
        await useProfileStore.getState().initProfile(initialProfileProvider);
      } catch {
        // initProfile handles provider load errors non-fatally and falls back to defaults.
      } finally {
        suppressLocaleToProfile = false;
      }

      if (cancelled) {
        return;
      }

      try {
        await baseLibraryRegistry.hydrate(useProfileStore.getState().profile.libraries);
      } catch {
        // Non-fatal: registry remains usable with cached/in-memory state.
      }

      if (cancelled) {
        return;
      }

      const resolvedProfileProvider =
        useProfileStore.getState().provider ?? initialProfileProvider;
      const baseServices: WorkspaceServices = {
        ...standalone,
        profileProvider: resolvedProfileProvider,
        connectLocalProfileDir,
      };
      useWorkspaceStore.getState().registerServices(baseServices);

      const wasmUrl = loadedConfig.engine?.wasmUrl ?? 'engine/kicad_editor.js';
      const requestedMode = resolveRequestedEngineMode(loadedConfig);
      const useWasm =
        requestedMode === 'wasm' ||
        (requestedMode === 'auto' && (await detectBundledWasmRuntime(wasmUrl, controller.signal)));

      if (cancelled) {
        return;
      }

      const activeProfileProvider =
        useProfileStore.getState().provider ?? resolvedProfileProvider;
      const activeStandalone = useWasm
        ? createStandaloneServices(wasmUrl, {
            profileProvider: activeProfileProvider,
            connectLocalProfileDir,
            onGridChanged: handleEngineGridChanged,
            baseLibraryRegistry,
            baseLibraryProvider,
            standardLibraryProvider,
          })
        : {
            ...baseServices,
            profileProvider: activeProfileProvider,
            connectLocalProfileDir,
          };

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

        const latestProfileProvider =
          useProfileStore.getState().provider ?? activeStandalone.profileProvider;

        useWorkspaceStore.getState().registerServices({
          ...activeStandalone,
          profileProvider: latestProfileProvider,
          connectLocalProfileDir,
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
      unsubProfile();
      unsubLocale();
      unsubWorkspace();
      if (unsubProjectVfs) {
        unsubProjectVfs();
        unsubProjectVfs = null;
      }
    };
  }, []);

  return <WorkbenchShell hostConfig={hostConfig} />;
};
