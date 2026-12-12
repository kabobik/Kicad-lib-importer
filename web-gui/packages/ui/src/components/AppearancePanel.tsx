import React, { useEffect, useState } from 'react';
import type { InactiveLayerMode, ObjectAppearance } from '@kicad-web-gui/protocol';
import { useLayoutStore } from '@kicad-web-gui/core';
import { Icon } from './Icons';
import { PanelHeader, useI18n, useWorkbench } from '../workbench-context';

type AppearanceSubTab = 'layers' | 'objects' | 'nets';

const OBJECT_LABEL_KEY: Record<string, string> = {
  grid: 'appearance.grid',
  hiddenPins: 'appearance.hiddenPins',
  hiddenFields: 'appearance.hiddenFields',
  directives: 'appearance.directives',
  pinTypes: 'appearance.pinTypes',
  ercErrors: 'appearance.ercErrors',
  ercWarnings: 'appearance.ercWarnings',
  ercExclusions: 'appearance.ercExclusions',
  tracks: 'appearance.tracks',
  pads: 'appearance.pads',
  vias: 'appearance.vias',
  zones: 'appearance.zones',
  silkscreen: 'appearance.silkscreen',
  references: 'appearance.references',
  values: 'appearance.values',
  footprintText: 'appearance.footprintText',
};

