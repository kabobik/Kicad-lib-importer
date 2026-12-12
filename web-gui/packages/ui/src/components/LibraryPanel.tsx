import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { LibraryFieldDef, LibraryProvider, LibraryRecord } from '@kicad-web-gui/protocol';
import { useLayoutStore, useTaskStore, useWorkspaceStore } from '@kicad-web-gui/core';
import { Icon } from './Icons';
import { PanelHeader, useI18n, useWorkbench } from '../workbench-context';

const ROW_HEIGHT = 23;
const OVERSCAN = 6;
const PART_MIME = 'application/x-kicad-workbench-part';
const COL_MIME = 'application/x-kicad-column';

type VirtualRow =
  | {
      kind: 'group';
      pathKey: string;
      label: string;
      count: number;
      depth: number;
      open: boolean;
    }
  | {
      kind: 'record';
      record: LibraryRecord;
    };

function toSvgDataUri(svg: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export const LibraryPanel: React.FC = () => {
  const { t } = useI18n();
  const { activeTab, activeEngine, setPendingPlacePart } = useWorkbench();

  const sideOf = useLayoutStore((s) => s.sideOf);
  const toggleSide = useLayoutStore((s) => s.toggleSide);
  const services = useWorkspaceStore((s) => s.services);
  const projects = useWorkspaceStore((s) => s.projects);

  const providers: LibraryProvider[] = services?.libraryProviders ?? [];
  const [providerId, setProviderId] = useState<string>(() => {
    const dbl = providers.find((p) => p.id === 'sqlite-dbl');
    return dbl?.id ?? providers[0]?.id ?? '';
  });

  useEffect(() => {
    if (!providers.some((p) => p.id === providerId) && providers[0]) {
      const dbl = providers.find((p) => p.id === 'sqlite-dbl');
      setProviderId(dbl?.id ?? providers[0].id);
    }
  }, [providers, providerId]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === providerId) ?? providers[0] ?? null,
    [providers, providerId],
  );

  const [fields, setFields] = useState<LibraryFieldDef[]>([]);
  const [columnOrder, setColumnOrder] = useState<string[]>([]);
  const [visibleFields, setVisibleFields] = useState<Set<string>>(() => new Set());
  const [groupBy, setGroupBy] = useState<string[]>(['ElementType', 'ElementSubType']);
  const [foldedGroups, setFoldedGroups] = useState<Set<string>>(() => new Set());

  const [search, setSearch] = useState('');
  const [records, setRecords] = useState<LibraryRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewSvgs, setPreviewSvgs] = useState<{
    recordId: string;
    symbolSvg?: string;
    footprintSvg?: string;
  } | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const isDraggingPartRef = useRef(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(360);

  // Load field definitions when provider changes
  useEffect(() => {
    if (!activeProvider) {
      setFields([]);
      setColumnOrder([]);
      setVisibleFields(new Set());
      return;
    }
    let cancelled = false;
    void activeProvider.listFields().then((defs) => {
      if (cancelled) return;
      setFields(defs);
      setColumnOrder(defs.map((d) => d.id));
      const defaults = defs.filter((d) => d.defaultVisible !== false).map((d) => d.id);
      setVisibleFields(new Set(defaults.length > 0 ? defaults : defs.slice(0, 2).map((d) => d.id)));
      const availableIds = new Set(defs.map((d) => d.id));
      setGroupBy((prev) => {
        const kept = prev.filter((g) => availableIds.has(g));
        if (kept.length > 0) return kept;
        return defs.filter((d) => d.groupable).slice(0, 2).map((d) => d.id);
      });
    });
    return () => {
      cancelled = true;
    };
  }, [activeProvider]);

  const activeProjectId = activeTab?.projectId ?? null;
  const projectCount = projects.size;

  // Query records non-blockingly with AbortController
  useEffect(() => {
    if (!activeProvider) {
      setRecords([]);
      return;
    }
    const controller = new AbortController();
    void activeProvider
      .query({ search: search.trim() || undefined }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setRecords(res);
        setSelectedId((prev) => (prev && res.some((r) => r.id === prev) ? prev : res[0]?.id ?? null));
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!controller.signal.aborted) {
          useTaskStore
            .getState()
            .pushNotice(err instanceof Error ? err.message : String(err), 'error');
        }
      });
    return () => controller.abort();
  }, [activeProvider, search, activeProjectId, projectCount]);

  const selectedRecord = useMemo(
    () => records.find((r) => r.id === selectedId) ?? records[0] ?? null,
    [records, selectedId],
  );

  // Fetch SVG preview lazily when preview drawer is expanded
  useEffect(() => {
    if (!previewOpen || !activeProvider?.getPreview || !selectedRecord) {
      return;
    }
    const controller = new AbortController();
    void activeProvider
      .getPreview(selectedRecord.id, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setPreviewSvgs({
            recordId: selectedRecord.id,
            symbolSvg: res.symbolSvg,
            footprintSvg: res.footprintSvg,
          });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPreviewSvgs({ recordId: selectedRecord.id });
        }
      });
    return () => controller.abort();
  }, [previewOpen, activeProvider, selectedRecord]);

  // Track scroll container height for virtualization
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height ?? 360;
      setViewportH(Math.max(ROW_HEIGHT * 3, h));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Ensure body drag class is always cleared on drop/dragend or component unmount
  useEffect(() => {
    const clearPartDrag = () => {
      if (!isDraggingPartRef.current) return;
      isDraggingPartRef.current = false;
      if (typeof document !== 'undefined') {
        document.body.classList.remove('is-dragging-layout');
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('dragend', clearPartDrag);
      window.addEventListener('drop', clearPartDrag);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('dragend', clearPartDrag);
        window.removeEventListener('drop', clearPartDrag);
      }
      clearPartDrag();
    };
  }, []);

  const displayedColumns = useMemo(() => {
    const activeCols = columnOrder.filter(
      (col) => visibleFields.has(col) && !groupBy.includes(col),
    );
    return activeCols.length > 0 ? activeCols : [''];
  }, [columnOrder, visibleFields, groupBy]);

  const fieldLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of fields) {
      map.set(f.id, f.label);
    }
    return map;
  }, [fields]);

  const flatRows = useMemo<VirtualRow[]>(() => {
    const out: VirtualRow[] = [];
    const build = (items: LibraryRecord[], depth: number, keyPrefix: string[]) => {
      const groupField = groupBy[depth];
      if (!groupField) {
        for (const rec of items) {
          out.push({ kind: 'record', record: rec });
        }
        return;
      }
      const buckets = new Map<string, LibraryRecord[]>();
      for (const rec of items) {
        const val = rec.fields[groupField]?.trim() || t('library.noValue');
        let list = buckets.get(val);
        if (!list) {
          list = [];
          buckets.set(val, list);
        }
        list.push(rec);
      }
      for (const [val, children] of buckets) {
        const nextPrefix = [...keyPrefix, groupField, val];
        const pathKey = JSON.stringify(nextPrefix);
        const open = !foldedGroups.has(pathKey);
        out.push({
          kind: 'group',
          pathKey,
          label: val,
          count: children.length,
          depth,
          open,
        });
        if (open) {
          build(children, depth + 1, nextPrefix);
        }
      }
    };
    build(records, 0, []);
    return out;
  }, [records, groupBy, foldedGroups, t]);

  const totalRows = flatRows.length;
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visibleCount = Math.ceil(viewportH / ROW_HEIGHT) + OVERSCAN * 2;
  const endIdx = Math.min(totalRows, startIdx + visibleCount);
  const topPad = startIdx * ROW_HEIGHT;
  const bottomPad = Math.max(0, (totalRows - endIdx) * ROW_HEIGHT);
  const slice = flatRows.slice(startIdx, endIdx);

  const canPlaceTarget = Boolean(
    activeEngine &&
      activeTab &&
      (activeTab.kind === 'sch' || activeTab.kind === 'pcb'),
  );

  const handlePlaceClick = async (rec: LibraryRecord) => {
    if (!activeProvider || !activeEngine || !activeTab || !canPlaceTarget) return;
    try {
      const payload = await activeProvider.resolvePayload(rec.id);
      if (activeEngine.id.startsWith('wasm-')) {
        if (activeTab.kind === 'pcb') {
          await activeEngine.placeFootprint(payload);
        } else {
          await activeEngine.placeSymbol(payload);
        }
      } else {
        setPendingPlacePart(payload);
        await activeEngine.setTool('place');
      }
      if (typeof window !== 'undefined' && window.innerWidth <= 760) {
        toggleSide(sideOf.library, false);
      }
    } catch (err) {
      useTaskStore
        .getState()
        .pushNotice(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const activeProject = activeTab ? projects.get(activeTab.projectId) : null;

  return (
    <aside
      data-panel="library"
      data-side={sideOf.library}
      aria-label={t('library.title')}
    >
      <PanelHeader
        panelId="library"
        title={t('library.title')}
        icon="library"
        subtitle={activeProject?.descriptor.name}
        actions={
          <button
            type="button"
            className="lib-tools-btn"
            style={{
              padding: '3px 8px',
              border: '1px solid var(--line)',
              borderRadius: 4,
              fontSize: 12,
              background: columnsOpen ? 'var(--accent-bg)' : 'var(--raised)',
              color: columnsOpen ? 'var(--accent)' : 'var(--text)',
            }}
            aria-expanded={columnsOpen}
            onClick={() => setColumnsOpen((v) => !v)}
          >
            {t('library.columns')}
          </button>
        }
      />

      <div id="library-body">
        <div className="lib-tools">
          {providers.length > 0 && (
            <select
              className="lib-source-select"
              aria-label={t('library.source')}
              value={activeProvider?.id ?? ''}
              onChange={(e) => setProviderId(e.target.value)}
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          )}
          <input
            type="search"
            value={search}
            placeholder={t('library.searchPlaceholder')}
            aria-label={t('library.searchAriaLabel')}
            onChange={(e) => {
              setSearch(e.target.value);
              if (scrollRef.current) scrollRef.current.scrollTop = 0;
            }}
          />
        </div>

        {groupBy.length > 0 && (
          <div className="lib-group-chips" aria-label={t('library.groupBy')}>
            <Icon name="layers" />
            {groupBy.map((g, idx) => (
              <React.Fragment key={g}>
                {idx > 0 && <span>›</span>}
                <span className="lib-chip">{fieldLabelMap.get(g) ?? g}</span>
              </React.Fragment>
            ))}
          </div>
        )}

        {columnsOpen && (
          <div className="lib-settings" role="dialog" aria-label={t('library.columns')}>
            <div className="lib-settings-head">
              <span>{t('library.columns')}</span>
              <button
                type="button"
                className="quiet icon-button"
                aria-label={t('dialogs.close')}
                onClick={() => setColumnsOpen(false)}
              >
                <Icon name="close" />
              </button>
            </div>

            <strong>{t('library.visibleFields')}</strong>
            {columnOrder.map((fieldId) => {
              const label = fieldLabelMap.get(fieldId) ?? fieldId;
              const groupIdx = groupBy.indexOf(fieldId);
              return (
                <label
                  key={fieldId}
                  className="lib-field-row"
                  draggable
                  data-field={fieldId}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(COL_MIME, fieldId);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragOver={(e) => {
                    if (e.dataTransfer.types.includes(COL_MIME)) {
                      e.preventDefault();
                    }
                  }}
                  onDrop={(e) => {
                    const from = e.dataTransfer.getData(COL_MIME);
                    if (!from || from === fieldId || !columnOrder.includes(from)) return;
                    e.preventDefault();
                    setColumnOrder((prev) => {
                      const without = prev.filter((id) => id !== from);
                      const targetIdx = without.indexOf(fieldId);
                      without.splice(targetIdx, 0, from);
                      return without;
                    });
                  }}
                >
                  <span className="drag-grip" aria-hidden="true">⋮⋮</span>
                  <input
                    type="checkbox"
                    checked={visibleFields.has(fieldId)}
                    onChange={(e) => {
                      setVisibleFields((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(fieldId);
                        else next.delete(fieldId);
                        return next;
                      });
                    }}
                  />
                  <span>{label}</span>
                  {groupIdx >= 0 && (
                    <span className="lib-field-level">#{groupIdx + 1}</span>
                  )}
                </label>
              );
            })}

            <strong>{t('library.groupBy')}</strong>
            {groupBy.map((fieldId, idx) => (
              <div key={fieldId} className="lib-option">
                <span className="lib-option-idx">{idx + 1}</span>
                <span>{fieldLabelMap.get(fieldId) ?? fieldId}</span>
                <button
                  type="button"
                  aria-label={t('library.moveUp', { field: fieldId })}
                  disabled={idx === 0}
                  onClick={() => {
                    setGroupBy((prev) => {
                      const next = [...prev];
                      const tmp = next[idx - 1];
                      next[idx - 1] = next[idx];
                      next[idx] = tmp;
                      return next;
                    });
                  }}
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label={t('library.removeLevel', { field: fieldId })}
                  onClick={() => setGroupBy((prev) => prev.filter((g) => g !== fieldId))}
                >
                  ×
                </button>
              </div>
            ))}

            <select
              aria-label={t('library.addField')}
              value=""
              onChange={(e) => {
                const chosen = e.target.value;
                if (chosen && !groupBy.includes(chosen)) {
                  setGroupBy((prev) => [...prev, chosen]);
                }
              }}
            >
              <option value="">+ {t('library.addField')}</option>
              {columnOrder
                .filter((id) => !groupBy.includes(id))
                .map((id) => (
                  <option key={id} value={id}>
                    {fieldLabelMap.get(id) ?? id}
                  </option>
                ))}
            </select>
          </div>
        )}

        <div
          ref={scrollRef}
          className="lib-scroll"
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        >
          {totalRows === 0 ? (
            <p className="helper">{t('library.noMatches')}</p>
          ) : (
            <table className="lib-table">
              <thead>
                <tr>
                  {displayedColumns.map((col) => (
                    <th key={col || '__name__'}>
                      {col ? fieldLabelMap.get(col) ?? col : t('library.component')}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {topPad > 0 && (
                  <tr aria-hidden="true" style={{ height: topPad }}>
                    <td colSpan={displayedColumns.length} style={{ padding: 0, height: topPad }} />
                  </tr>
                )}

                {slice.map((row) => {
                  if (row.kind === 'group') {
                    return (
                      <tr key={`grp:${row.pathKey}`}>
                        <td colSpan={displayedColumns.length}>
                          <button
                            type="button"
                            className="lib-group"
                            style={{ paddingLeft: 6 + row.depth * 12 }}
                            aria-expanded={row.open}
                            onClick={() => {
                              setFoldedGroups((prev) => {
                                const next = new Set(prev);
                                if (next.has(row.pathKey)) next.delete(row.pathKey);
                                else next.add(row.pathKey);
                                return next;
                              });
                            }}
                          >
                            <Icon name={row.open ? 'chevronDown' : 'chevronRight'} />
                            <span>{row.label}</span>
                            <small>{row.count}</small>
                          </button>
                        </td>
                      </tr>
                    );
                  }

                  const rec = row.record;
                  const isSelected = selectedRecord?.id === rec.id;
                  return (
                    <tr
                      key={rec.id}
                      data-part={rec.id}
                      tabIndex={0}
                      draggable={canPlaceTarget}
                      className={isSelected ? 'selected' : undefined}
                      onClick={() => setSelectedId(rec.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedId(rec.id);
                        }
                      }}
                      onDragStart={(e) => {
                        if (!canPlaceTarget) return;
                        e.dataTransfer.setData(
                          PART_MIME,
                          JSON.stringify({ providerId: rec.providerId, recordId: rec.id }),
                        );
                        e.dataTransfer.effectAllowed = 'copy';
                        isDraggingPartRef.current = true;
                        if (typeof document !== 'undefined') {
                          document.body.classList.add('is-dragging-layout');
                        }
                      }}
                      onDragEnd={() => {
                        if (!isDraggingPartRef.current) return;
                        isDraggingPartRef.current = false;
                        if (typeof document !== 'undefined') {
                          document.body.classList.remove('is-dragging-layout');
                        }
                      }}
                    >
                      {displayedColumns.map((col) => {
                        const val = col ? rec.fields[col] || '—' : rec.name;
                        return (
                          <td key={col || '__name__'} title={val}>
                            {val}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}

                {bottomPad > 0 && (
                  <tr aria-hidden="true" style={{ height: bottomPad }}>
                    <td colSpan={displayedColumns.length} style={{ padding: 0, height: bottomPad }} />
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>

        <section className="lib-detail">
          <div className="lib-detail-head">
            <button
              type="button"
              className="section-toggle"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((v) => !v)}
            >
              <Icon name={detailsOpen ? 'chevronDown' : 'chevronRight'} />
              <span>{t('library.details')}</span>
            </button>
            {selectedRecord && (
              <span className="lib-detail-part-tag">{selectedRecord.name}</span>
            )}
          </div>

          {detailsOpen && selectedRecord && (
            <React.Fragment>
              <dl className="file-info">
                {Object.entries(selectedRecord.fields)
                  .filter(([, val]) => Boolean(val))
                  .map(([key, val]) => (
                    <React.Fragment key={key}>
                      <dt>{key}</dt>
                      <dd>
                        {/^https?:\/\//i.test(val) ? (
                          <a
                            href={val}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ color: 'var(--type-sch)' }}
                          >
                            {val.split('/').pop() || val}
                          </a>
                        ) : (
                          val
                        )}
                      </dd>
                    </React.Fragment>
                  ))}
                <dt>{t('library.libraryEntry')}</dt>
                <dd>{selectedRecord.id}</dd>
                {selectedRecord.footprintLibId && (
                  <React.Fragment>
                    <dt>{t('library.footprint')}</dt>
                    <dd>{selectedRecord.footprintLibId}</dd>
                  </React.Fragment>
                )}
              </dl>

              {previewOpen && (
                <div className="lib-preview-box">
                  <div className="lib-preview-card">
                    <small>{t('library.symbolPreview')}</small>
                    {previewSvgs?.recordId === selectedRecord.id && previewSvgs.symbolSvg ? (
                      <img
                        src={toSvgDataUri(previewSvgs.symbolSvg)}
                        alt={t('library.symbolPreview')}
                      />
                    ) : (
                      <span className="tree-empty">{t('library.noPreview')}</span>
                    )}
                  </div>
                  <div className="lib-preview-card">
                    <small>{t('library.footprintPreview')}</small>
                    {previewSvgs?.recordId === selectedRecord.id && previewSvgs.footprintSvg ? (
                      <img
                        src={toSvgDataUri(previewSvgs.footprintSvg)}
                        alt={t('library.footprintPreview')}
                      />
                    ) : (
                      <span className="tree-empty">{t('library.noPreview')}</span>
                    )}
                  </div>
                </div>
              )}

              <div className="lib-detail-footer">
                <button
                  type="button"
                  className="section-toggle"
                  style={{ padding: '3px 0' }}
                  aria-expanded={previewOpen}
                  onClick={() => setPreviewOpen((v) => !v)}
                >
                  <Icon name={previewOpen ? 'chevronDown' : 'chevronRight'} />
                  <span>
                    {t('library.symbolPreview')} / {t('library.footprintPreview')}
                  </span>
                </button>
                <button
                  type="button"
                  className="lib-place-btn"
                  disabled={!canPlaceTarget}
                  onClick={() => void handlePlaceClick(selectedRecord)}
                >
                  + {t('library.place')}
                </button>
              </div>
            </React.Fragment>
          )}
        </section>
      </div>
    </aside>
  );
};
