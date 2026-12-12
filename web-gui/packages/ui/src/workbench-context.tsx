import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type {
  AppearanceState,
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
  createTranslator,
  defaultCommandRegistry,
  formatNumber as coreFormatNumber,
  useLayoutStore,
  useLocaleStore,
  useWorkspaceStore,
  type Locale,
  type PanelId,
  type Translator,
} from '@kicad-web-gui/core';
import { Icon } from './components/Icons';

export type DialogState =
  | { kind: 'none' }
  | { kind: 'open-project' }
  | { kind: 'open-file' }
  | { kind: 'command-palette' }
  | { kind: 'grid-options' }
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

  return (
    <header className="panel-head">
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

export { defaultCommandRegistry };
