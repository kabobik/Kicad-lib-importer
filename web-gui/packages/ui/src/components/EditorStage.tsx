import React, { useEffect, useMemo, useRef } from 'react';
import { useTaskStore, useWorkspaceStore } from '@kicad-web-gui/core';
import { BreadcrumbBar } from './BreadcrumbBar';
import { FileTypeIcon, Icon } from './Icons';
import { ToolDock } from './ToolDock';
import { enrichLibraryPayload, useI18n, useWorkbench } from '../workbench-context';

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
  } = useWorkbench();

  const projects = useWorkspaceStore((s) => s.projects);
  const services = useWorkspaceStore((s) => s.services);

  const stageHostRef = useRef<HTMLDivElement | null>(null);

  // Mount EngineAdapter viewport and track ResizeObserver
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
      const isWasm = activeEngine.id.startsWith('wasm-');

      if (isWasm) {
        activeEngine.focusViewport?.(vx, vy);
      }

      if (activeTab.kind === 'pcb' || activeTab.kind === 'fp') {
        if (isWasm) {
          await activeEngine.placeFootprint(payload, worldPt, { interactive: true });
        } else {
          await activeEngine.placeFootprint(payload, worldPt);
        }
      } else {
        if (isWasm) {
          await activeEngine.placeSymbol(payload, worldPt, { interactive: true });
        } else {
          await activeEngine.placeSymbol(payload, worldPt);
        }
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
          onDragOver={handleDragOver}
          onDrop={(e) => void handleDrop(e)}
        >
          <div
            ref={stageHostRef}
            className="viewport-host"
            tabIndex={0}
            aria-label={`${t(`editors.${activeTab.kind}`)} · ${activeTab.name}`}
            onPointerDownCapture={handlePointerDownCapture}
          />
          <ToolDock />
          <div className="viewport-footer">
            <span id="view-caption">
              {t(`editors.${activeTab.kind}`)} · {activeTab.name}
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