export const AppearancePanel: React.FC = () => {
  const { t } = useI18n();
  const { activeTab, activeEngine, engineState } = useWorkbench();
  const sideOf = useLayoutStore((s) => s.sideOf);

  const appearance = engineState.appearance;
  const [subTab, setSubTab] = useState<AppearanceSubTab>('layers');
  const [ercOpen, setErcOpen] = useState(true);

  useEffect(() => {
    if (!appearance) return;
    if (appearance.editorKind === 'fp') {
      setSubTab((prev) => (prev === 'nets' ? 'objects' : prev));
    } else if (!appearance.supportsLayers) {
      setSubTab('objects');
    } else if (subTab === 'nets' && !appearance.supportsNetsTab) {
      setSubTab('layers');
    }
  }, [appearance?.editorKind, appearance?.supportsLayers, appearance?.supportsNetsTab]);

  const objectLabel = (obj: ObjectAppearance): string => {
    const key = OBJECT_LABEL_KEY[obj.id];
    if (key) {
      const translated = t(key);
      if (translated !== key) return translated;
    }
    return obj.label;
  };

  const renderObjectRow = (obj: ObjectAppearance, isChild = false) => {
    const hasOpacity = Boolean(appearance?.supportsOpacity && typeof obj.opacity === 'number');
    return (
      <div
        key={obj.id}
        className={`layer-row${isChild ? ' erc-child-row' : ''}${!obj.visible ? ' hidden-row' : ''}`}
      >
        <button
          type="button"
          className="layer-row-name"
          aria-pressed={obj.visible}
          onClick={() => activeEngine && void activeEngine.setObjectVisible(obj.id, !obj.visible)}
        >
          <span>{objectLabel(obj)}</span>
        </button>

        {hasOpacity && (
          <span className="appearance-opacity-wrap">
            <input
              type="range"
              min={0}
              max={100}
              value={obj.opacity ?? 100}
              aria-label={`${objectLabel(obj)} ${t('appearance.opacity')}`}
              onChange={(e) =>
                activeEngine &&
                void activeEngine.setObjectOpacity(obj.id, Number(e.currentTarget.value))
              }
            />
            <span className="appearance-opacity-val">{obj.opacity ?? 100} %</span>
          </span>
        )}

        <button
          type="button"
          className="layer-eye-btn"
          aria-label={objectLabel(obj)}
          aria-pressed={obj.visible}
          onClick={() => activeEngine && void activeEngine.setObjectVisible(obj.id, !obj.visible)}
        >
          <Icon name={obj.visible ? 'eye' : 'eyeOff'} />
        </button>
      </div>
    );
  };

  const renderBody = () => {
    if (!activeTab) {
      return <p className="helper">{t('appearance.noDocument')}</p>;
    }
    if (!activeEngine || !appearance) {
      return <p className="helper">{t('appearance.noEngine')}</p>;
    }

    const showTabs = appearance.supportsLayers;
    const activeLayerId = appearance.activeLayerId;
    const generalObjects = appearance.objects.filter((o) => o.group !== 'ercMarkers');
    const ercObjects = appearance.objects.filter((o) => o.group === 'ercMarkers');

    return (
      <React.Fragment>
        {showTabs && (
          <div className="appearance-tabs" role="tablist" aria-label={t('appearance.title')}>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'layers'}
              className={`appearance-tab${subTab === 'layers' ? ' active' : ''}`}
              onClick={() => setSubTab('layers')}
            >
              {t('appearance.layersTab')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'objects'}
              className={`appearance-tab${subTab === 'objects' ? ' active' : ''}`}
              onClick={() => setSubTab('objects')}
            >
              {t('appearance.objectsTab')}
            </button>
            {appearance.supportsNetsTab && (
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'nets'}
                className={`appearance-tab${subTab === 'nets' ? ' active' : ''}`}
                onClick={() => setSubTab('nets')}
              >
                {t('appearance.netsTab')}
              </button>
            )}
          </div>
        )}

        <div className="appearance-list">
          {showTabs && subTab === 'layers' && (
            <React.Fragment>
              {appearance.layers.map((layer) => {
                const isActive = Boolean(layer.active || layer.id === activeLayerId);
                return (
                  <div
                    key={layer.id}
                    className={`layer-row${isActive ? ' active-layer' : ''}${!layer.visible ? ' hidden-row' : ''}`}
                  >
                    <button
                      type="button"
                      className="layer-row-name"
                      aria-label={`${layer.id} · ${layer.name}`}
                      onClick={() => void activeEngine.setActiveLayer(layer.id)}
                    >
                      <span className="active-marker" aria-hidden="true">
                        {isActive ? '▸' : ''}
                      </span>
                      <i className="swatch" style={{ background: layer.color }} />
                      <code>{layer.id}</code>
                      <span className="layer-desc">{layer.name}</span>
                    </button>
                    <button
                      type="button"
                      className="layer-eye-btn"
                      aria-label={`${layer.id} ${layer.visible ? 'visible' : 'hidden'}`}
                      aria-pressed={layer.visible}
                      onClick={() => void activeEngine.setLayerVisible(layer.id, !layer.visible)}
                    >
                      <Icon name={layer.visible ? 'eye' : 'eyeOff'} />
                    </button>
                  </div>
                );
              })}

              {appearance.editorKind === 'pcb' && (
                <div className="appearance-footer">
                  <span>{t('appearance.inactiveLayers')}</span>
                  <select
                    aria-label={t('appearance.inactiveLayers')}
                    value={appearance.inactiveLayerMode ?? 'normal'}
                    onChange={(e) =>
                      void activeEngine.setInactiveLayerMode(e.target.value as InactiveLayerMode)
                    }
                  >
                    <option value="normal">{t('appearance.inactiveNormal')}</option>
                    <option value="dim">{t('appearance.inactiveDim')}</option>
                    <option value="hide">{t('appearance.inactiveHide')}</option>
                  </select>
                </div>
              )}
            </React.Fragment>
          )}

          {(!showTabs || subTab === 'objects') && (
            <React.Fragment>
              {generalObjects.map((obj) => renderObjectRow(obj))}

              {ercObjects.length > 0 && (
                <React.Fragment>
                  <button
                    type="button"
                    className="erc-group-header"
                    aria-expanded={ercOpen}
                    onClick={() => setErcOpen((v) => !v)}
                  >
                    <Icon name={ercOpen ? 'chevronDown' : 'chevronRight'} />
                    <span>{t('appearance.ercMarkers')}</span>
                  </button>
                  {ercOpen && ercObjects.map((obj) => renderObjectRow(obj, true))}
                </React.Fragment>
              )}
            </React.Fragment>
          )}

          {showTabs && subTab === 'nets' && (
            <React.Fragment>
              {appearance.nets.map((net) => (
                <div
                  key={net.name}
                  className={`layer-row${!net.ratsnestVisible ? ' hidden-row' : ''}`}
                >
                  <input
                    type="color"
                    className="net-color-input"
                    value={net.color}
                    aria-label={`${net.name} color`}
                    onChange={(e) =>
                      void activeEngine.setNetAppearance(net.name, { color: e.target.value })
                    }
                  />
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {net.name}
                  </span>
                  <button
                    type="button"
                    className="layer-eye-btn"
                    aria-label={net.name}
                    aria-pressed={net.ratsnestVisible}
                    onClick={() =>
                      void activeEngine.setNetAppearance(net.name, {
                        ratsnestVisible: !net.ratsnestVisible,
                      })
                    }
                  >
                    <Icon name={net.ratsnestVisible ? 'eye' : 'eyeOff'} />
                  </button>
                </div>
              ))}
            </React.Fragment>
          )}
        </div>
      </React.Fragment>
    );
  };

  return (
    <aside
      data-panel="appearance"
      data-side={sideOf.appearance}
      aria-label={t('appearance.title')}
    >
      <PanelHeader panelId="appearance" title={t('appearance.title')} icon="layers" />
      <div id="appearance-body" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
        {renderBody()}
      </div>
    </aside>
  );
};
