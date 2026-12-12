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
  sideOf: Record<PanelId, DockSide>;
  activeLeftPanel: PanelId | null;
  activeRightPanel: PanelId | null;
  explorerMode: ExplorerMode;
  foldedKeys: Set<string>;
  toggleSide: (side: DockSide, force?: boolean) => void;
  openPanel: (panel: PanelId, forceOpen?: boolean, nextExplorerMode?: ExplorerMode) => void;
  movePanel: (panel: PanelId) => void;
  setExplorerMode: (mode: ExplorerMode) => void;
  toggleFold: (key: string, force?: boolean) => void;
  resetLayout: () => void;
}

export const useLayoutStore = create<LayoutState>((set, get) => ({
  leftOpen: initialLeftOpen(),
  rightOpen: initialRightOpen(),
  sideOf: {
    files: 'left',
    library: 'left',
    appearance: 'left',
    nets: 'left',
    properties: 'right',
  },
  activeLeftPanel: 'files',
  activeRightPanel: 'properties',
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
  },

  movePanel: (panel) => {
    const state = get();
    const from = state.sideOf[panel];
    const to = otherSide(from);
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
      });
    } else {
      set({
        sideOf: nextSideOf,
        activeRightPanel: nextFromActive,
        rightOpen: nextFromOpen,
        activeLeftPanel: panel,
        leftOpen: true,
      });
    }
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
      sideOf: {
        files: 'left',
        library: 'left',
        appearance: 'left',
        nets: 'left',
        properties: 'right',
      },
      activeLeftPanel: 'files',
      activeRightPanel: 'properties',
      explorerMode: 'files',
      foldedKeys: new Set<string>(),
    });
  },
}));
