import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  EditorKind,
  EngineAdapter,
  HostConfig,
  KiCadLibraryPayload,
  PcbAlignMode,
  ProjectSnapshot,
  PropertyTargetKind,
  ViewportMode,
} from '@kicad-web-gui/protocol';
import {
  CommandRegistry,
  MAX_PANEL_WIDTH,
  MIN_PANEL_WIDTH,
  computeDockDropWidth,
  defaultCommandRegistry,
  findProjectChoices,
  useLayoutStore,
  useLocaleStore,
  useProfileStore,
  useTaskStore,
  useWorkspaceStore,
  type PanelId,
} from '@kicad-web-gui/core';
import { ActivityRail } from './ActivityRail';
import { AppearancePanel } from './AppearancePanel';
import { CommandPalette } from './CommandPalette';
import { Dialogs } from './Dialogs';
import { EditorStage } from './EditorStage';
import { ExplorerPanel } from './ExplorerPanel';
import { LibraryPanel } from './LibraryPanel';
import { MenuBar } from './MenuBar';
import { NetsPanel } from './NetsPanel';
import { PropertiesPanel } from './PropertiesPanel';
import { StatusBar } from './StatusBar';
import { TabBar } from './TabBar';
import {
  WorkbenchContext,
  useActiveEngineTracker,
  useI18n,
  useWorkspaceHelpers,
  type DialogState,
  type WorkbenchContextValue,
} from '../workbench-context';
import type {
  Pcb3dCameraPreset,
  Pcb3dToolMode,
  Pcb3dViewportHandle,
} from '../pcb3d';

export interface WorkbenchShellProps {
  hostConfig?: HostConfig;
  commandRegistry?: CommandRegistry;
}

