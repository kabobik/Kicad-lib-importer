import { create } from 'zustand';

export type PanelId = 'files' | 'library' | 'appearance' | 'nets' | 'properties';
export type DockSide = 'left' | 'right';
export type ExplorerMode = 'files' | 'search';

const PANEL_ORDER: readonly PanelId[] = [
  'files',
  'library',
  'appearance',
  'nets',
  'properties',
];

const LAYOUT_STORAGE_KEY = 'kicad-web-gui.layout.v1';
export const DEFAULT_LEFT_WIDTH = 272;
export const DEFAULT_RIGHT_WIDTH = 292;
export const MIN_PANEL_WIDTH = 180;
export const MAX_PANEL_WIDTH = 640;

export function clampPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_LEFT_WIDTH;
  return Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(width)));
}

export interface PanelDragSize {
  width: number;
  height: number;
}

export interface FloatingPanelFrame {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function computeFloatingPanelFrame(params: {
  clientX: number;
  clientY: number;
  offsetX: number;
  offsetY: number;
  panelSize: PanelDragSize;
  viewportWidth: number;
  viewportHeight: number;
}): FloatingPanelFrame {
  const vw =
    Number.isFinite(params.viewportWidth) && params.viewportWidth > 0
      ? Math.round(params.viewportWidth)
      : 1280;
  const vh =
    Number.isFinite(params.viewportHeight) && params.viewportHeight > 0
      ? Math.round(params.viewportHeight)
      : 720;

  const maxVwWidth = Math.max(120, vw - 16);
  const minWidth = Math.min(MIN_PANEL_WIDTH, maxVwWidth);
  const rawWidth =
    Number.isFinite(params.panelSize.width) && params.panelSize.width > 0
      ? Math.round(params.panelSize.width)
      : DEFAULT_LEFT_WIDTH;
  const width = Math.max(minWidth, Math.min(maxVwWidth, rawWidth));

  const maxVwHeight = Math.max(120, vh - 16);
  const minHeight = Math.min(120, maxVwHeight);
  const rawHeight =
    Number.isFinite(params.panelSize.height) && params.panelSize.height > 0
      ? Math.round(params.panelSize.height)
      : 400;
  const height = Math.max(minHeight, Math.min(maxVwHeight, rawHeight));

  const clientX = Number.isFinite(params.clientX) ? params.clientX : 8;
  const clientY = Number.isFinite(params.clientY) ? params.clientY : 8;
  const offsetX = Number.isFinite(params.offsetX) ? params.offsetX : 0;
  const offsetY = Number.isFinite(params.offsetY) ? params.offsetY : 0;

  const maxLeft = Math.max(8, vw - width - 8);
  const maxTop = Math.max(8, vh - 48);
  const left = Math.round(Math.max(8, Math.min(maxLeft, clientX - offsetX)));
  const top = Math.round(Math.max(8, Math.min(maxTop, clientY - offsetY)));

  return { left, top, width, height };
}

export function computeDockDropWidth(params: {
  side: DockSide;
  leftWidth: number;
  rightWidth: number;
  workAreaWidth: number;
  railWidth: number;
  compact: boolean;
}): number {
  const rawTarget = params.side === 'left' ? params.leftWidth : params.rightWidth;
  const target = clampPanelWidth(rawTarget);
  if (!Number.isFinite(params.workAreaWidth) || params.workAreaWidth <= 0) {
    return target;
  }
  const railW =
    Number.isFinite(params.railWidth) && params.railWidth >= 0 ? params.railWidth : 48;
  if (params.compact) {
    return Math.min(248, Math.max(MIN_PANEL_WIDTH, Math.round(params.workAreaWidth - railW - 12)));
  }
  const maxAvailable = Math.max(
    MIN_PANEL_WIDTH,
    Math.round(params.workAreaWidth - railW - 120),
  );
  return Math.max(MIN_PANEL_WIDTH, Math.min(target, maxAvailable));
}

interface PersistedLayout {
  leftOpen?: boolean;
  rightOpen?: boolean;
  sideOf?: Partial<Record<PanelId, DockSide>>;
  activeLeftPanel?: PanelId | null;
  activeRightPanel?: PanelId | null;
  leftWidth?: number;
  rightWidth?: number;
}

function loadPersistedLayout(): PersistedLayout | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedLayout;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function savePersistedLayout(state: Pick<
  LayoutState,
  'leftOpen' | 'rightOpen' | 'sideOf' | 'activeLeftPanel' | 'activeRightPanel' | 'leftWidth' | 'rightWidth'
>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(
      LAYOUT_STORAGE_KEY,
      JSON.stringify({
        leftOpen: state.leftOpen,
        rightOpen: state.rightOpen,
        sideOf: state.sideOf,
        activeLeftPanel: state.activeLeftPanel,
        activeRightPanel: state.activeRightPanel,
        leftWidth: state.leftWidth,
        rightWidth: state.rightWidth,
      }),
    );
  } catch {
    // ignore storage quota or private-mode errors
  }
}

function isCompactViewport(): boolean {
  return typeof globalThis.innerWidth === 'number' && globalThis.innerWidth <= 760;
}

