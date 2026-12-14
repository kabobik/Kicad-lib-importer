import React, { Component, useCallback, useEffect, useMemo, useRef } from 'react';
import { useTaskStore, useWorkspaceStore } from '@kicad-web-gui/core';
import { Pcb3dViewport, type ModelBytesResolver } from '../pcb3d';
import { BreadcrumbBar } from './BreadcrumbBar';
import { FileTypeIcon, Icon } from './Icons';
import { ToolDock } from './ToolDock';
import { enrichLibraryPayload, useI18n, useWorkbench } from '../workbench-context';

interface Pcb3dErrorBoundaryProps {
  fallbackMessage: string;
  children: React.ReactNode;
}

interface Pcb3dErrorBoundaryState {
  hasError: boolean;
}

class Pcb3dErrorBoundary extends Component<Pcb3dErrorBoundaryProps, Pcb3dErrorBoundaryState> {
  state: Pcb3dErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): Pcb3dErrorBoundaryState {
    return { hasError: true };
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="pcb3d-fallback" role="status">
          {this.props.fallbackMessage}
        </div>
      );
    }
    return this.props.children;
  }
}

const PART_MIME = 'application/x-kicad-workbench-part';
const textDecoder = new TextDecoder('utf-8', { fatal: false });

export interface EditorStageProps {
  previewFile?: { projectId: string; path: string; name: string } | null;
  onClearPreview?: () => void;
}