export const WorkbenchShell: React.FC<WorkbenchShellProps> = ({
  hostConfig = {},
  commandRegistry = defaultCommandRegistry,
}) => {
  const { t } = useI18n();
  const { tabs, activeTab, activeEngine, activeProject, projects } = useWorkspaceHelpers();

  const leftOpen = useLayoutStore((s) => s.leftOpen);
  const rightOpen = useLayoutStore((s) => s.rightOpen);
  const leftWidth = useLayoutStore((s) => s.leftWidth);
  const rightWidth = useLayoutStore((s) => s.rightWidth);
  const sideOf = useLayoutStore((s) => s.sideOf);
  const activeLeftPanel = useLayoutStore((s) => s.activeLeftPanel);
  const activeRightPanel = useLayoutStore((s) => s.activeRightPanel);
  const draggingPanel = useLayoutStore((s) => s.draggingPanel);
  const dropHoverSide = useLayoutStore((s) => s.dropHoverSide);
  const toggleSide = useLayoutStore((s) => s.toggleSide);
  const openPanel = useLayoutStore((s) => s.openPanel);
  const setSideWidth = useLayoutStore((s) => s.setSideWidth);
  const workAreaRef = useRef<HTMLElement | null>(null);
  const [workAreaWidth, setWorkAreaWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );

  const openProject = useWorkspaceStore((s) => s.openProject);
  const openDocument = useWorkspaceStore((s) => s.openDocument);
  const closeTab = useWorkspaceStore((s) => s.closeTab);
  const closeProject = useWorkspaceStore((s) => s.closeProject);
  const saveTab = useWorkspaceStore((s) => s.saveTab);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);

  const [dialog, setDialog] = useState<DialogState>({ kind: 'none' });
  const [pendingPlacePart, setPendingPlacePart] = useState<KiCadLibraryPayload | null>(null);
  const [preferredPropertyTarget, setPreferredPropertyTarget] = useState<
    PropertyTargetKind | undefined
  >(undefined);
  const [previewFile, setPreviewFile] = useState<{
    projectId: string;
    path: string;
    name: string;
  } | null>(null);
  const [viewportModeByTab, setViewportModeByTab] = useState<Record<string, ViewportMode>>({});
  const [pcb3dToolMode, setPcb3dToolMode] = useState<Pcb3dToolMode>('select-move');
  const [snapToGrid, setSnapToGrid] = useState<boolean>(true);
  const [snapToPads, setSnapToPads] = useState<boolean>(true);
  const [pcb3dCameraPreset, setPcb3dCameraPreset] = useState<Pcb3dCameraPreset>('iso');
  const [pcb3dZoom, setPcb3dZoom] = useState<number>(1);
  const pcb3dHoverCoordsRef = useRef<{ x: number; y: number } | null>(null);
  const setPcb3dHoverCoords = useCallback((coords: { x: number; y: number } | null) => {
    pcb3dHoverCoordsRef.current = coords;
  }, []);
  const pcb3dViewportRef = useRef<Pcb3dViewportHandle | null>(null);

  const viewportMode: ViewportMode =
    activeTab?.kind === 'pcb' ? (viewportModeByTab[activeTab.id] ?? '2d') : '2d';

  const setViewportMode = useCallback(
    (mode: ViewportMode) => {
      if (!activeTab || activeTab.kind !== 'pcb') return;
      setViewportModeByTab((prev) => ({ ...prev, [activeTab.id]: mode }));
    },
    [activeTab],
  );

  const activeTabIdRef = useRef<string | null>(activeTab?.id ?? null);
  activeTabIdRef.current = activeTab?.id ?? null;
  const activeTabKindRef = useRef<EditorKind | null>(activeTab?.kind ?? null);
  activeTabKindRef.current = activeTab?.kind ?? null;
  const viewportModeRef = useRef<ViewportMode>(viewportMode);
  viewportModeRef.current = viewportMode;

  const closeDialog = useCallback(() => setDialog({ kind: 'none' }), []);

  // Clear pending part & file preview on active tab switch
  useEffect(() => {
    setPendingPlacePart(null);
    setPreferredPropertyTarget(undefined);
    setPreviewFile(null);
    setPcb3dToolMode('select-move');
    setPcb3dCameraPreset('iso');
    pcb3dHoverCoordsRef.current = null;
  }, [activeTab?.id]);

  const { snapshot: engineState, refresh: refreshEngineSnapshot } = useActiveEngineTracker(
    activeEngine,
    preferredPropertyTarget,
  );

  // Sync document.title
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const appName = hostConfig.appName || t('app.defaultName');
    if (activeTab && activeProject) {
      document.title = t('app.docTitle', {
        docName: activeTab.name,
        projectName: activeProject.descriptor.name,
        appName,
      });
    } else {
      document.title = t('app.workspaceTitle', { appName });
    }
  }, [activeTab, activeProject, hostConfig.appName, t]);

  // Track .work-area width for drop-zone sizing and splitter bounds
  useEffect(() => {
    const el = workAreaRef.current;
    const measure = () => {
      const w = el?.getBoundingClientRect().width;
      if (typeof w === 'number' && w > 0) {
        setWorkAreaWidth(Math.round(w));
      } else if (typeof window !== 'undefined') {
        setWorkAreaWidth(window.innerWidth);
      }
    };
    measure();
    let ro: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => measure());
      ro.observe(el);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', measure);
    }
    return () => {
      ro?.disconnect();
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', measure);
      }
    };
  }, []);

  // Responsive collapse/restore at 760px
  const savedDesktopPanelsRef = useRef<[boolean, boolean] | null>(null);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 760px)');
    const onChange = (e: MediaQueryListEvent) => {
      const lay = useLayoutStore.getState();
      if (e.matches) {
        savedDesktopPanelsRef.current = [lay.leftOpen, lay.rightOpen];
        if (lay.leftOpen) lay.toggleSide('left', false);
        if (lay.rightOpen) lay.toggleSide('right', false);
      } else {
        const [wasLeft, wasRight] = savedDesktopPanelsRef.current ?? [true, window.innerWidth > 980];
        savedDesktopPanelsRef.current = null;
        lay.toggleSide('left', wasLeft);
        lay.toggleSide('right', wasRight);
      }
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const openSnapshotWithChoice = useCallback(
    async (snapshot: ProjectSnapshot) => {
      const choices = findProjectChoices(snapshot.files);
      if (choices.length > 1 && !snapshot.ref.manifestPath) {
        setDialog({ kind: 'project-choice', snapshot, choices });
        return;
      }
      if (choices.length > 1 && snapshot.ref.manifestPath && !snapshot.files.has(snapshot.ref.manifestPath)) {
        setDialog({ kind: 'project-choice', snapshot, choices });
        return;
      }
      try {
        await openProject(snapshot);
        openPanel('files', true, 'files');
      } catch (err) {
        useTaskStore.getState().pushNotice(
          t('errors.openFailed', {
            reason: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
      }
    },
    [openProject, openPanel, t],
  );

  const requestCloseTab = useCallback(
    (tabId: string) => {
      const ws = useWorkspaceStore.getState();
      const tab = ws.tabs.find((item) => item.id === tabId);
      if (!tab) return;
      const isDirty = Boolean(ws.dirtyDocs[tabId] || ws.engines.get(tabId)?.isDirty());
      if (!isDirty) {
        ws.closeTab(tabId);
        return;
      }
      setDialog({
        kind: 'confirm-close',
        mode: 'tab',
        targetId: tabId,
        paths: [tab.path],
        onFinish: () => ws.closeTab(tabId),
      });
    },
    [],
  );

  const requestCloseProject = useCallback(
    (projectId: string) => {
      const ws = useWorkspaceStore.getState();
      const proj = ws.projects.get(projectId);
      if (!proj) return;
      const dirtyTabs = ws.tabs.filter(
        (tab) => tab.projectId === projectId && (ws.dirtyDocs[tab.id] || ws.engines.get(tab.id)?.isDirty()),
      );
      const vfsDirty = proj.vfs.isDirty();
      if (!vfsDirty && dirtyTabs.length === 0) {
        ws.closeProject(projectId);
        return;
      }
      const paths = [
        ...new Set([
          ...dirtyTabs.map((d) => d.path),
          ...proj.vfs.getPendingDeltas().map((d) => d.path),
        ]),
      ];
      setDialog({
        kind: 'confirm-close',
        mode: 'project',
        targetId: projectId,
        paths: paths.length > 0 ? paths : [proj.descriptor.manifestPath],
        onFinish: () => ws.closeProject(projectId),
      });
    },
    [],
  );

  const findRelatedDoc = useCallback(
    (kind: EditorKind) => {
      if (!activeProject) return undefined;
      return (
        activeProject.documents.find(
          (d) => d.kind === kind && activeProject.descriptor.rootDocuments.includes(d.path),
        ) ?? activeProject.documents.find((d) => d.kind === kind)
      );
    },
    [activeProject],
  );

  // Register CommandRegistry commands
  useEffect(() => {
    const getEngine = () => {
      const ws = useWorkspaceStore.getState();
      return ws.activeTabId ? ws.engines.get(ws.activeTabId) ?? null : null;
    };
    const getActiveTab = () => {
      const ws = useWorkspaceStore.getState();
      return ws.tabs.find((item) => item.id === ws.activeTabId) ?? null;
    };
    const getActiveProject = () => {
      const tab = getActiveTab();
      return tab ? useWorkspaceStore.getState().projects.get(tab.projectId) ?? null : null;
    };
    const waitForEngineReady = async (engine: EngineAdapter | null): Promise<EngineAdapter | null> => {
      if (!engine) return null;
      if (engine.ready) return engine;
      return new Promise<EngineAdapter>((resolve, reject) => {
        let settled = false;
        let unsubReady = () => {};
        let unsubFatal = () => {};
        const cleanup = () => {
          unsubReady();
          unsubFatal();
        };
        unsubReady = engine.on('ready', () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(engine);
        });
        unsubFatal = engine.on('fatalError', ({ message }) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(message || 'Engine failed to boot'));
        });
        if (engine.ready && !settled) {
          settled = true;
          cleanup();
          resolve(engine);
        }
      });
    };

    const unreg = commandRegistry.registerMany([
      {
        id: 'file.openProject',
        labelKey: 'commands.openProject',
        shortcut: 'Ctrl+Alt+O',
        category: 'File',
        run: () => setDialog({ kind: 'open-project' }),
      },
      {
        id: 'file.openFile',
        labelKey: 'commands.openFile',
        shortcut: 'Ctrl+O',
        category: 'File',
        run: () => {
          if (useWorkspaceStore.getState().projects.size === 0) {
            setDialog({ kind: 'open-project' });
          } else {
            setDialog({ kind: 'open-file' });
          }
        },
      },
      {
        id: 'file.save',
        labelKey: 'commands.save',
        shortcut: 'Ctrl+S',
        category: 'File',
        isEnabled: () => Boolean(getActiveTab()),
        run: async () => {
          const tab = getActiveTab();
          const proj = getActiveProject();
          if (!tab || !proj) return;
          try {
            const ok = await saveTab(tab.id);
            if (!ok) return;
            const provider = useWorkspaceStore
              .getState()
              .services?.workspaceProviders.find((p) => p.id === proj.ref.providerId);
            const msg = provider?.capabilities.canSaveInPlace
              ? t('notices.savedDisk')
              : t('notices.savedBrowser');
            useTaskStore.getState().pushNotice(msg, 'info');
          } catch (err) {
            useTaskStore.getState().pushNotice(
              t('errors.saveFailed', {
                reason: err instanceof Error ? err.message : String(err),
              }),
              'error',
            );
          }
        },
      },
      {
        id: 'file.exportZip',
        labelKey: 'commands.exportZip',
        category: 'File',
        isEnabled: () =>
          Boolean(getActiveProject() && useWorkspaceStore.getState().services?.archiveExporter),
        run: async () => {
          const proj = getActiveProject();
          const exporter = useWorkspaceStore.getState().services?.archiveExporter;
          if (!proj || !exporter || typeof document === 'undefined' || typeof URL === 'undefined') {
            return;
          }
          const bytes = exporter.exportZip(proj.vfs.snapshot());
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          const url = URL.createObjectURL(new Blob([copy], { type: 'application/zip' }));
          const a = document.createElement('a');
          const safeName = (proj.descriptor.name || 'kicad-project').replace(/[^\p{L}\p{N}._-]/gu, '_');
          a.download = safeName.toLowerCase().endsWith('.zip') ? safeName : `${safeName}.zip`;
          a.href = url;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
          useTaskStore.getState().pushNotice(t('notices.exportedZip'), 'info');
        },
      },
      {
        id: 'file.closeTab',
        labelKey: 'commands.closeTab',
        category: 'File',
        isEnabled: () => Boolean(getActiveTab()),
        run: () => {
          const tab = getActiveTab();
          if (tab) requestCloseTab(tab.id);
        },
      },
      {
        id: 'file.closeProject',
        labelKey: 'commands.closeProject',
        category: 'File',
        isEnabled: () => Boolean(getActiveProject()),
        run: () => {
          const proj = getActiveProject();
          if (proj) requestCloseProject(proj.id);
        },
      },
      {
        id: 'edit.undo',
        labelKey: 'commands.undo',
        shortcut: 'Ctrl+Z',
        category: 'Edit',
        isEnabled: () => Boolean(getEngine()?.canUndo()),
        run: async () => {
          await getEngine()?.undo();
        },
      },
      {
        id: 'edit.redo',
        labelKey: 'commands.redo',
        shortcut: 'Ctrl+Shift+Z',
        category: 'Edit',
        isEnabled: () => Boolean(getEngine()?.canRedo()),
        run: async () => {
          await getEngine()?.redo();
        },
      },
      {
        id: 'edit.rotate',
        labelKey: 'commands.rotate',
        shortcut: 'R',
        category: 'Edit',
        isEnabled: () => Boolean(getEngine()?.getOutline().some((i) => i.selected)),
        run: async () => {
          await getEngine()?.runAction('rotate');
        },
      },
      {
        id: 'edit.flip',
        labelKey: 'commands.flip',
        shortcut: 'F',
        category: 'Edit',
        isEnabled: () =>
          activeTabKindRef.current === 'pcb' &&
          Boolean(getEngine()?.getOutline().some((i) => i.selected)),
        run: async () => {
          await getEngine()?.runAction('flip');
        },
      },
      ...(
        [
          ['edit.alignLeft', 'commands.alignLeft', 'left', 2],
          ['edit.alignRight', 'commands.alignRight', 'right', 2],
          ['edit.alignTop', 'commands.alignTop', 'top', 2],
          ['edit.alignBottom', 'commands.alignBottom', 'bottom', 2],
          ['edit.alignCenterX', 'commands.alignCenterX', 'center-x', 2],
          ['edit.alignCenterY', 'commands.alignCenterY', 'center-y', 2],
          ['edit.distributeX', 'commands.distributeX', 'distribute-x', 3],
          ['edit.distributeY', 'commands.distributeY', 'distribute-y', 3],
        ] as Array<[string, string, PcbAlignMode, number]>
      ).map(([id, labelKey, mode, minCount]) => ({
        id,
        labelKey,
        category: 'Edit',
        isEnabled: () => {
          if (activeTabKindRef.current !== 'pcb') return false;
          const eng = getEngine();
          if (!eng?.alignFootprints) return false;
          return eng.getOutline().filter((i) => i.selected).length >= minCount;
        },
        run: async () => {
          const eng = getEngine();
          if (!eng?.alignFootprints) return;
          const ids = eng.getOutline().filter((i) => i.selected).map((i) => i.id);
          if (ids.length >= minCount) {
            await eng.alignFootprints({ ids, mode });
          }
        },
      })),
      {
        id: 'edit.delete',
        labelKey: 'commands.delete',
        shortcut: 'Del',
        category: 'Edit',
        isEnabled: () => Boolean(getEngine()?.getOutline().some((i) => i.selected)),
        run: async () => {
          await getEngine()?.runAction('delete');
        },
      },
      {
        id: 'view.panelFiles',
        labelKey: 'commands.panelFiles',
        category: 'View',
        isChecked: () => {
          const lay = useLayoutStore.getState();
          const side = lay.sideOf.files;
          return (side === 'left' ? lay.leftOpen : lay.rightOpen) &&
            (side === 'left' ? lay.activeLeftPanel : lay.activeRightPanel) === 'files';
        },
        run: () => openPanel('files', undefined, 'files'),
      },
      {
        id: 'view.panelLibrary',
        labelKey: 'commands.panelLibrary',
        category: 'View',
        isChecked: () => {
          const lay = useLayoutStore.getState();
          const side = lay.sideOf.library;
          return (side === 'left' ? lay.leftOpen : lay.rightOpen) &&
            (side === 'left' ? lay.activeLeftPanel : lay.activeRightPanel) === 'library';
        },
        run: () => openPanel('library'),
      },
      {
        id: 'view.panelProperties',
        labelKey: 'commands.panelProperties',
        category: 'View',
        isChecked: () => {
          const lay = useLayoutStore.getState();
          const side = lay.sideOf.properties;
          return (side === 'left' ? lay.leftOpen : lay.rightOpen) &&
            (side === 'left' ? lay.activeLeftPanel : lay.activeRightPanel) === 'properties';
        },
        run: () => openPanel('properties'),
      },
      {
        id: 'view.panelAppearance',
        labelKey: 'commands.panelAppearance',
        category: 'View',
        isChecked: () => {
          const lay = useLayoutStore.getState();
          const side = lay.sideOf.appearance;
          return (side === 'left' ? lay.leftOpen : lay.rightOpen) &&
            (side === 'left' ? lay.activeLeftPanel : lay.activeRightPanel) === 'appearance';
        },
        run: () => openPanel('appearance'),
      },
      {
        id: 'view.panelNets',
        labelKey: 'commands.panelNets',
        category: 'View',
        isChecked: () => {
          const lay = useLayoutStore.getState();
          const side = lay.sideOf.nets;
          return (side === 'left' ? lay.leftOpen : lay.rightOpen) &&
            (side === 'left' ? lay.activeLeftPanel : lay.activeRightPanel) === 'nets';
        },
        run: () => openPanel('nets'),
      },
      {
        id: 'view.toggleLeft',
        labelKey: 'commands.toggleLeftPanel',
        shortcut: 'Ctrl+B',
        category: 'View',
        isChecked: () => useLayoutStore.getState().leftOpen,
        run: () => toggleSide('left'),
      },
      {
        id: 'view.toggleRight',
        labelKey: 'commands.toggleRightPanel',
        shortcut: 'Ctrl+Alt+B',
        category: 'View',
        isChecked: () => useLayoutStore.getState().rightOpen,
        run: () => toggleSide('right'),
      },
      {
        id: 'view.toggleGrid',
        labelKey: 'commands.toggleGrid',
        shortcut: 'G',
        category: 'View',
        isEnabled: () => Boolean(getEngine()),
        isChecked: () => Boolean(getEngine()?.getStatus().gridVisible),
        run: () => {
          const eng = getEngine();
          const tab = getActiveTab();
          if (eng) {
            const nextVisible = !eng.getStatus().gridVisible;
            eng.setGrid(nextVisible);
            const profileState = useProfileStore.getState();
            if (profileState.loaded && tab) {
              profileState.updateEditorGrid(tab.kind, { visible: nextVisible });
            }
          }
        },
      },
      {
        id: 'view.gridOptions',
        labelKey: 'commands.gridOptions',
        category: 'View',
        isEnabled: () => Boolean(getEngine()),
        run: () => setDialog({ kind: 'grid-options' }),
      },
      {
        id: 'view.zoomIn',
        labelKey: 'commands.zoomIn',
        shortcut: '+',
        category: 'View',
        isEnabled: () => Boolean(getEngine()),
        run: () => {
          if (activeTabKindRef.current === 'pcb' && viewportModeRef.current === '3d') {
            pcb3dViewportRef.current?.zoomBy(1.25);
          } else {
            getEngine()?.zoomBy(1.25);
          }
        },
      },
      {
        id: 'view.zoomOut',
        labelKey: 'commands.zoomOut',
        shortcut: '−',
        category: 'View',
        isEnabled: () => Boolean(getEngine()),
        run: () => {
          if (activeTabKindRef.current === 'pcb' && viewportModeRef.current === '3d') {
            pcb3dViewportRef.current?.zoomBy(0.8);
          } else {
            getEngine()?.zoomBy(0.8);
          }
        },
      },
      {
        id: 'view.zoomFit',
        labelKey: 'commands.zoomFit',
        shortcut: 'Home',
        category: 'View',
        isEnabled: () => Boolean(getEngine()),
        run: () => {
          if (activeTabKindRef.current === 'pcb' && viewportModeRef.current === '3d') {
            setPcb3dCameraPreset('fit');
            pcb3dViewportRef.current?.zoomFit();
          } else {
            getEngine()?.zoomFit();
          }
        },
      },
      {
        id: 'view.toggle3d',
        labelKey: 'commands.toggle3d',
        shortcut: 'Alt+3',
        category: 'View',
        isEnabled: () => activeTabKindRef.current === 'pcb',
        isChecked: () => activeTabKindRef.current === 'pcb' && viewportModeRef.current === '3d',
        run: () => {
          const tabId = activeTabIdRef.current;
          if (!tabId || activeTabKindRef.current !== 'pcb') return;
          setViewportModeByTab((prev) => {
            const cur = prev[tabId] ?? '2d';
            return { ...prev, [tabId]: cur === '3d' ? '2d' : '3d' };
          });
        },
      },
      {
        id: 'place.symbol',
        labelKey: 'commands.placeSymbol',
        shortcut: 'A',
        category: 'Place',
        isEnabled: () => Boolean(getEngine()),
        run: async () => {
          await getEngine()?.setTool('place');
        },
      },
      {
        id: 'place.footprint',
        labelKey: 'commands.placeFootprint',
        shortcut: 'A',
        category: 'Place',
        isEnabled: () => Boolean(getEngine()),
        run: async () => {
          await getEngine()?.setTool('place');
        },
      },
      {
        id: 'place.pin',
        labelKey: 'commands.placePin',
        shortcut: 'A',
        category: 'Place',
        isEnabled: () => Boolean(getEngine()),
        run: async () => {
          await getEngine()?.setTool('place');
        },
      },
      {
        id: 'place.pad',
        labelKey: 'commands.placePad',
        shortcut: 'A',
        category: 'Place',
        isEnabled: () => Boolean(getEngine()),
        run: async () => {
          await getEngine()?.setTool('place');
        },
      },
      {
        id: 'place.item',
        labelKey: 'commands.placeItem',
        shortcut: 'A',
        category: 'Place',
        isEnabled: () => Boolean(getEngine()),
        run: async () => {
          await getEngine()?.setTool('place');
        },
      },
      {
        id: 'place.wire',
        labelKey: 'commands.drawWire',
        shortcut: 'W',
        category: 'Place',
        isEnabled: () => getActiveTab()?.kind === 'sch',
        run: async () => {
          await getEngine()?.setTool('line');
        },
      },
      {
        id: 'route.track',
        labelKey: 'commands.routeTrack',
        shortcut: 'X',
        category: 'Route',
        isEnabled: () => getActiveTab()?.kind === 'pcb',
        run: async () => {
          await getEngine()?.setTool('line');
        },
      },
      {
        id: 'route.via',
        labelKey: 'commands.placeVia',
        shortcut: 'V',
        category: 'Route',
        isEnabled: () => getActiveTab()?.kind === 'pcb',
        run: async () => {
          await getEngine()?.setTool('via');
        },
      },
      {
        id: 'inspect.measure',
        labelKey: 'commands.measureDistance',
        shortcut: 'M',
        category: 'Inspect',
        isEnabled: () => Boolean(getEngine()),
        run: async () => {
          await getEngine()?.setTool('measure');
        },
      },
      {
        id: 'inspect.properties',
        labelKey: 'commands.inspectProperties',
        category: 'Inspect',
        isEnabled: () => Boolean(getEngine()),
        run: async () => {
          setPreferredPropertyTarget('selection');
          openPanel('properties', true);
          await refreshEngineSnapshot('selection');
        },
      },
      {
        id: 'inspect.erc',
        labelKey: 'commands.runErc',
        category: 'Inspect',
        isEnabled: () => getActiveTab()?.kind === 'sch',
        run: async () => {
          await getEngine()?.runERC();
          openPanel('nets', true);
        },
      },
      {
        id: 'inspect.drc',
        labelKey: 'commands.runDrc',
        category: 'Inspect',
        isEnabled: () => getActiveTab()?.kind === 'pcb',
        run: async () => {
          await getEngine()?.runDRC();
          openPanel('nets', true);
        },
      },
      {
        id: 'tools.gotoBoard',
        labelKey: 'commands.gotoBoard',
        category: 'Tools',
        isEnabled: () => Boolean(findRelatedDoc('pcb')),
        run: async () => {
          const doc = findRelatedDoc('pcb');
          if (doc) await openDocument(doc);
        },
      },
      {
        id: 'tools.gotoSch',
        labelKey: 'commands.gotoSch',
        category: 'Tools',
        isEnabled: () => Boolean(findRelatedDoc('sch')),
        run: async () => {
          const doc = findRelatedDoc('sch');
          if (doc) await openDocument(doc);
        },
      },
      {
        id: 'tools.gotoSym',
        labelKey: 'commands.gotoSym',
        category: 'Tools',
        isEnabled: () => Boolean(findRelatedDoc('sym')),
        run: async () => {
          const doc = findRelatedDoc('sym');
          if (doc) await openDocument(doc);
        },
      },
      {
        id: 'tools.gotoFp',
        labelKey: 'commands.gotoFp',
        category: 'Tools',
        isEnabled: () => Boolean(findRelatedDoc('fp')),
        run: async () => {
          const doc = findRelatedDoc('fp');
          if (doc) await openDocument(doc);
        },
      },
      {
        id: 'tools.crossProbe',
        labelKey: 'commands.crossProbe',
        category: 'Tools',
        isEnabled: () => {
          const k = activeTabKindRef.current;
          return (
            (k === 'pcb' || k === 'sch') &&
            Boolean(getEngine()?.getOutline().some((i) => i.selected))
          );
        },
        run: async () => {
          const eng = getEngine();
          if (!eng) return;
          const ids = eng.getOutline().filter((i) => i.selected).map((i) => i.id);
          if (ids.length > 0) {
            await eng.crossProbeToCounterpart(ids);
          }
        },
      },
      {
        id: 'tools.updatePcbFromSch',
        labelKey: 'commands.updatePcbFromSch',
        shortcut: 'F8',
        category: 'Tools',
        isEnabled: () => Boolean(findRelatedDoc('sch') && findRelatedDoc('pcb')),
        run: async () => {
          try {
            const schDoc = findRelatedDoc('sch');
            const pcbDoc = findRelatedDoc('pcb');
            if (!schDoc || !pcbDoc) {
              useTaskStore.getState().pushNotice(t('notices.updatePcbMissingDocs'), 'error');
              return;
            }

            const rawSchEngine = await openDocument(schDoc);
            const schEngine = await waitForEngineReady(rawSchEngine);
            if (!schEngine || !schEngine.ready) {
              throw new Error('Schematic engine is not ready');
            }

            const netlist = await schEngine.exportNetlist?.();
            if (!netlist || !netlist.trim()) {
              useTaskStore
                .getState()
                .pushNotice(t('notices.updatePcbFailed', { reason: 'Empty schematic netlist' }), 'error');
              return;
            }

            const rawPcbEngine = await openDocument(pcbDoc);
            const pcbEngine = await waitForEngineReady(rawPcbEngine);
            if (!pcbEngine || !pcbEngine.ready) {
              throw new Error('PCB engine is not ready');
            }

            const pcbWithUpdater = pcbEngine as EngineAdapter & {
              updateFromNetlist?: (
                netlistSexpr: string,
              ) => Promise<{ ok: boolean; summary?: string; warnings?: string[] }>;
            };
            if (typeof pcbWithUpdater.updateFromNetlist !== 'function') {
              useTaskStore.getState().pushNotice(t('notices.updatePcbUnsupported'), 'error');
              return;
            }

            const res = await pcbWithUpdater.updateFromNetlist(netlist);
            const warnSuffix = res.warnings?.length
              ? ` (${res.warnings.slice(0, 2).join('; ')})`
              : '';
            if (res.ok) {
              useTaskStore.getState().pushNotice(
                t('notices.updatePcbSuccess', { summary: (res.summary || 'OK') + warnSuffix }),
                'info',
              );
            } else {
              useTaskStore.getState().pushNotice(
                t('notices.updatePcbFailed', { reason: (res.summary || 'Unknown error') + warnSuffix }),
                'error',
              );
            }
          } catch (err) {
            useTaskStore.getState().pushNotice(
              t('notices.updatePcbFailed', {
                reason: err instanceof Error ? err.message : String(err),
              }),
              'error',
            );
          }
        },
      },
      {
        id: 'tools.commandPalette',
        labelKey: 'commands.commandPalette',
        shortcut: 'Ctrl+K',
        category: 'Tools',
        run: () => setDialog({ kind: 'command-palette' }),
      },
      {
        id: 'settings.preferences',
        labelKey: 'commands.preferences',
        shortcut: 'Ctrl+,',
        category: 'Settings',
        run: () => setDialog({ kind: 'preferences' }),
      },
      {
        id: 'settings.manageLibraries',
        labelKey: 'commands.manageLibraries',
        category: 'Settings',
        run: () => setDialog({ kind: 'library-manager' }),
      },
      {
        id: 'settings.switchLocale',
        labelKey: 'commands.switchLocale',
        category: 'Settings',
        run: () => useLocaleStore.getState().toggleLocale(),
      },
      {
        id: 'help.shortcuts',
        labelKey: 'commands.shortcuts',
        shortcut: 'F1',
        category: 'Help',
        run: () => setDialog({ kind: 'shortcuts' }),
      },
    ]);

    return unreg;
  }, [
    commandRegistry,
    findRelatedDoc,
    openDocument,
    openPanel,
    refreshEngineSnapshot,
    requestCloseProject,
    requestCloseTab,
    saveTab,
    t,
    toggleSide,
  ]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (dialog.kind !== 'none') return;
      const target = e.target as HTMLElement | null;
      const isInput = Boolean(target?.matches?.('input, textarea, select'));
      const mod = e.ctrlKey || e.metaKey;

      if (mod && e.code === 'KeyS') {
        e.preventDefault();
        if (isInput && target) target.blur();
        void commandRegistry.execute('file.save');
        return;
      }

      if (isInput) return;

      if (mod) {
        if (e.key === 'PageUp' || e.key === 'PageDown') {
          e.preventDefault();
          const ws = useWorkspaceStore.getState();
          if (ws.tabs.length > 0) {
            const idx = ws.tabs.findIndex((item) => item.id === ws.activeTabId);
            const offset = e.key === 'PageDown' ? 1 : -1;
            const next = ws.tabs[(Math.max(0, idx) + offset + ws.tabs.length) % ws.tabs.length];
            if (next) setActiveTab(next.id);
          }
          return;
        }
        const map: Record<string, string> = {
          KeyO: e.altKey ? 'file.openProject' : 'file.openFile',
          KeyK: 'tools.commandPalette',
          KeyB: e.altKey ? 'view.toggleRight' : 'view.toggleLeft',
          KeyZ: e.shiftKey ? 'edit.redo' : 'edit.undo',
          KeyY: 'edit.redo',
          Comma: 'settings.preferences',
        };
        const cmdId = map[e.code];
        if (cmdId) {
          e.preventDefault();
          void commandRegistry.execute(cmdId);
        }
        return;
      }

      if (e.altKey && !mod && (e.code === 'Digit3' || e.code === 'Numpad3' || e.key === '3')) {
        if (activeTab?.kind === 'pcb') {
          e.preventDefault();
          void commandRegistry.execute('view.toggle3d');
        }
        return;
      }

      if (e.altKey) return;

      const simpleMap: Record<string, string> = {
        Home: 'view.zoomFit',
        Delete: 'edit.delete',
        F1: 'help.shortcuts',
        F8: 'tools.updatePcbFromSch',
        KeyR: 'edit.rotate',
        KeyF: 'edit.flip',
        KeyG: 'view.toggleGrid',
        Minus: 'view.zoomOut',
        Equal: 'view.zoomIn',
        NumpadAdd: 'view.zoomIn',
        NumpadSubtract: 'view.zoomOut',
      };
      const simpleCmd = simpleMap[e.code];
      if (simpleCmd) {
        e.preventDefault();
        void commandRegistry.execute(simpleCmd);
        return;
      }

      const eng = activeEngine;
      if (!eng) return;
      if (e.code === 'Escape') {
        e.preventDefault();
        setPendingPlacePart(null);
        setPcb3dToolMode('select-move');
        void eng.cancelTool();
      } else if (e.code === 'KeyH') {
        e.preventDefault();
        setPendingPlacePart(null);
        void eng.setTool('pan');
      } else if (e.code === 'KeyM') {
        e.preventDefault();
        setPendingPlacePart(null);
        void eng.setTool('measure');
      } else if (e.code === 'KeyA') {
        e.preventDefault();
        void eng.setTool('place');
      } else if (e.code === 'KeyX' && activeTab?.kind === 'pcb') {
        e.preventDefault();
        setPendingPlacePart(null);
        void eng.setTool('line');
      } else if (e.code === 'KeyW' && activeTab?.kind === 'sch') {
        e.preventDefault();
        setPendingPlacePart(null);
        void eng.setTool('line');
      } else if (e.code === 'KeyV' && activeTab?.kind === 'pcb') {
        e.preventDefault();
        setPendingPlacePart(null);
        void eng.setTool('via');
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [dialog.kind, commandRegistry, activeEngine, activeTab?.kind, setActiveTab]);

  const contextValue = useMemo<WorkbenchContextValue>(
    () => ({
      hostConfig,
      commands: commandRegistry,
      dialog,
      setDialog,
      closeDialog,
      pendingPlacePart,
      setPendingPlacePart,
      preferredPropertyTarget,
      setPreferredPropertyTarget,
      activeTab,
      activeEngine,
      engineState,
      refreshEngineSnapshot,
      openSnapshotWithChoice,
      requestCloseTab,
      requestCloseProject,
      viewportMode,
      setViewportMode,
      pcb3dToolMode,
      setPcb3dToolMode,
      snapToGrid,
      setSnapToGrid,
      snapToPads,
      setSnapToPads,
      pcb3dCameraPreset,
      setPcb3dCameraPreset,
      pcb3dZoom,
      setPcb3dZoom,
      pcb3dViewportRef,
      pcb3dHoverCoords: null,
      setPcb3dHoverCoords,
    }),
    [
      hostConfig,
      commandRegistry,
      dialog,
      closeDialog,
      pendingPlacePart,
      preferredPropertyTarget,
      activeTab,
      activeEngine,
      engineState,
      refreshEngineSnapshot,
      openSnapshotWithChoice,
      requestCloseTab,
      requestCloseProject,
      viewportMode,
      setViewportMode,
      pcb3dToolMode,
      snapToGrid,
      snapToPads,
      pcb3dCameraPreset,
      pcb3dZoom,
      setPcb3dHoverCoords,
    ],
  );

  const renderPanel = (panelId: PanelId | null, isOpen: boolean) => {
    if (!isOpen || !panelId) return null;
    switch (panelId) {
      case 'files':
        return (
          <ExplorerPanel
            previewFile={previewFile}
            onPreviewFile={(file) => setPreviewFile(file)}
          />
        );
      case 'library':
        return <LibraryPanel />;
      case 'properties':
        return <PropertiesPanel />;
      case 'appearance':
        return <AppearancePanel />;
      case 'nets':
        return <NetsPanel />;
      default:
        return null;
    }
  };

  const leftActive = sideOf[activeLeftPanel ?? 'files'] === 'left' ? activeLeftPanel : null;
  const rightActive = sideOf[activeRightPanel ?? 'properties'] === 'right' ? activeRightPanel : null;
  const isLeftVisible = Boolean(leftOpen && leftActive);
  const isRightVisible = Boolean(rightOpen && rightActive);

  const startResize = useCallback(
    (side: 'left' | 'right', e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const target = e.currentTarget;
      const startX = e.clientX;
      const lay = useLayoutStore.getState();
      const startW = side === 'left' ? lay.leftWidth : lay.rightWidth;
      const measuredAreaW = workAreaRef.current?.getBoundingClientRect().width;
      const areaW =
        typeof measuredAreaW === 'number' && measuredAreaW > 0 ? measuredAreaW : workAreaWidth;
      const curRailW = areaW <= 760 ? 40 : areaW <= 900 ? 42 : 48;
      const otherLeftActive =
        lay.sideOf[lay.activeLeftPanel ?? 'files'] === 'left' ? lay.activeLeftPanel : null;
      const otherRightActive =
        lay.sideOf[lay.activeRightPanel ?? 'properties'] === 'right'
          ? lay.activeRightPanel
          : null;
      const otherVisibleWidth =
        side === 'left'
          ? lay.rightOpen && otherRightActive
            ? lay.rightWidth
            : 0
          : lay.leftOpen && otherLeftActive
            ? lay.leftWidth
            : 0;
      const maxAllowed =
        areaW > 0
          ? Math.max(
              MIN_PANEL_WIDTH,
              Math.min(MAX_PANEL_WIDTH, Math.floor(areaW - otherVisibleWidth - curRailW - 220)),
            )
          : MAX_PANEL_WIDTH;

      try {
        target.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic pointer events in test environments
      }
      document.body.classList.add('is-dragging-layout');

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const rawNext = side === 'left' ? startW + dx : startW - dx;
        const next = Math.max(MIN_PANEL_WIDTH, Math.min(maxAllowed, Math.round(rawNext)));
        setSideWidth(side, next);
      };
      const onUp = () => {
        document.body.classList.remove('is-dragging-layout');
        try {
          target.releasePointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        target.removeEventListener('pointermove', onMove);
        target.removeEventListener('pointerup', onUp);
        target.removeEventListener('pointercancel', onUp);
      };
      target.addEventListener('pointermove', onMove);
      target.addEventListener('pointerup', onUp);
      target.addEventListener('pointercancel', onUp);
    },
    [setSideWidth, workAreaWidth],
  );

  void tabs;
  void projects;

  const compactLayout = workAreaWidth <= 760;
  const railWidth = workAreaWidth <= 760 ? 40 : workAreaWidth <= 900 ? 42 : 48;
  const leftDropWidth = computeDockDropWidth({
    side: 'left',
    leftWidth,
    rightWidth,
    workAreaWidth,
    railWidth,
    compact: compactLayout,
  });
  const rightDropWidth = computeDockDropWidth({
    side: 'right',
    leftWidth,
    rightWidth,
    workAreaWidth,
    railWidth,
    compact: compactLayout,
  });

  const workAreaStyle = {
    '--left': isLeftVisible ? `${leftWidth}px` : '0px',
    '--right': isRightVisible ? `${rightWidth}px` : '0px',
  } as React.CSSProperties;

  return (
    <WorkbenchContext.Provider value={contextValue}>
      <div
        id="app"
        className={`workbench-root${!isLeftVisible ? ' left-off' : ''}${!isRightVisible ? ' right-off' : ''}`}
      >
        <MenuBar />

        <main ref={workAreaRef} className="work-area" style={workAreaStyle}>
          <ActivityRail />

          {renderPanel(leftActive, isLeftVisible)}

          {isLeftVisible && (
            <div
              className="panel-splitter panel-splitter-left"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize left panel"
              onPointerDown={(e) => startResize('left', e)}
              onDoubleClick={() => setSideWidth('left', 272)}
            />
          )}

          <section className="editor" aria-label={t('stage.editorArea')}>
            <TabBar />
            <EditorStage
              previewFile={previewFile}
              onClearPreview={() => setPreviewFile(null)}
            />
          </section>

          {isRightVisible && (
            <div
              className="panel-splitter panel-splitter-right"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize right panel"
              onPointerDown={(e) => startResize('right', e)}
              onDoubleClick={() => setSideWidth('right', 292)}
            />
          )}

          {renderPanel(rightActive, isRightVisible)}

          {draggingPanel && (
            <>
              <div
                className={`dock-drop-zone dock-drop-left${dropHoverSide === 'left' ? ' active' : ''}`}
                data-dock-drop-zone="left"
                style={{ width: `${leftDropWidth}px` }}
              />
              <div
                className={`dock-drop-zone dock-drop-right${dropHoverSide === 'right' ? ' active' : ''}`}
                data-dock-drop-zone="right"
                style={{ width: `${rightDropWidth}px` }}
              />
            </>
          )}
        </main>

        <StatusBar />
        <CommandPalette />
        <Dialogs />
      </div>
    </WorkbenchContext.Provider>
  );
};
