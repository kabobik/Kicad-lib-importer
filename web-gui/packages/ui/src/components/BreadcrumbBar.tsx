import React, { useEffect, useRef, useState } from 'react';
import { useWorkspaceStore } from '@kicad-web-gui/core';
import { Icon } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

export const BreadcrumbBar: React.FC = () => {
  const { t } = useI18n();
  const {
    activeTab,
    activeEngine,
    engineState,
    viewportMode = '2d',
    setViewportMode,
    pcb3dCameraPreset = 'iso',
    setPcb3dCameraPreset,
    pcb3dZoom = 1,
    pcb3dViewportRef,
  } = useWorkbench();
  const projects = useWorkspaceStore((s) => s.projects);

  const [layerMenuOpen, setLayerMenuOpen] = useState(false);
  const [layerMenuPos, setLayerMenuPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const layerBtnRef = useRef<HTMLButtonElement | null>(null);
  const layerPopRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!layerMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (layerPopRef.current?.contains(target) || layerBtnRef.current?.contains(target)) return;
      setLayerMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLayerMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [layerMenuOpen]);

  if (!activeTab) return null;

  const project = projects.get(activeTab.projectId);
  const groupLabel =
    activeTab.kind === 'pcb'
      ? t('explorer.boards')
      : activeTab.kind === 'sch'
        ? t('explorer.schematics')
        : t('explorer.libraries');

  const displayPath =
    activeTab.kind === 'sch' && engineState.activeFile && /\.kicad_sch$/i.test(engineState.activeFile)
      ? engineState.activeFile
      : activeTab.path;
  const pathSegments = displayPath.split('/').filter(Boolean);
  const crumbs = [
    project?.descriptor.name ?? activeTab.projectId,
    groupLabel,
    ...pathSegments,
  ];
  if (activeTab.sheetName && activeTab.sheetName !== pathSegments[pathSegments.length - 1]) {
    crumbs.push(activeTab.sheetName);
  }

  const isMetal = activeTab.kind === 'pcb' || activeTab.kind === 'fp';
  const isPcb = activeTab.kind === 'pcb';
  const isPcb3d = isPcb && viewportMode === '3d';
  const appearance = engineState.appearance;
  const activeLayerId =
    engineState.status?.activeLayerId || appearance?.activeLayerId || 'F.Cu';
  const layers = appearance?.layers ?? [];
  const activeLayer = layers.find((l) => l.id === activeLayerId) ?? layers[0];

  const zoomPct = Math.round((isPcb3d ? pcb3dZoom : (engineState.status?.zoom ?? 1)) * 100);

  return (
    <div className="crumb-row">
      <div id="breadcrumb" aria-label={activeTab.path}>
        {crumbs.map((part, idx) => (
          <React.Fragment key={`${part}-${idx}`}>
            {idx > 0 && <Icon name="chevronRight" />}
            <span>{part}</span>
          </React.Fragment>
        ))}
      </div>

      <div className="crumb-actions">
        {isPcb && activeEngine && (
          <div className="viewport-mode-switch" role="group" aria-label={t('stage.viewportMode')}>
            <button
              type="button"
              data-testid="viewport-mode-2d"
              className={`viewport-mode-btn${!isPcb3d ? ' active' : ''}`}
              aria-pressed={!isPcb3d}
              title={t('stage.mode2dTitle')}
              onClick={() => setViewportMode?.('2d')}
            >
              {t('stage.mode2d')}
            </button>
            <button
              type="button"
              data-testid="viewport-mode-3d"
              className={`viewport-mode-btn${isPcb3d ? ' active' : ''}`}
              aria-pressed={isPcb3d}
              title={t('stage.mode3dTitle')}
              onClick={() => setViewportMode?.('3d')}
            >
              <Icon name="cube" />
              <span>{t('stage.mode3d')}</span>
            </button>
          </div>
        )}

        {isPcb3d && activeEngine && (
          <div className="pcb3d-camera-presets" role="group" aria-label={t('pcb3d.cameraPresets')}>
            <button
              type="button"
              data-testid="pcb3d-preset-top"
              className={`preset-btn${pcb3dCameraPreset === 'top' ? ' active' : ''}`}
              title={t('pcb3d.presetTop')}
              onClick={() => {
                setPcb3dCameraPreset?.('top');
                pcb3dViewportRef?.current?.setCameraPreset('top');
              }}
            >
              {t('pcb3d.presetTop')}
            </button>
            <button
              type="button"
              data-testid="pcb3d-preset-bottom"
              className={`preset-btn${pcb3dCameraPreset === 'bottom' ? ' active' : ''}`}
              title={t('pcb3d.presetBottom')}
              onClick={() => {
                setPcb3dCameraPreset?.('bottom');
                pcb3dViewportRef?.current?.setCameraPreset('bottom');
              }}
            >
              {t('pcb3d.presetBottom')}
            </button>
            <button
              type="button"
              data-testid="pcb3d-preset-iso"
              className={`preset-btn${pcb3dCameraPreset === 'iso' ? ' active' : ''}`}
              title={t('pcb3d.presetIso')}
              onClick={() => {
                setPcb3dCameraPreset?.('iso');
                pcb3dViewportRef?.current?.setCameraPreset('iso');
              }}
            >
              {t('pcb3d.presetIso')}
            </button>
            <button
              type="button"
              data-testid="pcb3d-preset-fit"
              className={`preset-btn${pcb3dCameraPreset === 'fit' ? ' active' : ''}`}
              title={t('pcb3d.presetFit')}
              onClick={() => {
                setPcb3dCameraPreset?.('fit');
                pcb3dViewportRef?.current?.zoomFit();
              }}
            >
              {t('pcb3d.presetFit')}
            </button>
          </div>
        )}

        {isMetal && activeEngine && layers.length > 0 && (
          <button
            ref={layerBtnRef}
            id="layer-pick"
            type="button"
            className="layer-pick"
            title={t('stage.workingLayerTooltip')}
            aria-expanded={layerMenuOpen}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setLayerMenuPos({
                left: Math.max(4, Math.min(rect.left, (typeof window !== 'undefined' ? window.innerWidth : 1024) - 215)),
                top: rect.bottom + 3,
              });
              setLayerMenuOpen((v) => !v);
            }}
          >
            <i className="swatch" style={{ background: activeLayer?.color ?? '#e17e73' }} />
            <span>{activeLayerId}</span>
            <Icon name="chevronDown" />
          </button>
        )}

        {activeEngine && (
          <div className="zoom-bar">
            <button
              type="button"
              className="icon-button"
              title={t('stage.zoomOut')}
              aria-label={t('commands.zoomOut')}
              onClick={() => {
                if (isPcb3d) {
                  pcb3dViewportRef?.current?.zoomBy(0.8);
                } else {
                  activeEngine.zoomBy(0.8);
                }
              }}
            >
              <Icon name="minus" />
            </button>
            <output id="zoom-text">{zoomPct}%</output>
            <button
              type="button"
              className="icon-button"
              title={t('stage.zoomIn')}
              aria-label={t('commands.zoomIn')}
              onClick={() => {
                if (isPcb3d) {
                  pcb3dViewportRef?.current?.zoomBy(1.25);
                } else {
                  activeEngine.zoomBy(1.25);
                }
              }}
            >
              <Icon name="plus" />
            </button>
            <i />
            <button
              type="button"
              className="icon-button"
              title={t('stage.zoomFit')}
              aria-label={t('commands.zoomFit')}
              onClick={() => {
                if (isPcb3d) {
                  setPcb3dCameraPreset?.('fit');
                  pcb3dViewportRef?.current?.zoomFit();
                } else {
                  activeEngine.zoomFit();
                }
              }}
            >
              <Icon name="fit" />
            </button>
          </div>
        )}
      </div>

      {layerMenuOpen && activeEngine && (
        <div
          ref={layerPopRef}
          className="popup"
          role="menu"
          style={{ left: layerMenuPos.left, top: layerMenuPos.top }}
        >
          {layers
            .filter((l) => activeTab.kind !== 'fp' || l.id === 'F.Cu' || l.id === 'F.SilkS' || l.id === 'F.CrtYd')
            .map((layer) => (
              <button
                key={layer.id}
                type="button"
                className="pop-entry"
                role="menuitem"
                onClick={() => {
                  setLayerMenuOpen(false);
                  void activeEngine.setActiveLayer(layer.id);
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <i className="swatch" style={{ background: layer.color }} />
                  <span>{layer.id} · {layer.name}</span>
                </span>
                <small>{layer.id === activeLayerId ? '✓' : ''}</small>
              </button>
            ))}
        </div>
      )}
    </div>
  );
};
