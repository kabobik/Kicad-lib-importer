import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import type {
  KiCadLibraryPayload,
  LibraryFieldDef,
  LibraryManagerService,
  LibraryProvider,
  LibraryRecord,
  LibraryScopeFilter,
  LibrarySourceConfig,
  LibraryUiProfileSettings,
} from '@kicad-web-gui/protocol';
import {
  renderFootprintSvgPreview,
  renderSymbolSvgPreview,
  useLayoutStore,
  useProfileStore,
  useTaskStore,
  useWorkspaceStore,
} from '@kicad-web-gui/core';
import { Icon } from './Icons';
import {
  PanelHeader,
  WorkbenchContext,
  enrichLibraryPayload,
  useI18n,
} from '../workbench-context';

const ROW_HEIGHT = 23;
const OVERSCAN = 6;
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

export interface LibraryPanelProps {
  onOpenLibraryManager?: () => void;
}

function toSvgDataUri(svg: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const SOURCE_OPTION_PREFIX = 'source:';

function sourceSelectionRank(src: LibrarySourceConfig): number {
  if (src.kind === 'sqlite_dbl') return 0;
  if (src.kind === 'http') return 1;
  if (src.kind === 'kicad_sym' || src.kind === 'kicad_lib') return 2;
  if (src.kind === 'kicad_pretty') return 3;
  return 4;
}

function pickDefaultProviderId(
  providers: LibraryProvider[],
  libraryManager?: LibraryManagerService,
): string {
  if (providers.length === 0) return '';
  const hasBaseProvider = providers.some((p) => p.id === 'base-libraries');
  const hasSqliteDbl = providers.some((p) => p.id === 'sqlite-dbl');
  const managerEnabled = libraryManager?.getSources().some((s) => s.enabled) ?? false;
  const profileEnabled = useProfileStore.getState().profile.libraries.some((s) => s.enabled);

  if (hasBaseProvider && (managerEnabled || profileEnabled || !hasSqliteDbl)) {
    return 'base-libraries';
  }
  if (hasSqliteDbl) {
    return 'sqlite-dbl';
  }
  return providers[0].id;
}

function persistLibraryUi(patch: Partial<LibraryUiProfileSettings>): void {
  const uiPatch: { library: LibraryUiProfileSettings } = { library: patch };
  useProfileStore.getState().updateProfile({ ui: uiPatch });
}

export const LibraryPanel: React.FC<LibraryPanelProps> = ({ onOpenLibraryManager }) => {
  const { t } = useI18n();
  const workbench = useContext(WorkbenchContext);
  const activeTab = workbench?.activeTab ?? null;
  const activeEngine = workbench?.activeEngine ?? null;
  const setPendingPlacePart = workbench?.setPendingPlacePart ?? (() => {});
  const setDialog = workbench?.setDialog ?? (() => {});

  const sideOf = useLayoutStore((s) => s.sideOf);
  const toggleSide = useLayoutStore((s) => s.toggleSide);
  const services = useWorkspaceStore((s) => s.services);
  const projects = useWorkspaceStore((s) => s.projects);

  const profileLoaded = useProfileStore((s) => s.loaded);
  const profileUpdatedAt = useProfileStore((s) => s.profile.updatedAt);

  const providers: LibraryProvider[] = services?.libraryProviders ?? [];
  const libraryManager = services?.libraryManager;
  const [libVersion, setLibVersion] = useState(0);
  const userSelectedProviderRef = useRef(false);

  const [providerId, setProviderId] = useState<string>(() =>
    pickDefaultProviderId(providers, libraryManager),
  );

  useEffect(() => {
    if (!libraryManager?.subscribe) return;
    return libraryManager.subscribe(() => {
      setLibVersion((v) => v + 1);
    });
  }, [libraryManager]);

  const enabledManagerSources = useMemo<LibrarySourceConfig[]>(() => {
    void libVersion;
    if (!libraryManager) return [];
    return libraryManager
      .getSources()
      .filter((s) => s.enabled && (s.itemCount ?? 0) > 0)
      .sort((a, b) => {
        const rankDiff = sourceSelectionRank(a) - sourceSelectionRank(b);
        if (rankDiff !== 0) return rankDiff;
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      });
  }, [libraryManager, libVersion]);

  const hasConnectedDbSources = useMemo(
    () => enabledManagerSources.some((s) => s.kind === 'sqlite_dbl' || s.kind === 'http'),
    [enabledManagerSources],
  );
  const prevHasConnectedDbRef = useRef(hasConnectedDbSources);

  const selectedSourceId = providerId.startsWith(SOURCE_OPTION_PREFIX)
    ? providerId.slice(SOURCE_OPTION_PREFIX.length)
    : null;

  useEffect(() => {
    const justConnectedDb = !prevHasConnectedDbRef.current && hasConnectedDbSources;
    prevHasConnectedDbRef.current = hasConnectedDbSources;
    if (providers.length === 0) return;
    if (selectedSourceId) {
      const sourceStillValid = enabledManagerSources.some((s) => s.id === selectedSourceId);
      if (!sourceStillValid) {
        const preferred = pickDefaultProviderId(providers, libraryManager);
        if (preferred && preferred !== providerId) {
          setProviderId(preferred);
        }
      }
      return;
    }
    const stillValid = providers.some((p) => p.id === providerId);
    if (
      !stillValid ||
      !userSelectedProviderRef.current ||
      (justConnectedDb && providerId === 'sqlite-dbl')
    ) {
      const preferred = pickDefaultProviderId(providers, libraryManager);
      if (preferred && preferred !== providerId) {
        setProviderId(preferred);
      }
    }
  }, [
    providers,
    providerId,
    selectedSourceId,
    enabledManagerSources,
    hasConnectedDbSources,
    libraryManager,
    libVersion,
  ]);

  const activeProvider = useMemo(() => {
    if (selectedSourceId) {
      return providers.find((p) => p.id === 'base-libraries') ?? providers[0] ?? null;
    }
    return providers.find((p) => p.id === providerId) ?? providers[0] ?? null;
  }, [providers, providerId, selectedSourceId]);

  const [providerFields, setProviderFields] = useState<LibraryFieldDef[]>([]);
  const [columnOrder, setColumnOrder] = useState<string[]>([]);
  const [visibleFields, setVisibleFields] = useState<Set<string>>(() => new Set());
  const [groupBy, setGroupBy] = useState<string[]>(['ElementType', 'ElementSubType']);
  const [scopeFilter, setScopeFilter] = useState<LibraryScopeFilter>('all');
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
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const unmountedRef = useRef(false);
  const activeEngineRef = useRef(activeEngine);
  const activeTabRef = useRef(activeTab);
  activeEngineRef.current = activeEngine;
  activeTabRef.current = activeTab;
  const lastHydratedProfileKeyRef = useRef<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(360);
  const [dragGhost, setDragGhost] = useState<{
    name: string;
    tag: string;
    x: number;
    y: number;
  } | null>(null);

  // Load field definitions when provider or library sources change
  useEffect(() => {
    if (!activeProvider) {
      setProviderFields([]);
      return;
    }
    let cancelled = false;
    void activeProvider.listFields().then((defs) => {
      if (!cancelled) {
        setProviderFields(defs);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeProvider, libVersion]);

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
  }, [activeProvider, search, activeProjectId, projectCount, libVersion]);

  // Dynamically discover all field keys across provider definitions + returned records
  const fields = useMemo<LibraryFieldDef[]>(() => {
    const byId = new Map<string, LibraryFieldDef>();
    for (const def of providerFields) {
      byId.set(def.id, def);
    }
    for (const rec of records) {
      for (const key of Object.keys(rec.fields)) {
        if (!key || byId.has(key)) continue;
        byId.set(key, {
          id: key,
          label: key,
          groupable: true,
          defaultVisible: false,
        });
      }
    }
    return Array.from(byId.values());
  }, [providerFields, records]);

  // Hydrate saved column/group/scope settings when profile finishes loading or changes externally,
  // and append newly discovered dynamic fields to columnOrder without wiping saved state.
  useEffect(() => {
    const fieldIds = fields.map((f) => f.id);

    if (!profileLoaded) {
      setColumnOrder((prev) => {
        if (prev.length === 0) return fieldIds;
        const next = [...prev];
        for (const id of fieldIds) {
          if (!next.includes(id)) next.push(id);
        }
        return next;
      });
      if (providerFields.length > 0) {
        const defaults = providerFields
          .filter((d) => d.defaultVisible !== false)
          .map((d) => d.id);
        setVisibleFields((prev) =>
          prev.size > 0
            ? prev
            : new Set(defaults.length > 0 ? defaults : providerFields.slice(0, 2).map((d) => d.id)),
        );
        const availableIds = new Set(fieldIds);
        setGroupBy((prev) => {
          const kept = prev.filter((g) => availableIds.has(g));
          if (kept.length > 0) return kept;
          return providerFields.filter((d) => d.groupable).slice(0, 2).map((d) => d.id);
        });
      }
      return;
    }

    const saved = useProfileStore.getState().profile.ui.library;
    const isProfileSync = lastHydratedProfileKeyRef.current !== profileUpdatedAt;
    if (isProfileSync) {
      lastHydratedProfileKeyRef.current = profileUpdatedAt;
      if (saved?.scopeFilter !== undefined) {
        setScopeFilter(saved.scopeFilter);
      } else {
        setScopeFilter('all');
      }
      if (saved?.visibleFields !== undefined) {
        setVisibleFields(new Set(saved.visibleFields));
      } else if (providerFields.length > 0) {
        const defaults = providerFields
          .filter((d) => d.defaultVisible !== false)
          .map((d) => d.id);
        setVisibleFields(
          new Set(defaults.length > 0 ? defaults : providerFields.slice(0, 2).map((d) => d.id)),
        );
      }
      if (saved?.groupBy !== undefined) {
        setGroupBy(saved.groupBy);
      } else if (providerFields.length > 0) {
        const availableIds = new Set(fieldIds);
        setGroupBy((prev) => {
          const kept = prev.filter((g) => availableIds.has(g));
          if (kept.length > 0) return kept;
          return providerFields.filter((d) => d.groupable).slice(0, 2).map((d) => d.id);
        });
      }
    } else {
      if (saved?.visibleFields === undefined && providerFields.length > 0) {
        const defaults = providerFields
          .filter((d) => d.defaultVisible !== false)
          .map((d) => d.id);
        setVisibleFields((prev) =>
          prev.size > 0
            ? prev
            : new Set(defaults.length > 0 ? defaults : providerFields.slice(0, 2).map((d) => d.id)),
        );
      }
      if (saved?.groupBy === undefined && providerFields.length > 0) {
        const availableIds = new Set(fieldIds);
        setGroupBy((prev) => {
          const kept = prev.filter((g) => availableIds.has(g));
          if (kept.length > 0) return kept;
          return providerFields.filter((d) => d.groupable).slice(0, 2).map((d) => d.id);
        });
      }
    }

    setColumnOrder((prev) => {
      const base = isProfileSync
        ? [...(saved?.columnOrder ?? [])]
        : prev.length > 0
          ? [...prev]
          : [...(saved?.columnOrder ?? [])];
      const seen = new Set(base);
      let changed = isProfileSync || base.length === 0;
      for (const id of fieldIds) {
        if (!seen.has(id)) {
          seen.add(id);
          base.push(id);
          changed = true;
        }
      }
      if (!changed && base.length === prev.length && base.every((id, idx) => id === prev[idx])) {
        return prev;
      }
      return base;
    });
  }, [profileLoaded, profileUpdatedAt, fields, providerFields]);

  const filteredRecords = useMemo(() => {
    const sourceScoped = selectedSourceId
      ? records.filter((rec) => rec.sourceId === selectedSourceId)
      : records;
    if (scopeFilter === 'all') return sourceScoped;
    if (scopeFilter === 'project') {
      return sourceScoped.filter((rec) => rec.scope === 'project' || rec.fields.Scope === 'Project');
    }
    return sourceScoped.filter(
      (rec) =>
        rec.scope === 'global' ||
        (rec.scope === undefined &&
          activeProvider?.scope === 'global' &&
          rec.fields.Scope !== 'Project'),
    );
  }, [records, selectedSourceId, scopeFilter, activeProvider?.scope]);

  useEffect(() => {
    setSelectedId((prev) =>
      prev && filteredRecords.some((r) => r.id === prev)
        ? prev
        : filteredRecords[0]?.id ?? null,
    );
  }, [filteredRecords]);

  const selectedRecord = useMemo(
    () => filteredRecords.find((r) => r.id === selectedId) ?? filteredRecords[0] ?? null,
    [filteredRecords, selectedId],
  );

  // Fetch / render SVG preview lazily when preview drawer is expanded
  useEffect(() => {
    if (!previewOpen || !selectedRecord) {
      return;
    }

    const localSymSvg = selectedRecord.symbolSexpr
      ? renderSymbolSvgPreview(selectedRecord.symbolSexpr, undefined, selectedRecord.name)
      : null;
    const localFpSvg = selectedRecord.footprintSexpr
      ? renderFootprintSvgPreview(selectedRecord.footprintSexpr)
      : null;

    if (localSymSvg || localFpSvg) {
      setPreviewSvgs({
        recordId: selectedRecord.id,
        symbolSvg: localSymSvg ?? undefined,
        footprintSvg: localFpSvg ?? undefined,
      });
    } else {
      setPreviewSvgs(null);
    }

    if ((localSymSvg && localFpSvg) || !activeProvider?.getPreview) {
      return;
    }

    const controller = new AbortController();
    void activeProvider
      .getPreview(selectedRecord.id, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setPreviewSvgs({
            recordId: selectedRecord.id,
            symbolSvg: localSymSvg ?? res.symbolSvg,
            footprintSvg: localFpSvg ?? res.footprintSvg,
          });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPreviewSvgs({
            recordId: selectedRecord.id,
            symbolSvg: localSymSvg ?? undefined,
            footprintSvg: localFpSvg ?? undefined,
          });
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

  // Clean up any active pointer drag and mark unmounted on component unmount
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      dragCleanupRef.current?.();
    };
  }, []);

  const effectiveGroupBy = useMemo(() => {
    if (groupBy.length === 0) return [];
    if (filteredRecords.length === 0) return groupBy;
    let active = groupBy.filter((g) =>
      filteredRecords.some((rec) => Boolean(rec.fields[g]?.trim())),
    );
    if (active.length === 0) {
      active = providerFields
        .filter((d) => d.groupable)
        .slice(0, 2)
        .map((d) => d.id)
        .filter((g) => filteredRecords.some((rec) => Boolean(rec.fields[g]?.trim())));
    }
    if (selectedSourceId && active.length > 1) {
      // Drop constant wrapper fields (e.g. Kind/Scope) when browsing a single connected source
      const informative = active.filter((g) => {
        if (g !== 'Kind' && g !== 'Scope') return true;
        const distinct = new Set(filteredRecords.map((rec) => rec.fields[g]?.trim() || ''));
        return distinct.size > 1;
      });
      if (informative.length > 0) {
        active = informative;
      }
    }
    return active.length > 0 ? active : groupBy;
  }, [groupBy, filteredRecords, providerFields, selectedSourceId]);

  const displayedColumns = useMemo(() => {
    const activeCols = columnOrder.filter(
      (col) => visibleFields.has(col) && !effectiveGroupBy.includes(col),
    );
    return activeCols.length > 0 ? activeCols : [''];
  }, [columnOrder, visibleFields, effectiveGroupBy]);

  const fieldLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of fields) {
      map.set(f.id, f.label);
    }
    return map;
  }, [fields]);

  const flatRows = useMemo<VirtualRow[]>(() => {
    const out: VirtualRow[] = [];
    const noValLabel = t('library.noValue');
    const build = (items: LibraryRecord[], depth: number, keyPrefix: string[]) => {
      const groupField = effectiveGroupBy[depth];
      if (!groupField) {
        const sortedItems = [...items].sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
        );
        for (const rec of sortedItems) {
          out.push({ kind: 'record', record: rec });
        }
        return;
      }
      const buckets = new Map<string, LibraryRecord[]>();
      for (const rec of items) {
        const val = rec.fields[groupField]?.trim() || noValLabel;
        let list = buckets.get(val);
        if (!list) {
          list = [];
          buckets.set(val, list);
        }
        list.push(rec);
      }
      const sortedBuckets = Array.from(buckets.entries()).sort(([a], [b]) => {
        if (a === noValLabel && b !== noValLabel) return 1;
        if (b === noValLabel && a !== noValLabel) return -1;
        return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
      });
      for (const [val, children] of sortedBuckets) {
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
    build(filteredRecords, 0, []);
    return out;
  }, [filteredRecords, effectiveGroupBy, foldedGroups, t]);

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
    const targetEngine = activeEngine;
    const targetTab = activeTab;
    try {
      const rawPayload = await activeProvider.resolvePayload(rec.id);
      const payload = await enrichLibraryPayload(rawPayload, services?.baseLibraryResolver);
      if (
        unmountedRef.current ||
        activeEngineRef.current !== targetEngine ||
        activeTabRef.current?.id !== targetTab.id
      ) {
        return;
      }
      if (targetEngine.id.startsWith('wasm-')) {
        const viewportEl =
          typeof document !== 'undefined'
            ? document.querySelector('#stage .viewport-host')
            : null;
        const rect = viewportEl?.getBoundingClientRect();
        let centerWorldPt: { x: number; y: number } | undefined;
        if (rect && rect.width > 0 && rect.height > 0) {
          const cx = rect.width / 2;
          const cy = rect.height / 2;
          targetEngine.focusViewport?.(cx, cy);
          centerWorldPt = targetEngine.screenToWorldMm?.(cx, cy) ?? undefined;
        } else {
          targetEngine.focusViewport?.();
        }
        if (targetTab.kind === 'pcb') {
          await targetEngine.placeFootprint(payload, centerWorldPt, { interactive: true });
        } else {
          await targetEngine.placeSymbol(payload, centerWorldPt, { interactive: true });
        }
      } else {
        setPendingPlacePart(payload);
        await targetEngine.setTool('place');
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

  const handleRowPointerDown = (
    e: React.PointerEvent<HTMLTableRowElement>,
    rec: LibraryRecord,
  ) => {
    if (!canPlaceTarget || e.button !== 0 || !activeProvider || !activeEngine || !activeTab) {
      return;
    }
    dragCleanupRef.current?.();

    const targetProvider = activeProvider;
    const targetEngine = activeEngine;
    const targetTab = activeTab;
    const startX = e.clientX;
    const startY = e.clientY;
    const activePointerId = e.pointerId;
    const tag = rec.symbolLibId || rec.footprintLibId || rec.refPrefix || rec.id;

    let dragActive = false;
    let handedOff = false;
    let cleanedUp = false;
    let payloadPromise: Promise<KiCadLibraryPayload> | null = null;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      dragCleanupRef.current = null;
      if (typeof window !== 'undefined') {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('blur', onWindowBlur);
      }
      if (dragActive) {
        if (!unmountedRef.current) {
          setDragGhost(null);
        }
        if (typeof document !== 'undefined') {
          document.body.classList.remove('is-dragging-layout');
        }
      }
    };

    const isSamePointer = (ev: PointerEvent): boolean => {
      if (
        typeof activePointerId === 'number' &&
        typeof ev.pointerId === 'number' &&
        ev.pointerId !== activePointerId
      ) {
        return false;
      }
      return true;
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (handedOff || !isSamePointer(ev)) return;
      if (!dragActive) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) <= 6) {
          return;
        }
        dragActive = true;
        if (typeof window !== 'undefined') {
          window.getSelection?.()?.removeAllRanges?.();
        }
        payloadPromise = targetProvider
          .resolvePayload(rec.id)
          .then((raw) => enrichLibraryPayload(raw, services?.baseLibraryResolver));
        payloadPromise.catch(() => {
          // Handled on canvas handoff; suppress unhandled rejection if drag cancels early
        });
        if (typeof document !== 'undefined') {
          document.body.classList.add('is-dragging-layout');
        }
      }

      setDragGhost({
        name: rec.name,
        tag,
        x: ev.clientX + 12,
        y: ev.clientY + 12,
      });

      const viewportEl =
        typeof document !== 'undefined'
          ? document.querySelector('#stage .viewport-host')
          : null;
      if (!viewportEl) return;
      const rect = viewportEl.getBoundingClientRect();
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        ev.clientX >= rect.left &&
        ev.clientX <= rect.right &&
        ev.clientY >= rect.top &&
        ev.clientY <= rect.bottom
      ) {
        handedOff = true;
        const pendingPayload = payloadPromise;
        cleanup();
        const vx = ev.clientX - rect.left;
        const vy = ev.clientY - rect.top;
        if (typeof window !== 'undefined' && window.innerWidth <= 760) {
          toggleSide(sideOf.library, false);
        }
        if (!pendingPayload) return;
        void (async () => {
          try {
            const payload = await pendingPayload;
            if (
              unmountedRef.current ||
              activeEngineRef.current !== targetEngine ||
              activeTabRef.current?.id !== targetTab.id
            ) {
              return;
            }
            targetEngine.focusViewport?.(vx, vy);
            const worldPt = targetEngine.screenToWorldMm?.(vx, vy) ?? undefined;
            if (targetEngine.id.startsWith('wasm-')) {
              if (targetTab.kind === 'pcb') {
                await targetEngine.placeFootprint(payload, worldPt, { interactive: true });
              } else {
                await targetEngine.placeSymbol(payload, worldPt, { interactive: true });
              }
            } else {
              setPendingPlacePart(payload);
              await targetEngine.setTool('place');
            }
          } catch (err) {
            useTaskStore
              .getState()
              .pushNotice(err instanceof Error ? err.message : String(err), 'error');
          }
        })();
      }
    };

    const onPointerUp = (ev: PointerEvent) => {
      if (!isSamePointer(ev) || handedOff) return;
      cleanup();
    };

    const onPointerCancel = (ev: PointerEvent) => {
      if (!isSamePointer(ev) || handedOff) return;
      cleanup();
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (!dragActive || handedOff) return;
      if (ev.key === 'Escape' || ev.code === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        cleanup();
      }
    };

    const onWindowBlur = () => {
      if (handedOff) return;
      cleanup();
    };

    dragCleanupRef.current = cleanup;
    if (typeof window !== 'undefined') {
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('blur', onWindowBlur);
    }
  };

  const handleManageLibraries = () => {
    if (onOpenLibraryManager) {
      onOpenLibraryManager();
    } else {
      setDialog({ kind: 'library-manager' });
    }
  };

  const handleScopeSelect = (nextScope: LibraryScopeFilter) => {
    setScopeFilter(nextScope);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    persistLibraryUi({ scopeFilter: nextScope });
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
          <div className="lib-header-actions">
            <button
              type="button"
              className="icon-button lib-manage-btn"
              data-action="manage-libraries"
              aria-label={t('library.manageLibraries')}
              title={t('library.manageLibraries')}
              onClick={handleManageLibraries}
            >
              <Icon name="gear" />
            </button>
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
          </div>
        }
      />

      <div id="library-body">
        <div className="lib-tools">
          {providers.length > 0 && (
            <select
              className="lib-source-select"
              aria-label={t('library.source')}
              value={selectedSourceId ? providerId : (activeProvider?.id ?? '')}
              onChange={(e) => {
                userSelectedProviderRef.current = true;
                setProviderId(e.target.value);
                if (scrollRef.current) scrollRef.current.scrollTop = 0;
              }}
            >
              {providers
                .filter((p) => p.id === 'base-libraries')
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              {enabledManagerSources.length > 0 && (
                <optgroup label={t('library.connectedSourcesGroup')}>
                  {enabledManagerSources.map((src) => (
                    <option
                      key={`${SOURCE_OPTION_PREFIX}${src.id}`}
                      value={`${SOURCE_OPTION_PREFIX}${src.id}`}
                    >
                      {src.name} ({src.itemCount ?? 0})
                    </option>
                  ))}
                </optgroup>
              )}
              {providers.some((p) => p.id !== 'base-libraries') && (
                <optgroup label={t('library.builtinSourcesGroup')}>
                  {providers
                    .filter((p) => p.id !== 'base-libraries')
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.id === 'sqlite-dbl' && hasConnectedDbSources
                          ? `${p.label} (Demo)`
                          : p.label}
                      </option>
                    ))}
                </optgroup>
              )}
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

        <div className="lib-scope-pills" role="group" aria-label={t('library.source')}>
          <button
            type="button"
            className={`lib-scope-pill${scopeFilter === 'all' ? ' active' : ''}`}
            data-scope-filter="all"
            aria-pressed={scopeFilter === 'all'}
            onClick={() => handleScopeSelect('all')}
          >
            {t('library.scopeAll')}
          </button>
          <button
            type="button"
            className={`lib-scope-pill${scopeFilter === 'project' ? ' active' : ''}`}
            data-scope-filter="project"
            aria-pressed={scopeFilter === 'project'}
            onClick={() => handleScopeSelect('project')}
          >
            {t('library.scopeProject')}
          </button>
          <button
            type="button"
            className={`lib-scope-pill${scopeFilter === 'global' ? ' active' : ''}`}
            data-scope-filter="global"
            aria-pressed={scopeFilter === 'global'}
            onClick={() => handleScopeSelect('global')}
          >
            {t('library.scopeGlobal')}
          </button>
        </div>

        {effectiveGroupBy.length > 0 && (
          <div className="lib-group-chips" aria-label={t('library.groupBy')}>
            <Icon name="layers" />
            {effectiveGroupBy.map((g, idx) => (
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
                    const without = columnOrder.filter((id) => id !== from);
                    const targetIdx = without.indexOf(fieldId);
                    without.splice(targetIdx, 0, from);
                    setColumnOrder(without);
                    persistLibraryUi({ columnOrder: without });
                  }}
                >
                  <span className="drag-grip" aria-hidden="true">⋮⋮</span>
                  <input
                    type="checkbox"
                    checked={visibleFields.has(fieldId)}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      const next = new Set(visibleFields);
                      if (checked) next.add(fieldId);
                      else next.delete(fieldId);
                      setVisibleFields(next);
                      persistLibraryUi({ visibleFields: Array.from(next) });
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
                    const next = [...groupBy];
                    const tmp = next[idx - 1];
                    next[idx - 1] = next[idx];
                    next[idx] = tmp;
                    setGroupBy(next);
                    persistLibraryUi({ groupBy: next });
                  }}
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label={t('library.removeLevel', { field: fieldId })}
                  onClick={() => {
                    const next = groupBy.filter((g) => g !== fieldId);
                    setGroupBy(next);
                    persistLibraryUi({ groupBy: next });
                  }}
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
                  const next = [...groupBy, chosen];
                  setGroupBy(next);
                  persistLibraryUi({ groupBy: next });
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
                      className={isSelected ? 'selected' : undefined}
                      onClick={() => setSelectedId(rec.id)}
                      onPointerDown={(e) => handleRowPointerDown(e, rec)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedId(rec.id);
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
      {dragGhost && (
        <div
          className="lib-drag-ghost"
          style={{ left: dragGhost.x, top: dragGhost.y }}
          aria-hidden="true"
        >
          <span>{dragGhost.name}</span>
          <small>{dragGhost.tag}</small>
        </div>
      )}
    </aside>
  );
};