function initialLeftOpen(): boolean {
  if (typeof globalThis.innerWidth === 'number') {
    return globalThis.innerWidth > 760;
  }
  return true;
}

function initialRightOpen(): boolean {
  if (typeof globalThis.innerWidth === 'number') {
    return globalThis.innerWidth > 980;
  }
  return true;
}

function otherSide(side: DockSide): DockSide {
  return side === 'left' ? 'right' : 'left';
}

export interface LayoutState {
  leftOpen: boolean;
  rightOpen: boolean;
  leftWidth: number;
  rightWidth: number;
  sideOf: Record<PanelId, DockSide>;
  activeLeftPanel: PanelId | null;
  activeRightPanel: PanelId | null;
  draggingPanel: PanelId | null;
  draggingPanelSize: PanelDragSize | null;
  dropHoverSide: DockSide | null;
  explorerMode: ExplorerMode;
  foldedKeys: Set<string>;
  toggleSide: (side: DockSide, force?: boolean) => void;
  openPanel: (panel: PanelId, forceOpen?: boolean, nextExplorerMode?: ExplorerMode) => void;
  movePanel: (panel: PanelId) => void;
  dockPanel: (panel: PanelId, targetSide: DockSide) => void;
  setSideWidth: (side: DockSide, width: number) => void;
  setDraggingPanel: (panel: PanelId | null) => void;
  startPanelDrag: (panel: PanelId, size: PanelDragSize) => void;
  setDropHoverSide: (side: DockSide | null) => void;
  endPanelDrag: () => void;
  setExplorerMode: (mode: ExplorerMode) => void;
  toggleFold: (key: string, force?: boolean) => void;
  resetLayout: () => void;
}

const persisted = loadPersistedLayout();
const defaultSideOf: Record<PanelId, DockSide> = {
  files: 'left',
  library: 'left',
  appearance: 'left',
  nets: 'left',
  properties: 'right',
};
const initialSideOf: Record<PanelId, DockSide> = { ...defaultSideOf };
if (persisted?.sideOf) {
  for (const id of PANEL_ORDER) {
    const s = persisted.sideOf[id];
    if (s === 'left' || s === 'right') initialSideOf[id] = s;
  }
}
const validPanelOrNull = (val: unknown, fallback: PanelId | null): PanelId | null => {
  if (val === null) return null;
  return typeof val === 'string' && (PANEL_ORDER as readonly string[]).includes(val)
    ? (val as PanelId)
    : fallback;
};

