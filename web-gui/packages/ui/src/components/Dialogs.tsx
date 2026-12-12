import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentRef, ProjectSummary, WorkspaceProvider } from '@kicad-web-gui/protocol';
import { runBackgroundTask, useTaskStore, useWorkspaceStore } from '@kicad-web-gui/core';
import { FileTypeIcon, Icon } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

const GRID_STEPS = [0.05, 0.1, 0.25, 0.5, 1, 1.27, 2.54];

const ModalFrame: React.FC<{
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ title, onClose, children }) => {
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
      <div className="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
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

export const Dialogs: React.FC = () => {
  const { t, fmtNum } = useI18n();
  const {
    dialog,
    closeDialog,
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
              activeEngine.setGrid(!gridVisible, gridStep);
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
