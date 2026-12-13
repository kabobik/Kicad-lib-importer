import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CursorStyle,
  DisplayUnits,
  DocumentRef,
  EditorKind,
  EditorProfileSettings,
  GridStyle,
  LibrarySourceConfig,
  LibrarySourceKind,
  MagneticOption,
  MenuBarMode,
  ProfileImportReport,
  ProfileProviderKind,
  ProjectSummary,
  RoutingMode,
  UserProfileV1,
  WorkspaceProvider,
} from '@kicad-web-gui/protocol';
import {
  type DeepPartial,
  importKiCadDesktopProfile,
  runBackgroundTask,
  useProfileStore,
  useTaskStore,
  useWorkspaceStore,
} from '@kicad-web-gui/core';
import { FileTypeIcon, Icon } from './Icons';
import {
  WorkbenchContext,
  type PreferencesDialogTab,
  useI18n,
  useWorkbench,
} from '../workbench-context';

const GRID_STEPS = [0.05, 0.1, 0.25, 0.5, 1, 1.27, 2.54];

const ModalFrame: React.FC<{
  title: string;
  className?: string;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ title, className, onClose, children }) => {
  const { t } = useI18n();
  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        className={`modal-dialog${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
      >
        <div className="dialog-head">
          <h2 id="dialog-title">{title}</h2>
          <button
            type="button"
            className="icon-button"
            aria-label={t('dialogs.close')}
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>
        <div id="dialog-content">{children}</div>
      </div>
    </div>
  );
};

const HostCatalogSection: React.FC<{
  provider: WorkspaceProvider;
  onOpened: () => void;
}> = ({ provider, onOpened }) => {
  const { t, tProvider } = useI18n();
  const { openSnapshotWithChoice } = useWorkbench();
  const [loading, setLoading] = useState(true);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<ProjectSummary[]>([]);
  const [query, setQuery] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!provider.listProjects) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void provider
      .listProjects(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) {
          setRows(list);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [provider, reloadTick]);

  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return rows;
    return rows.filter((r) => `${r.name} ${r.hint ?? ''}`.toLocaleLowerCase().includes(q));
  }, [rows, query]);

  const handleOpen = async (summary: ProjectSummary) => {
    setOpeningId(summary.id);
    setError(null);
    try {
      const snapshot = await runBackgroundTask({
        id: `open:${summary.providerId}:${summary.id}`,
        label: summary.name,
        cancellable: true,
        run: (signal) => provider.openProject(summary, signal),
      });
      onOpened();
      await openSnapshotWithChoice(snapshot);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setOpeningId(null);
    }
  };

  return (
    <div style={{ marginBottom: 10 }}>
      <div className="prop-heading grid-heading">{tProvider(provider.labelKey)}</div>
      {loading ? (
        <p className="helper" role="status">
          {t('dialogs.catalogLoading')}
        </p>
      ) : openingId ? (
        <p className="helper" role="status">
          {t('dialogs.catalogLoadingProject')}
        </p>
      ) : error ? (
        <div>
          <p className="helper" role="alert">
            {error}
          </p>
          <button
            type="button"
            className="sample-link"
            onClick={() => setReloadTick((n) => n + 1)}
          >
            {t('dialogs.catalogRetry')}
          </button>
        </div>
      ) : (
        <React.Fragment>
          <input
            className="dialog-query"
            type="search"
            value={query}
            placeholder={t('dialogs.catalogSearchPlaceholder')}
            aria-label={t('dialogs.catalogSearchPlaceholder')}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="site-projects pick-list">
            {rows.length === 0 ? (
              <p className="helper">{t('dialogs.catalogEmpty')}</p>
            ) : filtered.length === 0 ? (
              <p className="helper">{t('dialogs.noMatches')}</p>
            ) : (
              filtered.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="pick-row"
                  onClick={() => void handleOpen(r)}
                >
                  <Icon name="project" />
                  <span>{r.name}</span>
                  {r.hint && <small>{r.hint}</small>}
                </button>
              ))
            )}
          </div>
        </React.Fragment>
      )}
    </div>
  );
};

const OpenProjectDialogContent: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { t, tProvider } = useI18n();
  const { openSnapshotWithChoice } = useWorkbench();

  const services = useWorkspaceStore((s) => s.services);
  const projects = useWorkspaceStore((s) => s.projects);

  const providers = services?.workspaceProviders ?? [];
  const hostCatalogProviders = providers.filter(
    (p) => p.capabilities.isHostIntegration || p.inputKind === 'catalog',
  );
  const pickerProviders = providers.filter((p) => p.inputKind === 'directory-picker');
  const fileProviders = providers.filter((p) => p.inputKind === 'files');
  const instantProviders = providers.filter(
    (p) => !p.capabilities.isHostIntegration && p.inputKind === 'instant',
  );

  const [instantLists, setInstantLists] = useState<Record<string, ProjectSummary[]>>({});
  const [feedback, setFeedback] = useState<string | null>(null);
  const [newName, setNewName] = useState('Untitled');

  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const dirInputRef = useRef<HTMLInputElement | null>(null);
  const activeFileProviderRef = useRef<WorkspaceProvider | null>(null);

  useEffect(() => {
    let cancelled = false;
    for (const p of instantProviders) {
      if (p.capabilities.canBrowse && p.listProjects) {
        void p.listProjects().then((items) => {
          if (!cancelled) {
            setInstantLists((prev) => ({ ...prev, [p.id]: items }));
          }
        });
      }
    }
    return () => {
      cancelled = true;
    };
  }, [services]);

  const handleOpenPicker = async (provider: WorkspaceProvider) => {
    if (!provider.openFromPicker) return;
    setFeedback(null);
    try {
      const snapshot = await runBackgroundTask({
        id: `picker:${provider.id}`,
        label: tProvider(provider.labelKey),
        cancellable: true,
        run: (signal) => provider.openFromPicker!(signal),
      });
      onClose();
      await openSnapshotWithChoice(snapshot);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setFeedback(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFilesSelected = async (
    provider: WorkspaceProvider | null,
    files: FileList | null,
  ) => {
    if (!provider?.openFromFiles || !files || files.length === 0) return;
    setFeedback(null);
    try {
      const input = files.length === 1 && /\.zip$/i.test(files[0].name) ? files[0] : files;
      const snapshot = await runBackgroundTask({
        id: `files:${provider.id}`,
        label: tProvider(provider.labelKey),
        cancellable: true,
        run: (signal) => provider.openFromFiles!(input, signal),
      });
      onClose();
      await openSnapshotWithChoice(snapshot);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setFeedback(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenInstant = async (provider: WorkspaceProvider, summary: ProjectSummary) => {
    setFeedback(null);
    try {
      const snapshot = await runBackgroundTask({
        id: `open:${provider.id}:${summary.id}`,
        label: summary.name,
        cancellable: true,
        run: (signal) => provider.openProject(summary, signal),
      });
      onClose();
      await openSnapshotWithChoice(snapshot);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setFeedback(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <React.Fragment>
      {hostCatalogProviders.map((provider) => (
        <HostCatalogSection key={provider.id} provider={provider} onOpened={onClose} />
      ))}

      {pickerProviders.map((provider) => (
        <button
          key={provider.id}
          type="button"
          className="folder-choice"
          onClick={() => void handleOpenPicker(provider)}
        >
          <Icon name="folderPlus" />
          <span>
            <strong>{tProvider(provider.labelKey)}</strong>
            <small>{t('dialogs.localFolderDesc')}</small>
          </span>
        </button>
      ))}

      {fileProviders.map((provider) => (
        <div key={provider.id} style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          <button
            type="button"
            className="folder-choice"
            style={{ marginTop: 0, flex: 1 }}
            onClick={() => {
              activeFileProviderRef.current = provider;
              zipInputRef.current?.click();
            }}
          >
            <Icon name="files" />
            <span>
              <strong>{tProvider(provider.labelKey)}</strong>
              <small>{t('dialogs.localFolderDesc')}</small>
            </span>
          </button>
          <button
            type="button"
            className="folder-choice"
            style={{ marginTop: 0, width: 'auto' }}
            onClick={() => {
              activeFileProviderRef.current = provider;
              dirInputRef.current?.click();
            }}
          >
            <Icon name="folderPlus" />
            <span>
              <strong>{t('dialogs.localFolderTitle')}</strong>
            </span>
          </button>
        </div>
      ))}

      <input
        ref={zipInputRef}
        type="file"
        accept=".zip"
        hidden
        onChange={(e) => {
          void handleFilesSelected(activeFileProviderRef.current, e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={(el) => {
          dirInputRef.current = el;
          if (el) {
            el.setAttribute('webkitdirectory', '');
            el.setAttribute('directory', '');
          }
        }}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          void handleFilesSelected(activeFileProviderRef.current, e.target.files);
          e.target.value = '';
        }}
      />

      {feedback && (
        <p className="helper" role="alert" style={{ color: 'var(--danger)' }}>
          {feedback}
        </p>
      )}

      {instantProviders.map((provider) => {
        if (provider.capabilities.canCreateProject) {
          return (
            <div key={provider.id} style={{ marginTop: 10 }}>
              <div className="prop-heading grid-heading">{tProvider(provider.labelKey)}</div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  className="dialog-query"
                  type="text"
                  value={newName}
                  aria-label={tProvider(provider.labelKey)}
                  onChange={(e) => setNewName(e.target.value)}
                />
                <button
                  type="button"
                  className="primary"
                  style={{ whiteSpace: 'nowrap' }}
                  onClick={() =>
                    void handleOpenInstant(provider, {
                      providerId: provider.id,
                      id: `new-${Date.now()}`,
                      name: newName.trim() || 'Untitled',
                    })
                  }
                >
                  + {t('explorer.openButton')}
                </button>
              </div>
            </div>
          );
        }

        const list = instantLists[provider.id] ?? [];
        if (list.length === 0) return null;
        return (
          <div key={provider.id} style={{ marginTop: 10 }}>
            <div className="prop-heading grid-heading">{tProvider(provider.labelKey)}</div>
            <div className="pick-list">
              {list.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="pick-row"
                  onClick={() => void handleOpenInstant(provider, item)}
                >
                  <Icon name="project" />
                  <span>{item.name}</span>
                  <small>
                    {projects.has(item.id) ? t('dialogs.openedBadge') : item.hint ?? ''}
                  </small>
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </React.Fragment>
  );
};

const OpenFileDialogContent: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { t } = useI18n();
  const projects = useWorkspaceStore((s) => s.projects);
  const openDocument = useWorkspaceStore((s) => s.openDocument);
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTimeout(() => inputRef.current?.focus(), 0);
  }, []);

  const allDocs = useMemo(() => {
    const out: Array<{ doc: DocumentRef; projectName: string }> = [];
    for (const proj of projects.values()) {
      for (const doc of proj.documents) {
        out.push({ doc, projectName: proj.descriptor.name });
      }
    }
    const q = query.trim().toLocaleLowerCase();
    if (!q) return out;
    return out.filter((row) =>
      `${row.doc.path} ${row.projectName}`.toLocaleLowerCase().includes(q),
    );
  }, [projects, query]);

  return (
    <React.Fragment>
      <input
        ref={inputRef}
        className="dialog-query"
        type="search"
        value={query}
        placeholder={t('dialogs.openFilePlaceholder')}
        aria-label={t('dialogs.openFilePlaceholder')}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && allDocs[0]) {
            e.preventDefault();
            onClose();
            void openDocument(allDocs[0].doc);
          }
        }}
      />
      <div className="pick-list">
        {allDocs.length === 0 ? (
          <p className="helper">{t('dialogs.noMatches')}</p>
        ) : (
          allDocs.map(({ doc, projectName }) => (
            <button
              key={doc.id}
              type="button"
              className="pick-row"
              onClick={() => {
                onClose();
                void openDocument(doc);
              }}
            >
              <FileTypeIcon kind={doc.kind} />
              <span>{doc.path}</span>
              <small>{projectName}</small>
            </button>
          ))
        )}
      </div>
    </React.Fragment>
  );
};

export type PreferencesTabId = 'grid' | 'editor' | 'routing' | 'libraries' | 'profile';

export interface PreferencesDialogProps {
  initialTab?: PreferencesDialogTab;
  onClose?: () => void;
}

function normalizePreferencesTab(initialTab?: PreferencesDialogTab): PreferencesTabId {
  if (initialTab === 'colors') return 'editor';
  if (initialTab === 'storage') return 'profile';
  if (
    initialTab === 'grid' ||
    initialTab === 'editor' ||
    initialTab === 'routing' ||
    initialTab === 'libraries' ||
    initialTab === 'profile'
  ) {
    return initialTab;
  }
  return 'grid';
}

function libKindBadge(kind: LibrarySourceKind): string {
  switch (kind) {
    case 'kicad_sym':
      return 'SYM';
    case 'kicad_pretty':
      return 'FP';
    case 'folder':
      return 'FOLDER';
    case 'sqlite_dbl':
      return 'DBL';
    case 'http':
      return 'HTTP';
  }
}

const EDITOR_KINDS: readonly EditorKind[] = ['sch', 'pcb', 'sym', 'fp'];

function patchEditor(
  kind: EditorKind,
  patch: DeepPartial<EditorProfileSettings>,
): DeepPartial<UserProfileV1> {
  const editors: DeepPartial<UserProfileV1['editors']> = {};
  editors[kind] = patch;
  return { editors };
}

async function readBrowserFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer());
  }
  if (typeof file.text === 'function') {
    return new TextEncoder().encode(await file.text());
  }
  return new Uint8Array();
}

const PreferencesDialogContent: React.FC<{
  initialTab?: PreferencesDialogTab;
  onClose: () => void;
}> = ({ initialTab, onClose }) => {
  const { t, fmtNum } = useI18n();
  const workbench = useContext(WorkbenchContext);
  const activeTab = workbench?.activeTab ?? null;

  const profile = useProfileStore((s) => s.profile);
  const provider = useProfileStore((s) => s.provider);
  const saving = useProfileStore((s) => s.saving);
  const lastError = useProfileStore((s) => s.lastError);
  const updateProfile = useProfileStore((s) => s.updateProfile);
  const updateEditorGrid = useProfileStore((s) => s.updateEditorGrid);
  const replaceProfile = useProfileStore((s) => s.replaceProfile);
  const resetProfile = useProfileStore((s) => s.resetProfile);
  const services = useWorkspaceStore((s) => s.services);
  const libraryManager = services?.libraryManager;

  const [tab, setTab] = useState<PreferencesTabId>(() => normalizePreferencesTab(initialTab));
  const [libVersion, setLibVersion] = useState(0);
  const [editorKind, setEditorKind] = useState<EditorKind>(activeTab?.kind ?? 'pcb');
  const [stepDraft, setStepDraft] = useState<string>(() =>
    String(profile.editors[activeTab?.kind ?? 'pcb'].grid.stepMm),
  );
  const [minSpacingDraft, setMinSpacingDraft] = useState<string>(() =>
    String(profile.editors[activeTab?.kind ?? 'pcb'].grid.minSpacingPx),
  );
  const [importReport, setImportReport] = useState<ProfileImportReport | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ text: string; isError?: boolean } | null>(null);
  const [libErrorMsg, setLibErrorMsg] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const libFilesInputRef = useRef<HTMLInputElement | null>(null);
  const libFolderInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (initialTab !== undefined) {
      setTab(normalizePreferencesTab(initialTab));
    }
  }, [initialTab]);

  useEffect(() => {
    if (!libraryManager?.subscribe) return;
    return libraryManager.subscribe(() => setLibVersion((v) => v + 1));
  }, [libraryManager]);

  const editorSettings = profile.editors[editorKind];
  const grid = editorSettings.grid;

  useEffect(() => {
    setStepDraft(String(grid.stepMm));
  }, [editorKind, grid.stepMm]);

  useEffect(() => {
    setMinSpacingDraft(String(grid.minSpacingPx));
  }, [editorKind, grid.minSpacingPx]);

  const allLibrarySources = useMemo<LibrarySourceConfig[]>(() => {
    void libVersion;
    if (libraryManager) {
      return libraryManager.getSources();
    }
    return profile.libraries;
  }, [libraryManager, libVersion, profile.libraries]);

  const projectLibrarySources = useMemo(
    () => allLibrarySources.filter((s) => s.scope === 'project'),
    [allLibrarySources],
  );
  const globalLibrarySources = useMemo(
    () => allLibrarySources.filter((s) => s.scope === 'global'),
    [allLibrarySources],
  );

  const syncGlobalSourcesToProfile = () => {
    if (!libraryManager) return;
    const globals = libraryManager.getSources().filter((s) => s.scope === 'global');
    useProfileStore.getState().updateProfile({ libraries: globals });
  };

  const libStatusInfo = (src: LibrarySourceConfig): { label: string; className: string } => {
    const status = !src.enabled ? 'disabled' : (src.status ?? 'ready');
    switch (status) {
      case 'needs_reconnect':
        return { label: t('preferences.libStatusNeedsReconnect'), className: 'needs-reconnect' };
      case 'indexing':
        return { label: t('preferences.libStatusIndexing'), className: 'indexing' };
      case 'error':
        return { label: t('preferences.libStatusError'), className: 'error' };
      case 'disabled':
        return { label: t('preferences.libStatusDisabled'), className: 'disabled' };
      case 'ready':
      default:
        return { label: t('preferences.libStatusReady'), className: 'ready' };
    }
  };

  const handleAddLibraryFolder = async () => {
    setLibErrorMsg(null);
    if (
      libraryManager?.addFolderFromPicker &&
      typeof window !== 'undefined' &&
      'showDirectoryPicker' in window
    ) {
      setBusyAction(true);
      try {
        await libraryManager.addFolderFromPicker();
        syncGlobalSourcesToProfile();
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setLibErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setBusyAction(false);
      }
      return;
    }
    libFolderInputRef.current?.click();
  };

  const handleAddLibraryFiles = async () => {
    setLibErrorMsg(null);
    if (
      libraryManager?.addFilesFromPicker &&
      typeof window !== 'undefined' &&
      'showOpenFilePicker' in window
    ) {
      setBusyAction(true);
      try {
        await libraryManager.addFilesFromPicker();
        syncGlobalSourcesToProfile();
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setLibErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setBusyAction(false);
      }
      return;
    }
    libFilesInputRef.current?.click();
  };

  const handleLibraryInputChange = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || !libraryManager?.addFilesFromInput) return;
    setLibErrorMsg(null);
    setBusyAction(true);
    try {
      await libraryManager.addFilesFromInput(fileList);
      syncGlobalSourcesToProfile();
    } catch (err) {
      setLibErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleToggleLibrarySource = async (src: LibrarySourceConfig, enabled: boolean) => {
    setLibErrorMsg(null);
    if (libraryManager) {
      setBusyAction(true);
      try {
        await libraryManager.setSourceEnabled(src.id, enabled);
        syncGlobalSourcesToProfile();
      } catch (err) {
        setLibErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(false);
      }
      return;
    }
    updateProfile({
      libraries: profile.libraries.map((item) =>
        item.id === src.id
          ? { ...item, enabled, status: enabled ? 'ready' : 'disabled' }
          : item,
      ),
    });
  };

  const handleReindexLibrarySource = async (src: LibrarySourceConfig) => {
    if (!libraryManager) return;
    setLibErrorMsg(null);
    setBusyAction(true);
    try {
      await libraryManager.reindexSource(src.id);
      syncGlobalSourcesToProfile();
    } catch (err) {
      setLibErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleRemoveLibrarySource = async (src: LibrarySourceConfig) => {
    setLibErrorMsg(null);
    if (libraryManager) {
      setBusyAction(true);
      try {
        await libraryManager.removeSource(src.id);
        syncGlobalSourcesToProfile();
      } catch (err) {
        setLibErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(false);
      }
      return;
    }
    updateProfile({
      libraries: profile.libraries.filter((item) => item.id !== src.id),
    });
  };

  const editorLabel = (kind: EditorKind): string => {
    switch (kind) {
      case 'sch':
        return t('editors.sch');
      case 'pcb':
        return t('editors.pcb');
      case 'sym':
        return t('editors.sym');
      case 'fp':
        return t('editors.fp');
    }
  };

  const storageBackendLabel = (kind?: ProfileProviderKind): string => {
    switch (kind) {
      case 'indexeddb':
        return t('preferences.storageIndexedDb');
      case 'local-dir':
        return t('preferences.storageLocalDir');
      case 'http':
        return t('preferences.storageHttp');
      case 'memory':
      default:
        return t('preferences.storageMemory');
    }
  };

  const handleImportFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setBusyAction(true);
    setStatusMsg(null);
    try {
      const fileMap = new Map<string, Uint8Array>();
      for (const file of Array.from(fileList)) {
        const relPath =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        fileMap.set(relPath, await readBrowserFileBytes(file));
      }
      const { merged, report } = importKiCadDesktopProfile(
        fileMap,
        useProfileStore.getState().profile,
      );
      setImportReport(report);
      if (report.importedFiles.length === 0 && report.warnings.length === 0) {
        setStatusMsg({ text: t('preferences.importNoRecognizedFiles'), isError: true });
      } else {
        await replaceProfile(merged);
      }
    } catch (err) {
      setStatusMsg({
        text: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleExportProfile = () => {
    if (typeof document === 'undefined' || typeof URL === 'undefined') return;
    const json = JSON.stringify(useProfileStore.getState().profile, null, 2);
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a = document.createElement('a');
    a.download = 'kicad-web-gui-profile.v1.json';
    a.href = url;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const canConnectLocalDir = Boolean(
    services?.connectLocalProfileDir &&
      typeof window !== 'undefined' &&
      'showDirectoryPicker' in window,
  );

  const handleConnectLocalDir = async () => {
    if (!services?.connectLocalProfileDir) return;
    setBusyAction(true);
    setStatusMsg(null);
    try {
      await services.connectLocalProfileDir();
      setStatusMsg({ text: t('preferences.connectLocalDirConnected') });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setStatusMsg({
          text: err instanceof Error ? err.message : String(err),
          isError: true,
        });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmReset = async () => {
    setBusyAction(true);
    setStatusMsg(null);
    try {
      await resetProfile();
      setConfirmReset(false);
      setImportReport(null);
      setStatusMsg({ text: t('preferences.resetDone') });
    } catch (err) {
      setStatusMsg({
        text: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    } finally {
      setBusyAction(false);
    }
  };

  const matchingPreset = grid.presetsMm.find((p) => Math.abs(p - grid.stepMm) < 1e-6);
  const pcbSettings = profile.editors.pcb;

  return (
    <div className="pref-root">
      <div className="pref-tabs" role="tablist" aria-label={t('dialogs.preferencesTitle')}>
        <button
          type="button"
          role="tab"
          data-pref-tab="grid"
          aria-selected={tab === 'grid'}
          className={`pref-tab${tab === 'grid' ? ' active' : ''}`}
          onClick={() => setTab('grid')}
        >
          {t('preferences.tabGrid')}
        </button>
        <button
          type="button"
          role="tab"
          data-pref-tab="editor"
          aria-selected={tab === 'editor'}
          className={`pref-tab${tab === 'editor' ? ' active' : ''}`}
          onClick={() => setTab('editor')}
        >
          {t('preferences.tabEditor')}
        </button>
        <button
          type="button"
          role="tab"
          data-pref-tab="routing"
          aria-selected={tab === 'routing'}
          className={`pref-tab${tab === 'routing' ? ' active' : ''}`}
          onClick={() => setTab('routing')}
        >
          {t('preferences.tabRouting')}
        </button>
        <button
          type="button"
          role="tab"
          data-pref-tab="libraries"
          aria-selected={tab === 'libraries'}
          className={`pref-tab${tab === 'libraries' ? ' active' : ''}`}
          onClick={() => setTab('libraries')}
        >
          {t('preferences.tabLibraries')}
        </button>
        <button
          type="button"
          role="tab"
          data-pref-tab="profile"
          aria-selected={tab === 'profile'}
          className={`pref-tab${tab === 'profile' ? ' active' : ''}`}
          onClick={() => setTab('profile')}
        >
          {t('preferences.tabProfile')}
        </button>
      </div>

      <div className="pref-body">
        {tab === 'grid' && (
          <div className="pref-section" role="tabpanel">
            <label className="pref-row">
              <span>{t('preferences.editorLabel')}</span>
              <select
                aria-label={t('preferences.editorLabel')}
                value={editorKind}
                onChange={(e) => setEditorKind(e.target.value as EditorKind)}
              >
                {EDITOR_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {editorLabel(kind)}
                  </option>
                ))}
              </select>
            </label>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={grid.visible}
                onChange={(e) => updateEditorGrid(editorKind, { visible: e.target.checked })}
              />
              <span>{t('preferences.gridVisible')}</span>
            </label>

            <div className="pref-row">
              <label htmlFor="pref-grid-step">{t('preferences.gridStep')}</label>
              <div className="pref-inline-controls">
                <input
                  id="pref-grid-step"
                  type="number"
                  min={0.001}
                  max={254}
                  step="any"
                  value={stepDraft}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setStepDraft(raw);
                    const num = Number(raw);
                    if (Number.isFinite(num) && num > 0) {
                      updateEditorGrid(editorKind, { stepMm: num });
                    }
                  }}
                  onBlur={() =>
                    setStepDraft(String(useProfileStore.getState().profile.editors[editorKind].grid.stepMm))
                  }
                />
                <select
                  aria-label={t('preferences.gridPreset')}
                  value={matchingPreset !== undefined ? String(matchingPreset) : ''}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v > 0) {
                      updateEditorGrid(editorKind, { stepMm: v });
                    }
                  }}
                >
                  {matchingPreset === undefined && (
                    <option value="" disabled>
                      {fmtNum(grid.stepMm, 4)} mm
                    </option>
                  )}
                  {grid.presetsMm.map((preset) => (
                    <option key={preset} value={String(preset)}>
                      {fmtNum(preset, 4)} mm
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <label className="pref-row">
              <span>{t('preferences.gridStyle')}</span>
              <select
                aria-label={t('preferences.gridStyle')}
                value={grid.style}
                onChange={(e) => updateEditorGrid(editorKind, { style: e.target.value as GridStyle })}
              >
                <option value="dots">{t('preferences.gridStyleDots')}</option>
                <option value="lines">{t('preferences.gridStyleLines')}</option>
                <option value="small_crosses">{t('preferences.gridStyleSmallCrosses')}</option>
              </select>
            </label>

            <label className="pref-row">
              <span>{t('preferences.gridMinSpacing')}</span>
              <input
                type="number"
                min={2}
                max={200}
                step={1}
                aria-label={t('preferences.gridMinSpacing')}
                value={minSpacingDraft}
                onChange={(e) => {
                  const raw = e.target.value;
                  setMinSpacingDraft(raw);
                  const num = Number(raw);
                  if (Number.isFinite(num) && num >= 2) {
                    updateEditorGrid(editorKind, { minSpacingPx: Math.round(num) });
                  }
                }}
                onBlur={() =>
                  setMinSpacingDraft(
                    String(useProfileStore.getState().profile.editors[editorKind].grid.minSpacingPx),
                  )
                }
              />
            </label>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={grid.overridesEnabled}
                onChange={(e) =>
                  updateEditorGrid(editorKind, { overridesEnabled: e.target.checked })
                }
              />
              <span>{t('preferences.gridOverrides')}</span>
            </label>
          </div>
        )}

        {tab === 'editor' && (
          <div className="pref-section" role="tabpanel">
            <label className="pref-row">
              <span>{t('preferences.editorLabel')}</span>
              <select
                aria-label={t('preferences.editorLabel')}
                value={editorKind}
                onChange={(e) => setEditorKind(e.target.value as EditorKind)}
              >
                {EDITOR_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {editorLabel(kind)}
                  </option>
                ))}
              </select>
            </label>

            <label className="pref-row">
              <span>{t('preferences.units')}</span>
              <select
                aria-label={t('preferences.units')}
                value={editorSettings.units}
                onChange={(e) =>
                  updateProfile(patchEditor(editorKind, { units: e.target.value as DisplayUnits }))
                }
              >
                <option value="mm">{t('preferences.unitsMm')}</option>
                <option value="mil">{t('preferences.unitsMil')}</option>
                <option value="in">{t('preferences.unitsIn')}</option>
              </select>
            </label>

            <label className="pref-row">
              <span>{t('preferences.cursorStyle')}</span>
              <select
                aria-label={t('preferences.cursorStyle')}
                value={editorSettings.cursorStyle}
                onChange={(e) =>
                  updateProfile(
                    patchEditor(editorKind, { cursorStyle: e.target.value as CursorStyle }),
                  )
                }
              >
                <option value="small_cross">{t('preferences.cursorSmallCross')}</option>
                <option value="full_cross">{t('preferences.cursorFullCross')}</option>
              </select>
            </label>

            <label className="pref-row">
              <span>{t('preferences.menuBarMode')}</span>
              <select
                aria-label={t('preferences.menuBarMode')}
                data-pref-control="menu-bar-mode"
                value={profile.ui.menuBarMode ?? 'compact'}
                onChange={(e) =>
                  updateProfile({
                    ui: {
                      menuBarMode: (e.target.value === 'classic'
                        ? 'classic'
                        : 'compact') as MenuBarMode,
                    },
                  })
                }
              >
                <option value="compact">{t('preferences.menuBarCompact')}</option>
                <option value="classic">{t('preferences.menuBarClassic')}</option>
              </select>
            </label>

            <div className="prop-heading pref-heading">{t('preferences.inputHeading')}</div>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={profile.input.centerOnZoom}
                onChange={(e) => updateProfile({ input: { centerOnZoom: e.target.checked } })}
              />
              <span>{t('preferences.centerOnZoom')}</span>
            </label>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={profile.input.zoomAcceleration}
                onChange={(e) => updateProfile({ input: { zoomAcceleration: e.target.checked } })}
              />
              <span>{t('preferences.zoomAcceleration')}</span>
            </label>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={profile.input.reverseScrollZoom}
                onChange={(e) => updateProfile({ input: { reverseScrollZoom: e.target.checked } })}
              />
              <span>{t('preferences.reverseScrollZoom')}</span>
            </label>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={profile.input.autoPan}
                onChange={(e) => updateProfile({ input: { autoPan: e.target.checked } })}
              />
              <span>{t('preferences.autoPan')}</span>
            </label>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={profile.input.horizontalPan}
                onChange={(e) => updateProfile({ input: { horizontalPan: e.target.checked } })}
              />
              <span>{t('preferences.horizontalPan')}</span>
            </label>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={profile.input.reverseScrollPanH}
                onChange={(e) => updateProfile({ input: { reverseScrollPanH: e.target.checked } })}
              />
              <span>{t('preferences.reverseScrollPanH')}</span>
            </label>
          </div>
        )}

        {tab === 'routing' && (
          <div className="pref-section" role="tabpanel">
            <div className="prop-heading pref-heading">{t('preferences.routingHeading')}</div>

            <label className="pref-row">
              <span>{t('preferences.routingMode')}</span>
              <select
                aria-label={t('preferences.routingMode')}
                value={profile.routing.mode}
                onChange={(e) => updateProfile({ routing: { mode: e.target.value as RoutingMode } })}
              >
                <option value="highlight">{t('preferences.routingHighlight')}</option>
                <option value="shove">{t('preferences.routingShove')}</option>
                <option value="walkaround">{t('preferences.routingWalkaround')}</option>
              </select>
            </label>

            <label className="pref-row">
              <span>{t('preferences.magneticPads')}</span>
              <select
                aria-label={t('preferences.magneticPads')}
                value={profile.routing.magneticPads}
                onChange={(e) =>
                  updateProfile({ routing: { magneticPads: e.target.value as MagneticOption } })
                }
              >
                <option value="off">{t('preferences.optionOff')}</option>
                <option value="routing">{t('preferences.optionRouting')}</option>
                <option value="always">{t('preferences.optionAlways')}</option>
              </select>
            </label>

            <label className="pref-row">
              <span>{t('preferences.magneticTracks')}</span>
              <select
                aria-label={t('preferences.magneticTracks')}
                value={profile.routing.magneticTracks}
                onChange={(e) =>
                  updateProfile({ routing: { magneticTracks: e.target.value as MagneticOption } })
                }
              >
                <option value="off">{t('preferences.optionOff')}</option>
                <option value="routing">{t('preferences.optionRouting')}</option>
                <option value="always">{t('preferences.optionAlways')}</option>
              </select>
            </label>

            <label className="pref-row">
              <span>{t('preferences.showClearance')}</span>
              <select
                aria-label={t('preferences.showClearance')}
                value={profile.routing.showClearance}
                onChange={(e) =>
                  updateProfile({ routing: { showClearance: e.target.value as MagneticOption } })
                }
              >
                <option value="off">{t('preferences.optionOff')}</option>
                <option value="routing">{t('preferences.optionRouting')}</option>
                <option value="always">{t('preferences.optionAlways')}</option>
              </select>
            </label>

            <div className="prop-heading pref-heading">{t('preferences.pcbDisplayHeading')}</div>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={pcbSettings.trackFill ?? true}
                onChange={(e) =>
                  updateProfile({ editors: { pcb: { trackFill: e.target.checked } } })
                }
              />
              <span>{t('preferences.trackFill')}</span>
            </label>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={pcbSettings.viaFill ?? true}
                onChange={(e) =>
                  updateProfile({ editors: { pcb: { viaFill: e.target.checked } } })
                }
              />
              <span>{t('preferences.viaFill')}</span>
            </label>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={pcbSettings.padFill ?? true}
                onChange={(e) =>
                  updateProfile({ editors: { pcb: { padFill: e.target.checked } } })
                }
              />
              <span>{t('preferences.padFill')}</span>
            </label>

            <label className="pref-row pref-check">
              <input
                type="checkbox"
                checked={pcbSettings.padNumbers ?? true}
                onChange={(e) =>
                  updateProfile({ editors: { pcb: { padNumbers: e.target.checked } } })
                }
              />
              <span>{t('preferences.padNumbers')}</span>
            </label>
          </div>
        )}

        {tab === 'libraries' && (
          <div className="pref-section" role="tabpanel">
            <section data-lib-section="project">
              <div className="prop-heading pref-heading">
                {t('preferences.projectLibrariesHeading')}
              </div>
              {projectLibrarySources.length === 0 ? (
                <p className="pref-hint">{t('preferences.projectLibrariesEmpty')}</p>
              ) : (
                <div className="pref-lib-list">
                  {projectLibrarySources.map((src) => (
                    <div key={src.id} className="pref-lib-card" data-lib-source-id={src.id}>
                      <div className="pref-lib-main">
                        <div className="pref-lib-title">
                          <strong>{src.name}</strong>
                          <span className="pref-lib-kind">{libKindBadge(src.kind)}</span>
                          <span className="pref-lib-count">
                            {t('preferences.libSourceItems', { count: src.itemCount ?? 0 })}
                          </span>
                        </div>
                        {src.location && (
                          <div className="pref-lib-meta">{src.location}</div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section data-lib-section="global">
              <div className="prop-heading pref-heading">
                {t('preferences.globalLibrariesHeading')}
              </div>

              <div className="pref-actions-row">
                <button
                  type="button"
                  className="pref-btn"
                  data-action="add-lib-folder"
                  disabled={busyAction}
                  onClick={() => void handleAddLibraryFolder()}
                >
                  <Icon name="folderPlus" />
                  <span>{t('preferences.addLibraryFolder')}</span>
                </button>
                <button
                  type="button"
                  className="pref-btn"
                  data-action="add-lib-files"
                  disabled={busyAction}
                  onClick={() => void handleAddLibraryFiles()}
                >
                  <Icon name="files" />
                  <span>{t('preferences.addLibraryFiles')}</span>
                </button>
              </div>

              <input
                ref={libFilesInputRef}
                data-pref-lib-input="files"
                type="file"
                multiple
                accept=".kicad_sym,.kicad_mod,.kicad_dbl"
                hidden
                onChange={(e) => {
                  void handleLibraryInputChange(e.target.files);
                  e.target.value = '';
                }}
              />
              <input
                ref={(el) => {
                  libFolderInputRef.current = el;
                  if (el) {
                    el.setAttribute('webkitdirectory', '');
                    el.setAttribute('directory', '');
                  }
                }}
                data-pref-lib-input="folder"
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  void handleLibraryInputChange(e.target.files);
                  e.target.value = '';
                }}
              />

              {libErrorMsg && (
                <p className="pref-status error" role="alert">
                  {libErrorMsg}
                </p>
              )}

              {globalLibrarySources.length === 0 ? (
                <p className="pref-hint">{t('preferences.globalLibrariesEmpty')}</p>
              ) : (
                <div className="pref-lib-list">
                  {globalLibrarySources.map((src) => {
                    const status = libStatusInfo(src);
                    return (
                      <div key={src.id} className="pref-lib-card" data-lib-source-id={src.id}>
                        <div className="pref-lib-main">
                          <div className="pref-lib-title">
                            <strong>{src.name}</strong>
                            <span className="pref-lib-kind">{libKindBadge(src.kind)}</span>
                            <span className="pref-lib-count">
                              {t('preferences.libSourceItems', { count: src.itemCount ?? 0 })}
                            </span>
                            <span className={`pref-lib-status ${status.className}`}>
                              {status.label}
                            </span>
                          </div>
                          {src.location && (
                            <div className="pref-lib-meta">{src.location}</div>
                          )}
                          {src.kind === 'sqlite_dbl' && (
                            <div className="pref-lib-note">
                              {t('preferences.libDblStageNote')}
                            </div>
                          )}
                          {src.error && (
                            <div className="pref-lib-error" role="alert">
                              {src.error}
                            </div>
                          )}
                        </div>
                        <div className="pref-lib-actions">
                          <label className="pref-switch" title={t('preferences.libSourceEnabled')}>
                            <input
                              type="checkbox"
                              role="switch"
                              aria-label={t('preferences.libSourceEnabled')}
                              checked={src.enabled}
                              disabled={busyAction}
                              onChange={(e) =>
                                void handleToggleLibrarySource(src, e.target.checked)
                              }
                            />
                            <span>{t('preferences.libSourceEnabled')}</span>
                          </label>
                          {libraryManager && (
                            <button
                              type="button"
                              className="pref-btn"
                              data-action="reindex-lib-source"
                              disabled={busyAction}
                              onClick={() => void handleReindexLibrarySource(src)}
                            >
                              {t('preferences.libSourceReindex')}
                            </button>
                          )}
                          <button
                            type="button"
                            className="pref-btn danger"
                            data-action="remove-lib-source"
                            disabled={busyAction}
                            onClick={() => void handleRemoveLibrarySource(src)}
                          >
                            {t('preferences.libSourceRemove')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {tab === 'profile' && (
          <div className="pref-section" role="tabpanel">
            <div className="prop-heading pref-heading">{t('preferences.storageHeading')}</div>

            <div className="pref-row">
              <span>{t('preferences.storageBackend')}</span>
              <div className="pref-inline-controls">
                <span className="pref-badge" data-provider-kind={provider?.kind ?? 'memory'}>
                  {storageBackendLabel(provider?.kind)}
                </span>
                {provider?.label && <small className="pref-provider-label">{provider.label}</small>}
                {saving && <small className="pref-provider-label">{t('preferences.saving')}</small>}
              </div>
            </div>

            {lastError && (
              <p className="pref-status error" role="alert">
                {lastError}
              </p>
            )}

            <div className="prop-heading pref-heading">{t('preferences.importHeading')}</div>
            <p className="pref-hint">{t('preferences.importHint')}</p>

            <div className="pref-actions-row">
              <button
                type="button"
                className="pref-btn"
                disabled={busyAction}
                onClick={() => filesInputRef.current?.click()}
              >
                <Icon name="files" />
                <span>{t('preferences.importFilesBtn')}</span>
              </button>
              <button
                type="button"
                className="pref-btn"
                disabled={busyAction}
                onClick={() => folderInputRef.current?.click()}
              >
                <Icon name="folderPlus" />
                <span>{t('preferences.importFolderBtn')}</span>
              </button>
            </div>

            <input
              ref={filesInputRef}
              data-pref-import="files"
              type="file"
              multiple
              accept=".json"
              hidden
              onChange={(e) => {
                void handleImportFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <input
              ref={(el) => {
                folderInputRef.current = el;
                if (el) {
                  el.setAttribute('webkitdirectory', '');
                  el.setAttribute('directory', '');
                }
              }}
              data-pref-import="folder"
              type="file"
              multiple
              hidden
              onChange={(e) => {
                void handleImportFiles(e.target.files);
                e.target.value = '';
              }}
            />

            {importReport && (
              <div className="pref-report" role="status">
                <strong>{t('preferences.importReportTitle')}</strong>
                <div className="pref-report-grid">
                  <div>
                    <small>
                      {t('preferences.importFilesCount', {
                        count: importReport.importedFiles.length,
                      })}
                    </small>
                    <span>
                      {importReport.importedFiles.length > 0
                        ? importReport.importedFiles.join(', ')
                        : t('preferences.importNone')}
                    </span>
                  </div>
                  <div>
                    <small>
                      {t('preferences.importSectionsCount', {
                        count: importReport.importedSections.length,
                      })}
                    </small>
                    <span>
                      {importReport.importedSections.length > 0
                        ? importReport.importedSections.join(', ')
                        : t('preferences.importNone')}
                    </span>
                  </div>
                  <div>
                    <small>
                      {t('preferences.importSkippedCount', {
                        count: importReport.skippedItems.length,
                      })}
                    </small>
                    <span>
                      {importReport.skippedItems.length > 0
                        ? importReport.skippedItems.join(', ')
                        : t('preferences.importNone')}
                    </span>
                  </div>
                  {importReport.warnings.length > 0 && (
                    <div className="pref-report-warn">
                      <small>
                        {t('preferences.importWarningsCount', {
                          count: importReport.warnings.length,
                        })}
                      </small>
                      <span>{importReport.warnings.join('; ')}</span>
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="prop-heading pref-heading">{t('preferences.actionsHeading')}</div>

            <div className="pref-actions-row">
              <button
                type="button"
                className="pref-btn"
                disabled={busyAction}
                onClick={handleExportProfile}
              >
                <span>{t('preferences.exportJsonBtn')}</span>
              </button>

              {canConnectLocalDir && (
                <button
                  type="button"
                  className="pref-btn"
                  disabled={busyAction}
                  onClick={() => void handleConnectLocalDir()}
                >
                  <Icon name="folderPlus" />
                  <span>{t('preferences.connectLocalDirBtn')}</span>
                </button>
              )}

              {!confirmReset ? (
                <button
                  type="button"
                  className="pref-btn danger"
                  disabled={busyAction}
                  onClick={() => setConfirmReset(true)}
                >
                  <span>{t('preferences.resetBtn')}</span>
                </button>
              ) : (
                <div className="pref-confirm-reset">
                  <span>{t('preferences.resetConfirmPrompt')}</span>
                  <button
                    type="button"
                    className="pref-btn danger"
                    disabled={busyAction}
                    onClick={() => void handleConfirmReset()}
                  >
                    <span>{t('preferences.resetConfirmBtn')}</span>
                  </button>
                  <button
                    type="button"
                    className="pref-btn"
                    disabled={busyAction}
                    onClick={() => setConfirmReset(false)}
                  >
                    <span>{t('dialogs.cancel')}</span>
                  </button>
                </div>
              )}
            </div>

            {statusMsg && (
              <p className={`pref-status${statusMsg.isError ? ' error' : ''}`} role="status">
                {statusMsg.text}
              </p>
            )}
          </div>
        )}
      </div>

      <div className="dialog-actions pref-footer">
        <button type="button" onClick={onClose}>
          {t('dialogs.close')}
        </button>
      </div>
    </div>
  );
};

export const PreferencesDialog: React.FC<PreferencesDialogProps> = ({
  initialTab,
  onClose = () => {},
}) => {
  const { t } = useI18n();
  return (
    <ModalFrame
      title={t('dialogs.preferencesTitle')}
      className="modal-preferences"
      onClose={onClose}
    >
      <PreferencesDialogContent initialTab={initialTab} onClose={onClose} />
    </ModalFrame>
  );
};

export const Dialogs: React.FC = () => {
  const { t, fmtNum } = useI18n();
  const {
    dialog,
    closeDialog,
    activeTab,
    activeEngine,
    engineState,
  } = useWorkbench();
  const openProject = useWorkspaceStore((s) => s.openProject);
  const saveTab = useWorkspaceStore((s) => s.saveTab);
  const saveProject = useWorkspaceStore((s) => s.saveProject);

  if (dialog.kind === 'none' || dialog.kind === 'command-palette') {
    return null;
  }

  if (dialog.kind === 'open-project') {
    return (
      <ModalFrame title={t('dialogs.openProjectTitle')} onClose={closeDialog}>
        <OpenProjectDialogContent onClose={closeDialog} />
      </ModalFrame>
    );
  }

  if (dialog.kind === 'open-file') {
    return (
      <ModalFrame title={t('dialogs.openFileTitle')} onClose={closeDialog}>
        <OpenFileDialogContent onClose={closeDialog} />
      </ModalFrame>
    );
  }

  if (dialog.kind === 'project-choice') {
    const { snapshot, choices } = dialog;
    return (
      <ModalFrame title={t('dialogs.chooseProjectFromFolder')} onClose={closeDialog}>
        <div className="pick-list">
          {choices.map((choice) => (
            <button
              key={choice}
              type="button"
              className="pick-row"
              onClick={() => {
                closeDialog();
                void openProject(snapshot, choice).catch((err) => {
                  useTaskStore
                    .getState()
                    .pushNotice(
                      t('errors.openFailed', {
                        reason: err instanceof Error ? err.message : String(err),
                      }),
                      'error',
                    );
                });
              }}
            >
              <Icon name="project" />
              <span>{choice}</span>
            </button>
          ))}
        </div>
      </ModalFrame>
    );
  }

  if (dialog.kind === 'preferences') {
    return (
      <PreferencesDialog
        initialTab={dialog.initialTab}
        onClose={closeDialog}
      />
    );
  }

  if (dialog.kind === 'grid-options') {
    const gridVisible = engineState.status?.gridVisible ?? true;
    const gridStep = engineState.status?.gridStepMm ?? 0.5;
    return (
      <ModalFrame title={t('dialogs.gridOptionsTitle')} onClose={closeDialog}>
        <button
          type="button"
          className="pick-row"
          disabled={!activeEngine}
          onClick={() => {
            if (activeEngine) {
              const nextVisible = !gridVisible;
              activeEngine.setGrid(nextVisible, gridStep);
              const profileState = useProfileStore.getState();
              if (profileState.loaded && activeTab) {
                profileState.updateEditorGrid(activeTab.kind, {
                  visible: nextVisible,
                  stepMm: gridStep,
                });
              }
            }
            closeDialog();
          }}
        >
          <span>{t('dialogs.gridToggle')}</span>
          <small>{gridVisible ? t('dialogs.gridEnabled') : t('dialogs.gridDisabled')}</small>
        </button>

        <div className="prop-heading grid-heading">{t('dialogs.gridStepHeading')}</div>
        {(GRID_STEPS.some((s) => Math.abs(s - gridStep) < 1e-4)
          ? GRID_STEPS
          : [...GRID_STEPS, gridStep].sort((a, b) => a - b)
        ).map((step) => (
          <button
            key={step}
            type="button"
            className="pick-row"
            disabled={!activeEngine}
            onClick={() => {
              if (activeEngine) {
                activeEngine.setGrid(gridVisible, step);
                const profileState = useProfileStore.getState();
                if (profileState.loaded && activeTab) {
                  profileState.updateEditorGrid(activeTab.kind, {
                    visible: gridVisible,
                    stepMm: step,
                  });
                }
              }
              closeDialog();
            }}
          >
            <span>{fmtNum(step, 2)} mm</span>
            <small>{Math.abs(step - gridStep) < 1e-4 ? '✓' : ''}</small>
          </button>
        ))}
      </ModalFrame>
    );
  }

  if (dialog.kind === 'shortcuts') {
    const rows: Array<[string, string]> = [
      [t('shortcuts.openProject'), 'Ctrl+Alt+O'],
      [t('shortcuts.openFile'), 'Ctrl+O'],
      [t('shortcuts.save'), 'Ctrl+S'],
      [t('shortcuts.nextTab'), 'Ctrl+PgUp / PgDn'],
      [t('shortcuts.explorer'), 'Ctrl+B'],
      [t('shortcuts.properties'), 'Ctrl+Alt+B'],
      [t('shortcuts.selectTool'), 'Esc'],
      [t('shortcuts.panTool'), 'H'],
      [t('shortcuts.measureTool'), 'M'],
      [t('shortcuts.zoomFit'), 'Home'],
      [t('shortcuts.undo'), 'Ctrl+Z'],
      [t('shortcuts.redo'), 'Ctrl+Shift+Z'],
      [t('shortcuts.commandPalette'), 'Ctrl+K'],
      [t('shortcuts.preferences'), 'Ctrl+,'],
    ];

    return (
      <ModalFrame title={t('dialogs.shortcutsTitle')} onClose={closeDialog}>
        {rows.map(([label, shortcut]) => (
          <div key={label} className="shortcut-row">
            <span>{label}</span>
            <kbd>{shortcut}</kbd>
          </div>
        ))}
      </ModalFrame>
    );
  }

  if (dialog.kind === 'confirm-close') {
    const title =
      dialog.mode === 'project'
        ? t('dialogs.confirmCloseProjectTitle')
        : t('dialogs.confirmCloseTitle');
    return (
      <ModalFrame title={title} onClose={closeDialog}>
        <div className="dialog-text">
          {dialog.paths.map((p) => (
            <div key={p}>{p}</div>
          ))}
        </div>
        <div className="dialog-actions">
          <button type="button" onClick={closeDialog}>
            {t('dialogs.cancel')}
          </button>
          <button
            type="button"
            onClick={() => {
              const finish = dialog.onFinish;
              closeDialog();
              finish();
            }}
          >
            {t('dialogs.discard')}
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => {
              const { mode, targetId, onFinish } = dialog;
              void (async () => {
                try {
                  const ok =
                    mode === 'project'
                      ? await saveProject(targetId)
                      : await saveTab(targetId);
                  if (ok) {
                    closeDialog();
                    onFinish();
                  }
                } catch (err) {
                  useTaskStore.getState().pushNotice(
                    t('errors.saveFailed', {
                      reason: err instanceof Error ? err.message : String(err),
                    }),
                    'error',
                  );
                }
              })();
            }}
          >
            {t('dialogs.save')}
          </button>
        </div>
      </ModalFrame>
    );
  }

  return null;
};
