import React, { useEffect, useMemo, useState } from 'react';
import type { ErcDrcMarker, NetItem, NetPinRef } from '@kicad-web-gui/protocol';
import { useLayoutStore, useWorkspaceStore } from '@kicad-web-gui/core';
import { Icon } from './Icons';
import { PanelHeader, useI18n, useWorkbench } from '../workbench-context';

type NetsSubTab = 'nets' | 'ercdrc';
type SeverityFilter = 'all' | ErcDrcMarker['severity'];

export const NetsPanel: React.FC = () => {
  const { t, fmtNum } = useI18n();
  const { activeTab, activeEngine, engineState } = useWorkbench();

  const sideOf = useLayoutStore((s) => s.sideOf);
  const projects = useWorkspaceStore((s) => s.projects);
  const openDocument = useWorkspaceStore((s) => s.openDocument);

  const [subTab, setSubTab] = useState<NetsSubTab>('nets');
  const [nets, setNets] = useState<NetItem[]>([]);
  const [selectedNetName, setSelectedNetName] = useState<string>('');
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>('all');
  const [runningCheck, setRunningCheck] = useState(false);

  const activeProject = activeTab ? projects.get(activeTab.projectId) : null;
  const isNetSupported = activeTab?.kind === 'sch' || activeTab?.kind === 'pcb';

  useEffect(() => {
    if (!activeEngine || !engineState.ready || !isNetSupported) {
      setNets([]);
      return;
    }
    let cancelled = false;
    void activeEngine.getNets().then((items) => {
      if (cancelled) return;
      setNets(items);
      setSelectedNetName((prev) =>
        prev && items.some((n) => n.name === prev) ? prev : items[0]?.name ?? '',
      );
    });
    return () => {
      cancelled = true;
    };
  }, [activeEngine, engineState.ready, isNetSupported, activeTab?.id, engineState.activeInstancePath]);

  const currentNet = useMemo(
    () => nets.find((n) => n.name === selectedNetName) ?? nets[0] ?? null,
    [nets, selectedNetName],
  );

  const groupedPins = useMemo(() => {
    const groups = new Map<string, { label: string; path: string; pins: NetPinRef[] }>();
    if (!currentNet) return groups;
    for (const pin of currentNet.pins) {
      const key = pin.sheetPath || pin.sheetName || 'root';
      let entry = groups.get(key);
      if (!entry) {
        entry = {
          label: pin.sheetName || pin.sheetPath,
          path: pin.sheetPath,
          pins: [],
        };
        groups.set(key, entry);
      }
      entry.pins.push(pin);
    }
    return groups;
  }, [currentNet]);

  const markers = engineState.markers;
  const filteredMarkers = useMemo(() => {
    if (severityFilter === 'all') return markers;
    return markers.filter((m) => m.severity === severityFilter);
  }, [markers, severityFilter]);

  const counts = useMemo(() => {
    let error = 0;
    let warning = 0;
    let exclusion = 0;
    for (const m of markers) {
      if (m.severity === 'error') error += 1;
      else if (m.severity === 'warning') warning += 1;
      else if (m.severity === 'exclusion') exclusion += 1;
    }
    return { error, warning, exclusion };
  }, [markers]);

  const handlePinClick = async (pin: NetPinRef) => {
    if (!activeEngine || !activeProject) return;
    const currentPath = engineState.activeFile || activeTab?.path;
    if (pin.sheetPath && pin.sheetPath !== currentPath) {
      const targetDoc = activeProject.documents.find((d) => d.path === pin.sheetPath);
      if (targetDoc) {
        const eng = await openDocument(targetDoc);
        if (eng) {
          await eng.select([pin.itemId]);
          if (currentNet) await eng.highlightNet(currentNet.name);
        }
        return;
      }
    }
    await activeEngine.select([pin.itemId]);
    if (currentNet) {
      await activeEngine.highlightNet(currentNet.name);
    }
  };

  const handleRunCheck = async () => {
    if (!activeEngine || !activeTab) return;
    setRunningCheck(true);
    try {
      if (activeTab.kind === 'pcb') {
        await activeEngine.runDRC();
      } else {
        await activeEngine.runERC();
      }
    } finally {
      setRunningCheck(false);
    }
  };

  return (
    <aside
      data-panel="nets"
      data-side={sideOf.nets}
      aria-label={t('nets.title')}
    >
      <PanelHeader panelId="nets" title={t('nets.title')} icon="route" />

      <div id="nets-body" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
        {!activeTab || !isNetSupported ? (
          <p className="helper">{t('nets.unavailableForKind')}</p>
        ) : (
          <React.Fragment>
            <div className="appearance-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'nets'}
                className={`appearance-tab${subTab === 'nets' ? ' active' : ''}`}
                onClick={() => setSubTab('nets')}
              >
                {t('nets.netsSubTab')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'ercdrc'}
                className={`appearance-tab${subTab === 'ercdrc' ? ' active' : ''}`}
                onClick={() => setSubTab('ercdrc')}
              >
                {t('nets.ercDrcSubTab')}
                {markers.length > 0 ? ` (${markers.length})` : ''}
              </button>
            </div>

            {subTab === 'nets' && (
              <div style={{ flex: 1, overflow: 'auto' }}>
                {nets.length === 0 ? (
                  <p className="helper">{t('nets.noNets')}</p>
                ) : (
                  <React.Fragment>
                    {activeProject && (
                      <div className="sample-caption">{activeProject.descriptor.name}</div>
                    )}

                    <label className="sample-label">
                      <span>{t('nets.netLabel')}</span>
                      <select
                        id="sample-net"
                        value={currentNet?.name ?? ''}
                        onChange={(e) => {
                          const next = e.target.value;
                          setSelectedNetName(next);
                          if (activeEngine) {
                            void activeEngine.highlightNet(next || null);
                          }
                        }}
                      >
                        {nets.map((net) => (
                          <option key={net.name} value={net.name}>
                            {net.name}
                          </option>
                        ))}
                      </select>
                    </label>

                    {currentNet && activeTab.kind === 'pcb' && (
                      <React.Fragment>
                        <h3 className="sample-heading">{t('nets.routing')}</h3>
                        <dl className="net-metrics">
                          <dt>{t('nets.netClass')}</dt>
                          <dd>{currentNet.netClass}</dd>
                          <dt>{t('nets.trackLength')}</dt>
                          <dd>{fmtNum(currentNet.trackLengthMm, 2)} mm</dd>
                          <dt>{t('nets.vias')}</dt>
                          <dd>{currentNet.viaCount}</dd>
                          <dt>{t('nets.pads')}</dt>
                          <dd>{currentNet.padCount}</dd>
                        </dl>
                        <button
                          type="button"
                          className="sample-link"
                          onClick={() => {
                            if (activeEngine) {
                              void activeEngine.crossProbeToCounterpart(
                                currentNet.pins.map((p) => p.itemId),
                                currentNet.name,
                              );
                            }
                          }}
                        >
                          {t('nets.showOnSch')}
                        </button>
                      </React.Fragment>
                    )}

                    {currentNet && activeTab.kind === 'sch' && (
                      <React.Fragment>
                        <h3 className="sample-heading">{t('nets.connections')}</h3>
                        {Array.from(groupedPins.entries()).map(([key, group]) => (
                          <React.Fragment key={key}>
                            <div className="net-sheet">
                              <Icon name="sch" />
                              <span>{group.label}</span>
                            </div>
                            {group.pins.map((pin, idx) => (
                              <button
                                key={`${pin.itemId}-${pin.pinNumber}-${idx}`}
                                type="button"
                                className="net-pin"
                                onClick={() => void handlePinClick(pin)}
                              >
                                <Icon name="pin" />
                                <span>
                                  {pin.ref}.{pin.pinNumber}
                                </span>
                                {pin.signal && <small>{pin.signal}</small>}
                              </button>
                            ))}
                          </React.Fragment>
                        ))}

                        <button
                          type="button"
                          className="sample-link"
                          onClick={() => {
                            if (activeEngine) {
                              void activeEngine.crossProbeToCounterpart(
                                currentNet.pins.map((p) => p.itemId),
                                currentNet.name,
                              );
                            }
                          }}
                        >
                          {t('nets.showOnPcb')}
                        </button>
                      </React.Fragment>
                    )}
                  </React.Fragment>
                )}
              </div>
            )}

            {subTab === 'ercdrc' && (
              <div style={{ flex: 1, overflow: 'auto' }}>
                <div className="erc-toolbar">
                  <button
                    type="button"
                    className="primary"
                    disabled={runningCheck || !activeEngine}
                    onClick={() => void handleRunCheck()}
                  >
                    {activeTab.kind === 'pcb' ? t('nets.runDrc') : t('nets.runErc')}
                  </button>
                </div>

                <div className="erc-filter-row">
                  <button
                    type="button"
                    className={`erc-filter-chip${severityFilter === 'all' ? ' active' : ''}`}
                    onClick={() => setSeverityFilter('all')}
                  >
                    {t('nets.filterAll')} ({markers.length})
                  </button>
                  <button
                    type="button"
                    className={`erc-filter-chip${severityFilter === 'error' ? ' active' : ''}`}
                    onClick={() => setSeverityFilter('error')}
                  >
                    {t('nets.severityError')} ({counts.error})
                  </button>
                  <button
                    type="button"
                    className={`erc-filter-chip${severityFilter === 'warning' ? ' active' : ''}`}
                    onClick={() => setSeverityFilter('warning')}
                  >
                    {t('nets.severityWarning')} ({counts.warning})
                  </button>
                  <button
                    type="button"
                    className={`erc-filter-chip${severityFilter === 'exclusion' ? ' active' : ''}`}
                    onClick={() => setSeverityFilter('exclusion')}
                  >
                    {t('nets.severityExclusion')} ({counts.exclusion})
                  </button>
                </div>

                {filteredMarkers.length === 0 ? (
                  <p className="helper">{t('nets.noMarkers')}</p>
                ) : (
                  filteredMarkers.map((marker) => (
                    <button
                      key={marker.id}
                      type="button"
                      className="erc-marker-item"
                      onClick={() => activeEngine && void activeEngine.focusMarker(marker.id)}
                    >
                      <div className="erc-marker-head">
                        <span className={`erc-severity ${marker.severity}`}>
                          {marker.severity === 'error'
                            ? t('nets.severityError')
                            : marker.severity === 'warning'
                              ? t('nets.severityWarning')
                              : t('nets.severityExclusion')}
                        </span>
                        <code>{marker.code}</code>
                      </div>
                      <span>{marker.message}</span>
                      <span className="erc-marker-coords">
                        {t('nets.coordinates', {
                          x: fmtNum(marker.xMm, 2),
                          y: fmtNum(marker.yMm, 2),
                        })}
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}
          </React.Fragment>
        )}
      </div>
    </aside>
  );
};
