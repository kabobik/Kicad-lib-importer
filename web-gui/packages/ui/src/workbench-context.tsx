import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import type {
  AppearanceState,
  BaseLibraryResolver,
  DocumentRef,
  EngineAdapter,
  EngineOutlineItem,
  EngineStatus,
  ErcDrcMarker,
  HostConfig,
  KiCadLibraryPayload,
  Pcb3dSceneSnapshot,
  ProjectSnapshot,
  PropertyContext,
  PropertyTargetKind,
  SheetTreeNode,
  ViewportMode,
} from '@kicad-web-gui/protocol';
import type {
  Pcb3dCameraPreset,
  Pcb3dToolMode,
  Pcb3dViewportHandle,
} from './pcb3d';
import {
  CommandRegistry,
  computeFloatingPanelFrame,
  createTranslator,
  defaultCommandRegistry,
  formatNumber as coreFormatNumber,
  useLayoutStore,
  useLocaleStore,
  useWorkspaceStore,
  type DockSide,
  type Locale,
  type PanelId,
  type Translator,
} from '@kicad-web-gui/core';
import { Icon } from './components/Icons';

export type PreferencesDialogTab =
  | 'editor'
  | 'grid'
  | 'routing'
  | 'profile'
  | 'colors'
  | 'storage';

export type DialogState =
  | { kind: 'none' }
  | { kind: 'open-project' }
  | { kind: 'open-file' }
  | { kind: 'command-palette' }
  | { kind: 'grid-options' }
  | { kind: 'preferences'; initialTab?: PreferencesDialogTab }
  | { kind: 'library-manager'; initialScope?: 'global' | 'project' }
  | { kind: 'shortcuts' }
  | {
      kind: 'project-choice';
      snapshot: ProjectSnapshot;
      choices: string[];
    }
  | {
      kind: 'confirm-close';
      mode: 'tab' | 'project';
      targetId: string;
      paths: string[];
      onFinish: () => void;
    };

export interface WorkbenchContextValue {
  hostConfig: HostConfig;
  commands: CommandRegistry;
  dialog: DialogState;
  setDialog: React.Dispatch<React.SetStateAction<DialogState>>;
  closeDialog: () => void;
  pendingPlacePart: KiCadLibraryPayload | null;
  setPendingPlacePart: (payload: KiCadLibraryPayload | null) => void;
  preferredPropertyTarget: PropertyTargetKind | undefined;
  setPreferredPropertyTarget: (target: PropertyTargetKind | undefined) => void;
  activeTab: DocumentRef | null;
  activeEngine: EngineAdapter | null;
  engineState: ActiveEngineSnapshot;
  refreshEngineSnapshot: (preferredTarget?: PropertyTargetKind) => Promise<void>;
  openSnapshotWithChoice: (snapshot: ProjectSnapshot) => Promise<void>;
  requestCloseTab: (tabId: string) => void;
  requestCloseProject: (projectId: string) => void;
  viewportMode?: ViewportMode;
  setViewportMode?: (mode: ViewportMode) => void;
  pcb3dToolMode?: Pcb3dToolMode;
  setPcb3dToolMode?: (mode: Pcb3dToolMode) => void;
  snapToGrid?: boolean;
  setSnapToGrid?: React.Dispatch<React.SetStateAction<boolean>>;
  snapToPads?: boolean;
  setSnapToPads?: React.Dispatch<React.SetStateAction<boolean>>;
  pcb3dCameraPreset?: Pcb3dCameraPreset;
  setPcb3dCameraPreset?: (preset: Pcb3dCameraPreset) => void;
  pcb3dZoom?: number;
  setPcb3dZoom?: (zoom: number) => void;
  pcb3dViewportRef?: React.MutableRefObject<Pcb3dViewportHandle | null>;
  pcb3dHoverCoords?: { x: number; y: number } | null;
  setPcb3dHoverCoords?: (coords: { x: number; y: number } | null) => void;
}

