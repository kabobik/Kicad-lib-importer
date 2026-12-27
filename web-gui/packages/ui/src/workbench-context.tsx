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
  ProjectSnapshot,
  PropertyContext,
  PropertyTargetKind,
  SheetTreeNode,
} from '@kicad-web-gui/protocol';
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

  const loadAll = useCallback(
    async (adapter: EngineAdapter, targetOverride?: PropertyTargetKind) => {
      try {
        const [sheetTree, propertyContext, appearance] = await Promise.all([
          adapter.getSheetTree().catch(() => [] as SheetTreeNode[]),
          adapter.getProperties(targetOverride ?? preferredTarget).catch(() => null),
          adapter.getAppearance().catch(() => null),
        ]);
        const outline = adapter.getOutline();
        const status = adapter.getStatus();
        setSnapshot((prev) => {
          const matchedPrevNode = prev.activeInstancePath
            ? findSheetNodeByInstancePath(sheetTree, prev.activeInstancePath)
            : undefined;
          const matchedByFile =
            !matchedPrevNode && prev.activeFile
              ? findSheetNodeByFile(sheetTree, prev.activeFile)
              : undefined;
          const resolvedInstancePath =
            matchedPrevNode?.instancePath ??
            matchedByFile?.instancePath ??
            (sheetTree.length > 0 ? sheetTree[0].instancePath : prev.activeInstancePath || '/');
          const resolvedFile =
            prev.activeFile ||
            matchedPrevNode?.file ||
            matchedByFile?.file ||
            sheetTree[0]?.file ||
            '';

          return {
            ready: adapter.ready,
            busy: false,
            status,
            outline,
            sheetTree,
            activeInstancePath: resolvedInstancePath,
            activeFile: resolvedFile,
            selectedIds: outline.filter((i) => i.selected).map((i) => i.id),
            propertyContext,
            appearance,
            markers: adapter.getMarkers(),
            canUndo: adapter.canUndo(),
            canRedo: adapter.canRedo(),
            dirty: adapter.isDirty(),
          };
        });
      } catch {
        // Ignore transient boot cancellation errors
      }
    },
    [preferredTarget],
  );

  useEffect(() => {
    if (!engine) {
      setSnapshot(EMPTY_ENGINE_SNAPSHOT);
      return;
    }

    let cancelled = false;

    if (engine.ready) {
      void loadAll(engine);
    } else {
      setSnapshot({ ...EMPTY_ENGINE_SNAPSHOT, busy: true });
    }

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
        setSnapshot((prev) => ({ ...prev, activeInstancePath: instancePath, activeFile: file }));
      }),
    );
    unsubs.push(
      engine.on('hierarchyChanged', ({ roots }) => {
        if (!cancelled) setSnapshot((prev) => ({ ...prev, sheetTree: roots }));
      }),
    );
    unsubs.push(
      engine.on('selectionChanged', ({ ids }) => {
        if (!cancelled) setSnapshot((prev) => ({ ...prev, selectedIds: ids }));
      }),
    );
    unsubs.push(
      engine.on('propertiesChanged', ({ context }) => {
        if (!cancelled) setSnapshot((prev) => ({ ...prev, propertyContext: context }));
      }),
    );
    unsubs.push(
      engine.on('appearanceChanged', ({ state }) => {
        if (!cancelled) setSnapshot((prev) => ({ ...prev, appearance: state }));
      }),
    );
    unsubs.push(
      engine.on('statusChanged', (status) => {
        if (!cancelled) setSnapshot((prev) => ({ ...prev, status }));
      }),
    );
    unsubs.push(
      engine.on('toolChanged', ({ tool }) => {
        if (cancelled) return;
        const nextStatus = engine.getStatus();
        setSnapshot((prev) => ({ ...prev, status: nextStatus }));
        const hasSelection = engine.getOutline().some((item) => item.selected);
        const isEditingTool = tool !== 'select' && tool !== 'pan';
        const targetHint: PropertyTargetKind | undefined =
          isEditingTool && !hasSelection
            ? 'tool'
            : preferredTarget === 'tool'
              ? undefined
              : preferredTarget;
        void engine
          .getProperties(targetHint)
          .then((context) => {
            if (cancelled) return;
            setSnapshot((prev) => {
              if (isEditingTool && !hasSelection) {
                return { ...prev, propertyContext: context };
              }
              if (!isEditingTool && prev.propertyContext?.target === 'tool') {
                return { ...prev, propertyContext: context };
              }
              return prev;
            });
          })
          .catch(() => {
            // Ignore transient property refresh errors
          });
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
