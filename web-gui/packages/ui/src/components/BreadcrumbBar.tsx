import React, { useEffect, useRef, useState } from 'react';
import type { EditorKind } from '@kicad-web-gui/protocol';
import { useWorkspaceStore } from '@kicad-web-gui/core';
import { Icon } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

const EDITOR_BADGE_META: Record<
  EditorKind,
  { badge: string; titleKey: string; color: string }
> = {
  sch: { badge: 'SCH', titleKey: 'editors.sch', color: 'var(--type-sch)' },
  pcb: { badge: 'PCB', titleKey: 'editors.pcb', color: 'var(--type-board)' },
  sym: { badge: 'SYM', titleKey: 'editors.sym', color: 'var(--type-sym)' },
  fp: { badge: 'FP', titleKey: 'editors.fp', color: 'var(--type-fp)' },
};

export const BreadcrumbBar: React.FC = () => {
  const { t } = useI18n();
  const { activeTab, activeEngine, engineState } = useWorkbench();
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
  const appearance = engineState.appearance;
  const activeLayerId =
    engineState.status?.activeLayerId || appearance?.activeLayerId || 'F.Cu';
  const layers = appearance?.layers ?? [];
  const activeLayer = layers.find((l) => l.id === activeLayerId) ?? layers[0];

  const zoomPct = Math.round((engineState.status?.zoom ?? 1) * 100);
  const badgeMeta = EDITOR_BADGE_META[activeTab.kind];

  return (
    <div className="crumb-row">
      <div id="breadcrumb" aria-label={activeTab.path}>
        <span
          className="editor-kind-badge"
          data-editor-kind={activeTab.kind}
          title={t(badgeMeta.titleKey)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            padding: '1px 6px',
            borderRadius: 4,
            border: '1px solid var(--line)',
            background: 'var(--bar)',
            color: badgeMeta.color,
            fontFamily: 'var(--mono)',
            fontSize: 10,
            fontWeight: 600,
            letterSpacing: '0.04em',
            lineHeight: 1.4,
            flexShrink: 0,
          }}
        >
          {badgeMeta.badge}
        </span>
        {crumbs.map((part, idx) => (
          <React.Fragment key={`${part}-${idx}`}>
            {idx > 0 && <Icon name="chevronRight" />}
            <span>{part}</span>
          </React.Fragment>
        ))}
      </div>

      <div className="crumb-actions">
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
              onClick={() => activeEngine.zoomBy(0.8)}
            >
              <Icon name="minus" />
            </button>
            <output id="zoom-text">{zoomPct}%</output>
            <button
              type="button"
              className="icon-button"
              title={t('stage.zoomIn')}
              aria-label={t('commands.zoomIn')}
              onClick={() => activeEngine.zoomBy(1.25)}
            >
              <Icon name="plus" />
            </button>
            <i />
            <button
              type="button"
              className="icon-button"
              title={t('stage.zoomFit')}
              aria-label={t('commands.zoomFit')}
              onClick={() => activeEngine.zoomFit()}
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
          {layers.map((layer) => (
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
