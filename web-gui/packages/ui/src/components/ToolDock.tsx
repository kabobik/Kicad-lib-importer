import React, { useEffect, useRef, useState } from 'react';
import type { PcbAlignMode, ToolDef, ToolId } from '@kicad-web-gui/protocol';
import { Icon, type IconName } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

function toolIcon(tool: ToolDef): IconName {
  if (tool.icon === 'cursor' || tool.id === 'select') return 'cursor';
  if (tool.icon === 'hand' || tool.id === 'pan') return 'hand';
  if (tool.icon === 'route' || tool.id === 'line') return 'route';
  if (tool.icon === 'via' || tool.id === 'via') return 'via';
  if (tool.icon === 'ruler' || tool.id === 'measure') return 'ruler';
  if (tool.icon === 'pin') return 'pin';
  if (tool.icon === 'fp') return 'fp';
  return 'sym';
}

export const ToolDock: React.FC = () => {
  const { t } = useI18n();
  const {
    activeTab,
    activeEngine,
    engineState,
    setPendingPlacePart,
    viewportMode = '2d',
    pcb3dToolMode = 'select-move',
    setPcb3dToolMode,
    snapToGrid = true,
    setSnapToGrid,
    snapToPads = true,
    setSnapToPads,
  } = useWorkbench();

  const [alignMenuOpen, setAlignMenuOpen] = useState(false);
  const alignWrapRef = useRef<HTMLDivElement | null>(null);

  const isPcb3d = Boolean(activeTab?.kind === 'pcb' && viewportMode === '3d');

  useEffect(() => {
    if (!isPcb3d) {
      setAlignMenuOpen(false);
    }
  }, [isPcb3d, activeTab?.id]);

  useEffect(() => {
    if (!alignMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (alignWrapRef.current && target && alignWrapRef.current.contains(target)) {
        return;
      }
      setAlignMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAlignMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [alignMenuOpen]);

  if (!activeTab || !activeEngine) {
    return null;
  }

  if (isPcb3d) {
    const selectedIds = engineState.pcb3dScene?.selectedIds ?? engineState.selectedIds;
    const hasSelection = selectedIds.length > 0;
    const alignOptions: Array<{ mode: PcbAlignMode; label: string; minCount: number }> = [
      { mode: 'left', label: t('commands.alignLeft'), minCount: 2 },
      { mode: 'right', label: t('commands.alignRight'), minCount: 2 },
      { mode: 'top', label: t('commands.alignTop'), minCount: 2 },
      { mode: 'bottom', label: t('commands.alignBottom'), minCount: 2 },
      { mode: 'center-x', label: t('commands.alignCenterX'), minCount: 2 },
      { mode: 'center-y', label: t('commands.alignCenterY'), minCount: 2 },
      { mode: 'distribute-x', label: t('commands.distributeX'), minCount: 3 },
      { mode: 'distribute-y', label: t('commands.distributeY'), minCount: 3 },
    ];

    return (
      <div
        id="canvas-tools"
        className="tool-dock tool-dock-3d"
        role="toolbar"
        aria-label={t('stage.pcb3dToolsAriaLabel')}
      >
        <button
          type="button"
          data-testid="pcb3d-tool-select-move"
          className={pcb3dToolMode === 'select-move' ? 'selected' : undefined}
          aria-pressed={pcb3dToolMode === 'select-move'}
          title={`${t('commands.pcb3dSelectMove')} (Esc)`}
          aria-label={t('commands.pcb3dSelectMove')}
          onClick={() => setPcb3dToolMode?.('select-move')}
        >
          <Icon name="cursor" />
        </button>
        <button
          type="button"
          data-testid="pcb3d-tool-rotate"
          className={pcb3dToolMode === 'rotate' ? 'selected' : undefined}
          aria-pressed={pcb3dToolMode === 'rotate'}
          title={`${t('commands.pcb3dRotate')} (R)`}
          aria-label={t('commands.pcb3dRotate')}
          onClick={() => setPcb3dToolMode?.('rotate')}
        >
          <Icon name="rotate" />
        </button>
        <button
          type="button"
          data-testid="pcb3d-action-flip"
          disabled={!hasSelection}
          title={`${t('commands.flip')} (F)`}
          aria-label={t('commands.flip')}
          onClick={() => void activeEngine.runAction('flip')}
        >
          <Icon name="flip" />
        </button>

        <i className="divider" />

        <div ref={alignWrapRef} className="pcb3d-align-wrap">
          <button
            type="button"
            data-testid="pcb3d-align-menu"
            className={alignMenuOpen ? 'selected' : undefined}
            aria-haspopup="menu"
            aria-expanded={alignMenuOpen}
            title={t('pcb3d.alignDistribute')}
            aria-label={t('pcb3d.alignDistribute')}
            onClick={() => setAlignMenuOpen((v) => !v)}
          >
            <Icon name="align" />
          </button>
          {alignMenuOpen && (
            <div className="popup pcb3d-align-menu" role="menu" aria-label={t('pcb3d.alignDistribute')}>
              {alignOptions.map((opt) => (
                <button
                  key={opt.mode}
                  type="button"
                  role="menuitem"
                  className="pop-entry"
                  data-testid={`pcb3d-align-${opt.mode}`}
                  disabled={selectedIds.length < opt.minCount}
                  onClick={() => {
                    setAlignMenuOpen(false);
                    void activeEngine.alignFootprints?.({ ids: selectedIds, mode: opt.mode });
                  }}
                >
                  <span>{opt.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <i className="divider" />

        <button
          type="button"
          data-testid="pcb3d-tool-model-offset"
          className={pcb3dToolMode === 'model-offset' ? 'selected' : undefined}
          aria-pressed={pcb3dToolMode === 'model-offset'}
          title={t('commands.pcb3dModelOffset')}
          aria-label={t('commands.pcb3dModelOffset')}
          onClick={() => setPcb3dToolMode?.('model-offset')}
        >
          <Icon name="move3d" />
        </button>
        <button
          type="button"
          data-testid="pcb3d-tool-model-rotate"
          className={pcb3dToolMode === 'model-rotate' ? 'selected' : undefined}
          aria-pressed={pcb3dToolMode === 'model-rotate'}
          title={t('commands.pcb3dModelRotate')}
          aria-label={t('commands.pcb3dModelRotate')}
          onClick={() => setPcb3dToolMode?.('model-rotate')}
        >
          <Icon name="angle" />
        </button>
        <button
          type="button"
          data-testid="pcb3d-tool-model-scale"
          className={pcb3dToolMode === 'model-scale' ? 'selected' : undefined}
          aria-pressed={pcb3dToolMode === 'model-scale'}
          title={t('commands.pcb3dModelScale')}
          aria-label={t('commands.pcb3dModelScale')}
          onClick={() => setPcb3dToolMode?.('model-scale')}
        >
          <Icon name="scale3d" />
        </button>

        <i className="divider" />

        <button
          type="button"
          data-testid="pcb3d-toggle-grid-snap"
          className={snapToGrid ? 'selected' : undefined}
          aria-pressed={snapToGrid}
          title={t('commands.pcb3dGridSnap')}
          aria-label={t('commands.pcb3dGridSnap')}
          onClick={() => setSnapToGrid?.((v) => !v)}
        >
          <Icon name="grid" />
        </button>
        <button
          type="button"
          data-testid="pcb3d-toggle-pad-snap"
          className={snapToPads ? 'selected' : undefined}
          aria-pressed={snapToPads}
          title={t('commands.pcb3dPadSnap')}
          aria-label={t('commands.pcb3dPadSnap')}
          onClick={() => setSnapToPads?.((v) => !v)}
        >
          <Icon name="magnet" />
        </button>

        <i className="divider" />

        <button
          type="button"
          data-testid="pcb3d-action-cross-probe"
          disabled={!hasSelection && !engineState.pcb3dScene?.highlightedNetName}
          title={t('pcb3d.crossProbeToSch')}
          aria-label={t('pcb3d.crossProbeToSch')}
          onClick={() => {
            void activeEngine.crossProbeToCounterpart(
              selectedIds,
              engineState.pcb3dScene?.highlightedNetName ?? undefined,
            );
          }}
        >
          <Icon name="crossProbe" />
        </button>
      </div>
    );
  }

  const tools = activeEngine.getAvailableTools();
  const activeTool: ToolId = engineState.status?.activeTool ?? 'select';

  const toolLabel = (tool: ToolDef): string => {
    if (tool.id === 'select') return t('commands.toolSelect');
    if (tool.id === 'pan') return t('commands.toolPan');
    if (tool.id === 'line') {
      return activeTab.kind === 'pcb' ? t('commands.routeTrack') : t('commands.drawWire');
    }
    if (tool.id === 'via') return t('commands.placeVia');
    if (tool.id === 'measure') return t('commands.measureDistance');
    if (tool.id === 'place') {
      if (activeTab.kind === 'sym') return t('commands.placePin');
      if (activeTab.kind === 'fp') return t('commands.placePad');
      if (activeTab.kind === 'pcb') return t('commands.placeFootprint');
      return t('commands.placeSymbol');
    }
    return tool.label;
  };

  return (
    <div id="canvas-tools" className="tool-dock" role="toolbar" aria-label={t('stage.toolsAriaLabel')}>
      {tools.map((tool, idx) => {
        const prevGroup = idx > 0 ? tools[idx - 1].group : tool.group;
        const showDivider = idx > 0 && prevGroup !== tool.group;
        const selected = activeTool === tool.id;
        const label = toolLabel(tool);
        const fullTitle = tool.shortcut ? `${label} (${tool.shortcut})` : label;

        return (
          <React.Fragment key={tool.id}>
            {showDivider && <i className="divider" />}
            <button
              type="button"
              data-tool={tool.id}
              className={selected ? 'selected' : undefined}
              aria-pressed={selected}
              title={fullTitle}
              aria-label={fullTitle}
              onClick={() => {
                if (tool.id !== 'place') {
                  setPendingPlacePart(null);
                }
                void activeEngine.setTool(tool.id);
              }}
            >
              <Icon name={toolIcon(tool)} />
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
};