export const useLayoutStore = create<LayoutState>((set, get) => ({
  leftOpen: typeof persisted?.leftOpen === 'boolean' ? persisted.leftOpen : initialLeftOpen(),
  rightOpen: typeof persisted?.rightOpen === 'boolean' ? persisted.rightOpen : initialRightOpen(),
  leftWidth: typeof persisted?.leftWidth === 'number' ? clampPanelWidth(persisted.leftWidth) : DEFAULT_LEFT_WIDTH,
  rightWidth: typeof persisted?.rightWidth === 'number' ? clampPanelWidth(persisted.rightWidth) : DEFAULT_RIGHT_WIDTH,
  sideOf: initialSideOf,
  activeLeftPanel: validPanelOrNull(persisted?.activeLeftPanel, 'files'),
  activeRightPanel: validPanelOrNull(persisted?.activeRightPanel, 'properties'),
  draggingPanel: null,
  draggingPanelSize: null,
  dropHoverSide: null,
  explorerMode: 'files',
  foldedKeys: new Set<string>(),

  toggleSide: (side, force) => {
    const state = get();
    const currentlyOpen = side === 'left' ? state.leftOpen : state.rightOpen;
    const activeOnSide = side === 'left' ? state.activeLeftPanel : state.activeRightPanel;
    const nextOpen = force ?? !currentlyOpen;

    if (nextOpen && !activeOnSide) {
      const fallback = PANEL_ORDER.find((p) => state.sideOf[p] === side) ?? null;
      if (!fallback) {
        return;
      }
      set({
        ...(side === 'left'
          ? { activeLeftPanel: fallback, leftOpen: true }
          : { activeRightPanel: fallback, rightOpen: true }),
        ...(isCompactViewport()
          ? side === 'left'
            ? { rightOpen: false }
            : { leftOpen: false }
          : {}),
      });
      return;
    }

    if (side === 'left') {
      set({
        leftOpen: nextOpen,
        ...(nextOpen && isCompactViewport() ? { rightOpen: false } : {}),
      });
    } else {
      set({
        rightOpen: nextOpen,
        ...(nextOpen && isCompactViewport() ? { leftOpen: false } : {}),
      });
    }
    savePersistedLayout(get());
  },

  openPanel: (panel, forceOpen, nextExplorerMode) => {
    const state = get();
    const side = state.sideOf[panel];
    const isSideOpen = side === 'left' ? state.leftOpen : state.rightOpen;
    const activeOnSide = side === 'left' ? state.activeLeftPanel : state.activeRightPanel;
    const sameExplorerMode =
      panel !== 'files' || !nextExplorerMode || state.explorerMode === nextExplorerMode;

    if (isSideOpen && activeOnSide === panel && sameExplorerMode && forceOpen !== true) {
      set(side === 'left' ? { leftOpen: false } : { rightOpen: false });
      savePersistedLayout(get());
      return;
    }

    const patch: Partial<LayoutState> = {};
    if (panel === 'files' && nextExplorerMode) {
      patch.explorerMode = nextExplorerMode;
    }

    if (side === 'left') {
      patch.activeLeftPanel = panel;
      patch.leftOpen = true;
      if (isCompactViewport()) {
        patch.rightOpen = false;
      }
    } else {
      patch.activeRightPanel = panel;
      patch.rightOpen = true;
      if (isCompactViewport()) {
        patch.leftOpen = false;
      }
    }

    set(patch);
    savePersistedLayout(get());
  },

  movePanel: (panel) => {
    const state = get();
    get().dockPanel(panel, otherSide(state.sideOf[panel]));
  },

  dockPanel: (panel, to) => {
    const state = get();
    const from = state.sideOf[panel];
    if (from === to) {
      set(
        to === 'left'
          ? {
              activeLeftPanel: panel,
              leftOpen: true,
              draggingPanel: null,
              draggingPanelSize: null,
              dropHoverSide: null,
            }
          : {
              activeRightPanel: panel,
              rightOpen: true,
              draggingPanel: null,
              draggingPanelSize: null,
              dropHoverSide: null,
            },
      );
      savePersistedLayout(get());
      return;
    }

    const nextSideOf: Record<PanelId, DockSide> = {
      ...state.sideOf,
      [panel]: to,
    };

    const currentFromActive = from === 'left' ? state.activeLeftPanel : state.activeRightPanel;
    let nextFromActive = currentFromActive;
    let nextFromOpen = from === 'left' ? state.leftOpen : state.rightOpen;

    if (currentFromActive === panel) {
      nextFromActive = PANEL_ORDER.find((p) => nextSideOf[p] === from) ?? null;
      if (nextFromActive === null) {
        nextFromOpen = false;
      }
    }

    if (isCompactViewport()) {
      nextFromOpen = false;
    }

    if (from === 'left') {
      set({
        sideOf: nextSideOf,
        activeLeftPanel: nextFromActive,
        leftOpen: nextFromOpen,
        activeRightPanel: panel,
        rightOpen: true,
        draggingPanel: null,
        draggingPanelSize: null,
        dropHoverSide: null,
      });
    } else {
      set({
        sideOf: nextSideOf,
        activeRightPanel: nextFromActive,
        rightOpen: nextFromOpen,
        activeLeftPanel: panel,
        leftOpen: true,
        draggingPanel: null,
        draggingPanelSize: null,
        dropHoverSide: null,
      });
    }
    savePersistedLayout(get());
  },

  setSideWidth: (side, width) => {
    const clamped = clampPanelWidth(width);
    if (side === 'left') {
      set({ leftWidth: clamped });
    } else {
      set({ rightWidth: clamped });
    }
    savePersistedLayout(get());
  },

  setDraggingPanel: (panel) => {
    if (panel === null) {
      set({ draggingPanel: null, draggingPanelSize: null, dropHoverSide: null });
    } else {
      set({ draggingPanel: panel });
    }
  },

  startPanelDrag: (panel, size) => {
    const state = get();
    const fallbackWidth = state.sideOf[panel] === 'left' ? state.leftWidth : state.rightWidth;
    const width =
      Number.isFinite(size.width) && size.width > 0
        ? clampPanelWidth(size.width)
        : clampPanelWidth(fallbackWidth);
    const height =
      Number.isFinite(size.height) && size.height > 0
        ? Math.max(120, Math.round(size.height))
        : 400;
    set({
      draggingPanel: panel,
      draggingPanelSize: { width, height },
      dropHoverSide: null,
    });
  },

  setDropHoverSide: (side) => {
    if (get().dropHoverSide !== side) {
      set({ dropHoverSide: side });
    }
  },

  endPanelDrag: () => {
    set({ draggingPanel: null, draggingPanelSize: null, dropHoverSide: null });
  },

  setExplorerMode: (mode) => {
    set({ explorerMode: mode });
  },

  toggleFold: (key, force) => {
    const next = new Set(get().foldedKeys);
    const shouldFold = force ?? !next.has(key);
    if (shouldFold) {
      next.add(key);
    } else {
      next.delete(key);
    }
    set({ foldedKeys: next });
  },

  resetLayout: () => {
    set({
      leftOpen: initialLeftOpen(),
      rightOpen: initialRightOpen(),
      leftWidth: DEFAULT_LEFT_WIDTH,
      rightWidth: DEFAULT_RIGHT_WIDTH,
      sideOf: { ...defaultSideOf },
      activeLeftPanel: 'files',
      activeRightPanel: 'properties',
      draggingPanel: null,
      draggingPanelSize: null,
      dropHoverSide: null,
      explorerMode: 'files',
      foldedKeys: new Set<string>(),
    });
    savePersistedLayout(get());
  },
}));