export interface ActiveEngineSnapshot {
  ready: boolean;
  busy: boolean;
  status: EngineStatus | null;
  outline: EngineOutlineItem[];
  sheetTree: SheetTreeNode[];
  activeInstancePath: string;
  activeFile: string;
  selectedIds: string[];
  propertyContext: PropertyContext | null;
  appearance: AppearanceState | null;
  markers: ErcDrcMarker[];
  canUndo: boolean;
  canRedo: boolean;
  dirty: boolean;
  pcb3dScene?: Pcb3dSceneSnapshot | null;
  lastViewportFocus?: { xMm: number; yMm: number; itemIds?: string[]; seq: number } | null;
}

const EMPTY_ENGINE_SNAPSHOT: ActiveEngineSnapshot = {
  ready: false,
  busy: false,
  status: null,
  outline: [],
  sheetTree: [],
  activeInstancePath: '/',
  activeFile: '',
  selectedIds: [],
  propertyContext: null,
  appearance: null,
  markers: [],
  canUndo: false,
  canRedo: false,
  dirty: false,
  pcb3dScene: null,
  lastViewportFocus: null,
};

export const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) {
    throw new Error('useWorkbench must be used inside WorkbenchShell.');
  }
  return ctx;
}

export function useI18n(): {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  t: Translator;
  fmtNum: (value: number, maxDigits?: number) => string;
  tProvider: (labelKey: string) => string;
} {
  const locale = useLocaleStore((s) => s.locale);
  const setLocale = useLocaleStore((s) => s.setLocale);
  const toggleLocale = useLocaleStore((s) => s.toggleLocale);
  const t = useMemo(() => createTranslator(locale), [locale]);
  const fmtNum = useCallback(
    (value: number, maxDigits = 2) => coreFormatNumber(value, locale, maxDigits),
    [locale],
  );
  const tProvider = useCallback(
    (labelKey: string): string => {
      const direct = t(labelKey);
      if (direct !== labelKey) return direct;
      if (labelKey === 'providers.edaCore.label' || labelKey === 'providers.edaCore') {
        return t('providers.hostCatalog');
      }
      const stripped = labelKey.replace(/\.label$/, '');
      const mapped = t(stripped);
      return mapped !== stripped ? mapped : labelKey;
    },
    [t],
  );
  return { locale, setLocale, toggleLocale, t, fmtNum, tProvider };
}

function findSheetNodeByInstancePath(
  nodes: SheetTreeNode[],
  instancePath: string,
): SheetTreeNode | undefined {
  for (const node of nodes) {
    if (node.instancePath === instancePath) return node;
    const child = findSheetNodeByInstancePath(node.children, instancePath);
    if (child) return child;
  }
  return undefined;
}

function findSheetNodeByFile(nodes: SheetTreeNode[], file: string): SheetTreeNode | undefined {
  for (const node of nodes) {
    if (node.file === file) return node;
    const child = findSheetNodeByFile(node.children, file);
    if (child) return child;
  }
  return undefined;
}