export const EditorStage: React.FC<EditorStageProps> = ({ previewFile, onClearPreview }) => {
  const { t } = useI18n();
  const {
    activeTab,
    activeEngine,
    engineState,
    pendingPlacePart,
    setPendingPlacePart,
    setDialog,
    viewportMode = '2d',
    pcb3dToolMode = 'select-move',
    snapToGrid = true,
    snapToPads = true,
    pcb3dViewportRef,
    setPcb3dZoom,
    setPcb3dHoverCoords,
  } = useWorkbench();

  const projects = useWorkspaceStore((s) => s.projects);
  const services = useWorkspaceStore((s) => s.services);

  const stageHostRef = useRef<HTMLDivElement | null>(null);
  const lastHandledFocusSeqRef = useRef<number>(0);

  const isPcb3d = activeTab?.kind === 'pcb' && viewportMode === '3d';
  const activeProject = activeTab ? projects.get(activeTab.projectId) ?? null : null;

  // Mount EngineAdapter 2D viewport and track ResizeObserver (kept alive across 2D <-> 3D switches)
  useEffect(() => {
    const container = stageHostRef.current;
    if (!container || !activeEngine || previewFile) {
      return;
    }

    const unmount = activeEngine.mountViewport({ container });
    const rect = container.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      activeEngine.resize(rect.width, rect.height);
    }

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          activeEngine.resize(width, height);
        }
      });
      ro.observe(container);
    }

    return () => {
      ro?.disconnect();
      unmount();
    };
  }, [activeEngine, activeTab?.id, previewFile]);

  // Re-measure 2D viewport when switching back from 3D to 2D
  useEffect(() => {
    if (isPcb3d || !activeEngine || previewFile) return;
    const container = stageHostRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      activeEngine.resize(rect.width, rect.height);
    }
  }, [isPcb3d, activeEngine, previewFile]);

  // Route viewportFocus events (e.g., cross-probe or DRC marker focus) to 3D viewport
  useEffect(() => {
    const focus = engineState.lastViewportFocus;
    if (!isPcb3d || !focus || focus.seq === lastHandledFocusSeqRef.current) {
      return;
    }
    if (pcb3dViewportRef?.current) {
      lastHandledFocusSeqRef.current = focus.seq;
      pcb3dViewportRef.current.focusPoints([{ xMm: focus.xMm, yMm: focus.yMm }]);
    }
  }, [isPcb3d, engineState.lastViewportFocus, pcb3dViewportRef]);

  const resolveModelBytes = useCallback<ModelBytesResolver>(
    (modelPath) => {
      if (!activeProject || !modelPath) return null;
      const vfs = activeProject.vfs;
      const direct = vfs.getFile(modelPath);
      if (direct) return direct;
      const stripped = modelPath
        .replace(/^\$\{[^}]+\}\/?/, '')
        .replace(/^kicad-embed:\/\//, '');
      const normalized = stripped.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!normalized) return null;
      const exact = vfs.getFile(normalized);
      if (exact) return exact;
      const base = normalized.split('/').pop() ?? normalized;
      for (const path of vfs.listFiles()) {
        if (
          path === normalized ||
          path.endsWith(`/${normalized}`) ||
          (base && path.endsWith(`/${base}`)) ||
          path === base
        ) {
          return vfs.getFile(path) ?? null;
        }
      }
      return null;
    },
    [activeProject],
  );

  const previewText = useMemo(() => {
    if (!previewFile) return null;
    const project = projects.get(previewFile.projectId);
    const bytes = project?.vfs.getFile(previewFile.path);
    if (!bytes) return '';
    const raw = textDecoder.decode(bytes);
    if (/\.kicad_pro$/i.test(previewFile.path)) {
      try {
        return JSON.stringify(JSON.parse(raw), null, 2);
      } catch {
        return raw;
      }
    }
    return raw;
  }, [previewFile, projects]);

  const canDropLibraryPart = Boolean(
    activeEngine &&
      activeTab &&
      !previewFile &&
      (activeTab.kind === 'sch' || activeTab.kind === 'pcb'),
  );

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (canDropLibraryPart && e.dataTransfer.types.includes(PART_MIME)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    if (!canDropLibraryPart || !activeEngine || !activeTab) return;
    const raw = e.dataTransfer.getData(PART_MIME);
    if (!raw) return;

    e.preventDefault();
    let parsed: { providerId?: string; recordId?: string } | null = null;
    try {
      parsed = JSON.parse(raw) as { providerId?: string; recordId?: string };
    } catch {
      parsed = { recordId: raw };
    }
    if (!parsed?.recordId) return;

    const providers = services?.libraryProviders ?? [];
    const provider =
      providers.find((p) => p.id === parsed?.providerId) ?? providers[0];
    if (!provider) return;

    try {
      const rawPayload = await provider.resolvePayload(parsed.recordId);
      const payload = await enrichLibraryPayload(rawPayload, services?.baseLibraryResolver);
      const rect = stageHostRef.current?.getBoundingClientRect();
      const vx = rect ? e.clientX - rect.left : 0;
      const vy = rect ? e.clientY - rect.top : 0;
      const worldPt = activeEngine.screenToWorldMm?.(vx, vy) ?? undefined;

      if (activeTab.kind === 'pcb' || activeTab.kind === 'fp') {
        await activeEngine.placeFootprint(payload, worldPt);
      } else {
        await activeEngine.placeSymbol(payload, worldPt);
      }
      setPendingPlacePart(null);
    } catch (err) {
      useTaskStore
        .getState()
        .pushNotice(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handlePointerDownCapture = (e: React.PointerEvent<HTMLDivElement>) => {
    if (
      !activeEngine ||
      !activeTab ||
      !pendingPlacePart ||
      e.button !== 0 ||
      engineState.status?.activeTool !== 'place'
    ) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    const rect = stageHostRef.current?.getBoundingClientRect();
    const vx = rect ? e.clientX - rect.left : 0;
    const vy = rect ? e.clientY - rect.top : 0;
    const worldPt = activeEngine.screenToWorldMm?.(vx, vy) ?? undefined;
    const part = pendingPlacePart;
    setPendingPlacePart(null);

    void (async () => {
      if (activeTab.kind === 'pcb' || activeTab.kind === 'fp') {
        await activeEngine.placeFootprint(part, worldPt);
      } else {
        await activeEngine.placeSymbol(part, worldPt);
      }
    })();
  };

  if (previewFile) {
    return (
      <div id="document-pane" role="tabpanel">
        <div className="crumb-row">
          <div id="breadcrumb">
            <span>{projects.get(previewFile.projectId)?.descriptor.name ?? previewFile.projectId}</span>
            <Icon name="chevronRight" />
            <span>{previewFile.path}</span>
          </div>
          {activeTab && onClearPreview && (
            <button
              type="button"
              className="layer-pick"
              onClick={onClearPreview}
            >
              <Icon name="close" />
              <span>{t('dialogs.close')}</span>
            </button>
          )}
        </div>
        <div id="file-preview">
          <span id="preview-icon">
            <FileTypeIcon kind="settings" />
          </span>
          <h2 id="preview-name">{previewFile.name}</h2>
          <p>{t('stage.previewUnavailable')}</p>
          {previewText !== null && (
            <pre className="file-preview-code">{previewText}</pre>
          )}
        </div>
      </div>
    );
  }

  if (!activeTab) {
    const hasProjects = projects.size > 0;
    return (
      <div id="empty-editor">
        <Icon name="files" />
        <h2>{t('stage.emptyHeading')}</h2>
        <div className="empty-actions">
          <button
            type="button"
            className="primary"
            onClick={() =>
              setDialog({ kind: hasProjects ? 'open-file' : 'open-project' })
            }
          >
            {hasProjects ? t('stage.emptyOpenFile') : t('stage.emptyOpenProject')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      id="document-pane"
      role="tabpanel"
      aria-labelledby={`tab-${activeTab.id}`}
    >
      <BreadcrumbBar />

      {activeEngine ? (
        <div
          id="stage"
          data-viewport-mode={isPcb3d ? '3d' : '2d'}
          onDragOver={handleDragOver}
          onDrop={(e) => void handleDrop(e)}
        >
          <div
            ref={stageHostRef}
            className="viewport-host"
            hidden={isPcb3d}
            tabIndex={isPcb3d ? -1 : 0}
            aria-label={`${t(`editors.${activeTab.kind}`)} · ${activeTab.name}`}
            onPointerDownCapture={handlePointerDownCapture}
          />
          {isPcb3d && (
            <div className="pcb3d-host" data-testid="pcb3d-host">
              {engineState.pcb3dScene ? (
                <Pcb3dErrorBoundary fallbackMessage={t('stage.webglUnavailable')}>
                  <Pcb3dViewport
                    ref={pcb3dViewportRef}
                    scene={engineState.pcb3dScene}
                    appearance={engineState.appearance}
                    toolMode={pcb3dToolMode}
                    snapToGrid={snapToGrid}
                    snapToPads={snapToPads}
                    resolveModelBytes={resolveModelBytes}
                    onSelect={(ids) => activeEngine.select(ids)}
                    onMoveFootprints={(moves) => activeEngine.moveItems?.(moves)}
                    onTransformFootprints={(ops) => activeEngine.transformFootprints?.(ops)}
                    onSetModelTransform={(update) => activeEngine.setModelTransform?.(update)}
                    onZoomChange={setPcb3dZoom}
                    onHoverCoords={setPcb3dHoverCoords}
                  />
                </Pcb3dErrorBoundary>
              ) : (
                <div className="pcb3d-fallback" role="status">
                  {t('stage.webglUnavailable')}
                </div>
              )}
            </div>
          )}
          <ToolDock />
          <div className="viewport-footer">
            <span id="view-caption">
              {t(`editors.${activeTab.kind}`)} · {activeTab.name}
              {isPcb3d ? ` · ${t('stage.mode3d')}` : ''}
            </span>
          </div>
        </div>
      ) : (
        <div id="file-preview">
          <span id="preview-icon">
            <FileTypeIcon kind={activeTab.kind} />
          </span>
          <h2 id="preview-name">{activeTab.name}</h2>
          <p>{t('stage.previewUnavailable')}</p>
        </div>
      )}
    </div>
  );
};