export function useActiveEngineTracker(
  engine: EngineAdapter | null,
  preferredTarget?: PropertyTargetKind,
): {
  snapshot: ActiveEngineSnapshot;
  refresh: (targetOverride?: PropertyTargetKind) => Promise<void>;
} {
  const [snapshot, setSnapshot] = useState<ActiveEngineSnapshot>(EMPTY_ENGINE_SNAPSHOT);
  const activeEngineRef = useRef<EngineAdapter | null>(engine);
  activeEngineRef.current = engine;
  const loadSeqRef = useRef(0);
  const propVersionRef = useRef(0);
  const appearanceVersionRef = useRef(0);
  const hierarchyVersionRef = useRef(0);
  const sheetVersionRef = useRef(0);

  const loadAll = useCallback(
    async (adapter: EngineAdapter, targetOverride?: PropertyTargetKind) => {
      const seq = ++loadSeqRef.current;
      const propVerBefore = propVersionRef.current;
      const appearanceVerBefore = appearanceVersionRef.current;
      const hierarchyVerBefore = hierarchyVersionRef.current;
      const sheetVerBefore = sheetVersionRef.current;
      try {
        const [sheetTree, propertyContext, appearance] = await Promise.all([
          adapter.getSheetTree().catch(() => [] as SheetTreeNode[]),
          adapter.getProperties(targetOverride ?? preferredTarget).catch(() => null),
          adapter.getAppearance().catch(() => null),
        ]);
        if (activeEngineRef.current !== adapter || loadSeqRef.current !== seq) {
          return;
        }
        const outline = adapter.getOutline();
        const status = adapter.getStatus();
        const pcb3dScene = adapter.getPcb3dScene?.() ?? null;
        const keepNewerProps = propVersionRef.current !== propVerBefore;
        const keepNewerAppearance = appearanceVersionRef.current !== appearanceVerBefore;
        const keepNewerHierarchy = hierarchyVersionRef.current !== hierarchyVerBefore;
        const keepNewerSheet = sheetVersionRef.current !== sheetVerBefore;

        setSnapshot((prev) => {
          const nextSheetTree = keepNewerHierarchy ? prev.sheetTree : sheetTree;
          const matchedPrevNode = prev.activeInstancePath
            ? findSheetNodeByInstancePath(nextSheetTree, prev.activeInstancePath)
            : undefined;
          const matchedByFile =
            !matchedPrevNode && prev.activeFile
              ? findSheetNodeByFile(nextSheetTree, prev.activeFile)
              : undefined;
          const resolvedInstancePath = keepNewerSheet
            ? prev.activeInstancePath
            : (matchedPrevNode?.instancePath ??
              matchedByFile?.instancePath ??
              (nextSheetTree.length > 0 ? nextSheetTree[0].instancePath : prev.activeInstancePath || '/'));
          const resolvedFile = keepNewerSheet
            ? prev.activeFile
            : (prev.activeFile ||
              matchedPrevNode?.file ||
              matchedByFile?.file ||
              nextSheetTree[0]?.file ||
              '');

          return {
            ready: adapter.ready,
            busy: false,
            status,
            outline,
            sheetTree: nextSheetTree,
            activeInstancePath: resolvedInstancePath,
            activeFile: resolvedFile,
            selectedIds: outline.filter((i) => i.selected).map((i) => i.id),
            propertyContext: keepNewerProps ? prev.propertyContext : propertyContext,
            appearance: keepNewerAppearance ? prev.appearance : appearance,
            markers: adapter.getMarkers(),
            canUndo: adapter.canUndo(),
            canRedo: adapter.canRedo(),
            dirty: adapter.isDirty(),
            pcb3dScene,
            lastViewportFocus: prev.lastViewportFocus ?? null,
          };
        });
      } catch {
        // Ignore transient boot cancellation errors
      }
    },
    [preferredTarget],
  );

  useEffect(() => {
    propVersionRef.current += 1;
    appearanceVersionRef.current += 1;
    hierarchyVersionRef.current += 1;
    sheetVersionRef.current += 1;

    if (!engine) {
      loadSeqRef.current += 1;
      setSnapshot(EMPTY_ENGINE_SNAPSHOT);
      return;
    }

    let cancelled = false;

    const unsubs: Array<() => void> = [];

    unsubs.push(
      engine.on('ready', ({ documentPath }) => {
        if (cancelled) return;
        setSnapshot((prev) => ({ ...prev, ready: true, busy: false, activeFile: documentPath }));
        void loadAll(engine);
      }),
    );
    unsubs.push(
      engine.on('busy', ({ busy }) => {
        if (!cancelled) setSnapshot((prev) => ({ ...prev, busy }));
      }),
    );
    unsubs.push(
      engine.on('sheetChanged', ({ instancePath, file }) => {
        if (cancelled) return;
        sheetVersionRef.current += 1;
        setSnapshot((prev) => ({ ...prev, activeInstancePath: instancePath, activeFile: file }));
      }),
    );
    unsubs.push(
      engine.on('hierarchyChanged', ({ roots }) => {
        if (cancelled) return;
        hierarchyVersionRef.current += 1;
        setSnapshot((prev) => ({ ...prev, sheetTree: roots }));
      }),
    );
    unsubs.push(
      engine.on('selectionChanged', ({ ids }) => {
        if (!cancelled) {
          setSnapshot((prev) => ({
            ...prev,
            selectedIds: ids,
            pcb3dScene: prev.pcb3dScene
              ? { ...prev.pcb3dScene, selectedIds: ids }
              : (engine.getPcb3dScene?.() ?? null),
          }));
        }
      }),
    );
    unsubs.push(
      engine.on('propertiesChanged', ({ context }) => {
        if (!cancelled) {
          propVersionRef.current += 1;
          setSnapshot((prev) => ({ ...prev, propertyContext: context }));
        }
      }),
    );
    unsubs.push(
      engine.on('appearanceChanged', ({ state }) => {
        if (!cancelled) {
          appearanceVersionRef.current += 1;
          setSnapshot((prev) => ({ ...prev, appearance: state }));
        }
      }),
    );
    unsubs.push(
      engine.on('statusChanged', (status) => {
        if (!cancelled) {
          setSnapshot((prev) => ({
            ...prev,
            status,
            pcb3dScene: prev.pcb3dScene
              ? {
                  ...prev.pcb3dScene,
                  gridVisible: status.gridVisible,
                  gridStepMm: status.gridStepMm,
                }
              : prev.pcb3dScene,
          }));
        }
      }),
    );
    unsubs.push(
      engine.on('toolChanged', () => {
        if (!cancelled) {
          setSnapshot((prev) => ({ ...prev, status: engine.getStatus() }));
        }
      }),
    );
    unsubs.push(
      engine.on('outlineChanged', ({ items }) => {
        if (!cancelled) {
          setSnapshot((prev) => ({
            ...prev,
            outline: items,
            selectedIds: items.filter((i) => i.selected).map((i) => i.id),
          }));
        }
      }),
    );
    unsubs.push(
      engine.on('markersChanged', ({ markers }) => {
        if (!cancelled) setSnapshot((prev) => ({ ...prev, markers }));
      }),
    );
    unsubs.push(
      engine.on('dirtyChanged', ({ dirty }) => {
        if (!cancelled) setSnapshot((prev) => ({ ...prev, dirty }));
      }),
    );
    unsubs.push(
      engine.on('historyChanged', ({ canUndo, canRedo }) => {
        if (!cancelled) setSnapshot((prev) => ({ ...prev, canUndo, canRedo }));
      }),
    );
    unsubs.push(
      engine.on('pcb3dSceneChanged', ({ scene }) => {
        if (!cancelled) setSnapshot((prev) => ({ ...prev, pcb3dScene: scene }));
      }),
    );
    unsubs.push(
      engine.on('viewportFocus', (payload) => {
        if (!cancelled) {
          setSnapshot((prev) => ({
            ...prev,
            lastViewportFocus: {
              ...payload,
              seq: (prev.lastViewportFocus?.seq ?? 0) + 1,
            },
          }));
        }
      }),
    );

    if (engine.ready) {
      void loadAll(engine);
    } else {
      setSnapshot({ ...EMPTY_ENGINE_SNAPSHOT, busy: true });
    }

    return () => {
      cancelled = true;
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }, [engine, loadAll]);

  const refresh = useCallback(
    async (targetOverride?: PropertyTargetKind) => {
      if (!engine || !engine.ready) return;
      await loadAll(engine, targetOverride);
    },
    [engine, loadAll],
  );

  return { snapshot, refresh };
}

export const PanelHeader: React.FC<{
  panelId: PanelId;
  title: string;
  titleId?: string;
  icon?: string;
  subtitle?: string;
  actions?: React.ReactNode;
}> = ({ panelId, title, titleId, icon, subtitle, actions }) => {
  const { t } = useI18n();
  const sideOf = useLayoutStore((s) => s.sideOf);
  const movePanel = useLayoutStore((s) => s.movePanel);
  const toggleSide = useLayoutStore((s) => s.toggleSide);
  const side = sideOf[panelId];
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, select, textarea, [data-no-drag]')) {
      return;
    }

    const headerEl = e.currentTarget;
    const panelEl = headerEl.closest('[data-panel]') as HTMLElement | null;
    if (!panelEl) return;

    e.preventDefault();
    dragCleanupRef.current?.();

    const activePointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const rect = panelEl.getBoundingClientRect();
    const lay = useLayoutStore.getState();
    const fallbackWidth = lay.sideOf[panelId] === 'left' ? lay.leftWidth : lay.rightWidth;
    const panelW = rect.width > 0 ? Math.round(rect.width) : fallbackWidth;
    const panelH = rect.height > 0 ? Math.round(rect.height) : 480;
    const rawOffsetX = rect.width > 0 ? startX - rect.left : Math.round(panelW / 2);
    const rawOffsetY = rect.height > 0 ? startY - rect.top : 20;
    const offsetX = Math.max(0, Math.min(panelW, rawOffsetX));
    const offsetY = Math.max(0, Math.min(Math.min(41, panelH), rawOffsetY));

    const hitTestDockZones = (clientX: number, clientY: number): DockSide | null => {
      if (typeof document === 'undefined') return null;
      for (const candidate of ['left', 'right'] as const) {
        const zone = document.querySelector(
          `[data-dock-drop-zone="${candidate}"]`,
        ) as HTMLElement | null;
        if (!zone) continue;
        const zr = zone.getBoundingClientRect();
        if (zr.width <= 0 || zr.height <= 0) continue;
        if (
          clientX >= zr.left &&
          clientX <= zr.right &&
          clientY >= zr.top &&
          clientY <= zr.bottom
        ) {
          return candidate;
        }
      }
      return null;
    };

    const applyFloatingFrame = (clientX: number, clientY: number) => {
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
      const frame = computeFloatingPanelFrame({
        clientX,
        clientY,
        offsetX,
        offsetY,
        panelSize: { width: panelW, height: panelH },
        viewportWidth: vw,
        viewportHeight: vh,
      });
      panelEl.style.setProperty('--panel-drag-left', `${frame.left}px`);
      panelEl.style.setProperty('--panel-drag-top', `${frame.top}px`);
      panelEl.style.setProperty('--panel-drag-width', `${frame.width}px`);
      panelEl.style.setProperty('--panel-drag-height', `${frame.height}px`);
    };

    let dragActive = false;
    let cleanedUp = false;

    const cleanup = (shouldEndStore: boolean) => {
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
        panelEl.removeAttribute('data-dragging');
        panelEl.style.removeProperty('--panel-drag-left');
        panelEl.style.removeProperty('--panel-drag-top');
        panelEl.style.removeProperty('--panel-drag-width');
        panelEl.style.removeProperty('--panel-drag-height');
        try {
          headerEl.releasePointerCapture?.(activePointerId);
        } catch {
          // ignore if capture was not acquired or already released
        }
        if (typeof document !== 'undefined') {
          document.body.classList.remove('is-dragging-layout');
        }
        if (shouldEndStore) {
          useLayoutStore.getState().endPanelDrag();
        }
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      if (!dragActive) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) {
          return;
        }
        dragActive = true;
        flushSync(() => {
          useLayoutStore.getState().startPanelDrag(panelId, { width: panelW, height: panelH });
        });
        if (typeof document !== 'undefined') {
          document.body.classList.add('is-dragging-layout');
        }
        panelEl.setAttribute('data-dragging', 'true');
        applyFloatingFrame(ev.clientX, ev.clientY);
        try {
          headerEl.setPointerCapture?.(activePointerId);
        } catch {
          // ignore unsupported/synthetic pointer capture errors
        }
      } else {
        applyFloatingFrame(ev.clientX, ev.clientY);
      }
      const hit = hitTestDockZones(ev.clientX, ev.clientY);
      useLayoutStore.getState().setDropHoverSide(hit);
    };

    const onPointerUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      const wasActive = dragActive;
      const targetSide = wasActive ? hitTestDockZones(ev.clientX, ev.clientY) : null;
      cleanup(true);
      if (wasActive && targetSide) {
        useLayoutStore.getState().dockPanel(panelId, targetSide);
      }
    };

    const onPointerCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      cleanup(true);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (!dragActive) return;
      if (ev.key === 'Escape' || ev.code === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        cleanup(true);
      }
    };

    const onWindowBlur = () => {
      cleanup(true);
    };

    dragCleanupRef.current = () => cleanup(true);
    if (typeof window !== 'undefined') {
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('blur', onWindowBlur);
    }
  };

  return (
    <header className="panel-head" onPointerDown={handlePointerDown}>
      <span className="panel-head-title">
        {icon && <Icon name={icon} />}
        <span id={titleId}>{title}</span>
      </span>
      {subtitle && <span className="panel-head-project" title={subtitle}>{subtitle}</span>}
      {actions}
      <span className="dock-actions">
        <button
          type="button"
          className="icon-button"
          data-move-panel={panelId}
          aria-label={t('rail.moveToOtherSide')}
          title={t('rail.moveToOtherSide')}
          onClick={() => movePanel(panelId)}
        >
          <Icon name={side === 'left' ? 'panelRight' : 'panelLeft'} />
        </button>
        <button
          type="button"
          className="icon-button"
          data-hide-panel={panelId}
          aria-label={t('rail.hidePanel')}
          title={t('rail.hidePanel')}
          onClick={() => toggleSide(side, false)}
        >
          <Icon name="close" />
        </button>
      </span>
    </header>
  );
};

export function useWorkspaceHelpers() {
  const tabs = useWorkspaceStore((s) => s.tabs);
  const activeTabId = useWorkspaceStore((s) => s.activeTabId);
  const engines = useWorkspaceStore((s) => s.engines);
  const projects = useWorkspaceStore((s) => s.projects);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId],
  );

  const activeEngine = useMemo(
    () => (activeTab ? engines.get(activeTab.id) ?? null : null),
    [activeTab, engines],
  );

  const activeProject = useMemo(
    () => (activeTab ? projects.get(activeTab.projectId) ?? null : null),
    [activeTab, projects],
  );

  return { tabs, activeTab, activeEngine, activeProject, projects, engines };
}

export async function enrichLibraryPayload(
  payload: KiCadLibraryPayload,
  resolver?: BaseLibraryResolver,
): Promise<KiCadLibraryPayload> {
  if (!resolver) return payload;
  let symbolData = payload.symbolData;
  let footprintData = payload.footprintData;

  const symKey = payload.symbolLibId || (!payload.footprintLibId ? payload.name : undefined);
  if (symKey) {
    if (resolver.resolveSymbolSexprWithTier) {
      const res = await resolver.resolveSymbolSexprWithTier(symKey);
      if (res && (res.tier === 'project' || res.tier === 'global' || !symbolData)) {
        symbolData = res.sexpr;
      }
    } else {
      const sexpr = await resolver.resolveSymbolSexpr(symKey);
      if (sexpr && !symbolData) {
        symbolData = sexpr;
      }
    }
  }

  const fpKey = payload.footprintLibId || (!payload.symbolLibId ? payload.name : undefined);
  if (fpKey) {
    if (resolver.resolveFootprintSexprWithTier) {
      const res = await resolver.resolveFootprintSexprWithTier(fpKey);
      if (res && (res.tier === 'project' || res.tier === 'global' || !footprintData)) {
        footprintData = res.sexpr;
      }
    } else {
      const sexpr = await resolver.resolveFootprintSexpr(fpKey);
      if (sexpr && !footprintData) {
        footprintData = sexpr;
      }
    }
  }

  if (symbolData === payload.symbolData && footprintData === payload.footprintData) {
    return payload;
  }
  return { ...payload, symbolData, footprintData };
}

export { defaultCommandRegistry };
