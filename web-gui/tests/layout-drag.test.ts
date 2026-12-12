// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentRef } from '@kicad-web-gui/protocol';
import {
  CommandRegistry,
  DEFAULT_LEFT_WIDTH,
  DEFAULT_RIGHT_WIDTH,
  MAX_PANEL_WIDTH,
  MIN_PANEL_WIDTH,
  clampPanelWidth,
  computeDockDropWidth,
  computeFloatingPanelFrame,
  useLayoutStore,
  useWorkspaceStore,
  type DockSide,
  type PanelId,
} from '@kicad-web-gui/core';
import { MockEngineAdapter } from '@kicad-web-gui/engine-wasm';
import { WorkbenchShell } from '@kicad-web-gui/ui';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.PointerEvent === 'undefined') {
  class PointerEventPolyfill extends window.MouseEvent {
    readonly pointerId: number;
    readonly width: number;
    readonly height: number;
    readonly pressure: number;
    readonly tiltX: number;
    readonly tiltY: number;
    readonly pointerType: string;
    readonly isPrimary: boolean;

    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 0;
      this.width = params.width ?? 1;
      this.height = params.height ?? 1;
      this.pressure = params.pressure ?? 0;
      this.tiltX = params.tiltX ?? 0;
      this.tiltY = params.tiltY ?? 0;
      this.pointerType = params.pointerType ?? 'mouse';
      this.isPrimary = params.isPrimary ?? true;
    }
  }

  (globalThis as unknown as Record<string, unknown>).PointerEvent = PointerEventPolyfill;
  (window as unknown as Record<string, unknown>).PointerEvent = PointerEventPolyfill;
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverPolyfill {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  (globalThis as unknown as Record<string, unknown>).ResizeObserver = ResizeObserverPolyfill;
  (window as unknown as Record<string, unknown>).ResizeObserver = ResizeObserverPolyfill;
}

const ALL_PANELS: readonly PanelId[] = ['files', 'library', 'properties', 'appearance', 'nets'];

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function setViewportSize(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', {
    value: width,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'innerHeight', {
    value: height,
    configurable: true,
    writable: true,
  });
}

function dispatchPointer(
  target: EventTarget,
  type: string,
  coords: { clientX: number; clientY: number; button?: number; pointerId?: number },
): void {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    button: coords.button ?? 0,
    pointerId: coords.pointerId ?? 1,
    pointerType: 'mouse',
    clientX: coords.clientX,
    clientY: coords.clientY,
  });
  target.dispatchEvent(ev);
}

describe('panel drag geometry and width clamping', () => {
  it('clampPanelWidth enforces 180..640 bounds and non-finite fallback', () => {
    expect(MIN_PANEL_WIDTH).toBe(180);
    expect(MAX_PANEL_WIDTH).toBe(640);
    expect(DEFAULT_LEFT_WIDTH).toBe(272);
    expect(DEFAULT_RIGHT_WIDTH).toBe(292);

    expect(clampPanelWidth(40)).toBe(180);
    expect(clampPanelWidth(179.4)).toBe(180);
    expect(clampPanelWidth(312.6)).toBe(313);
    expect(clampPanelWidth(640)).toBe(640);
    expect(clampPanelWidth(900)).toBe(640);
    expect(clampPanelWidth(Number.NaN)).toBe(DEFAULT_LEFT_WIDTH);
    expect(clampPanelWidth(Number.POSITIVE_INFINITY)).toBe(DEFAULT_LEFT_WIDTH);
  });

  it('computeFloatingPanelFrame preserves real dimensions when fitting and clamps to viewport', () => {
    const exact = computeFloatingPanelFrame({
      clientX: 200,
      clientY: 100,
      offsetX: 60,
      offsetY: 20,
      panelSize: { width: 340, height: 750 },
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(exact).toEqual({
      left: 140,
      top: 80,
      width: 340,
      height: 750,
    });

    const clampedToViewport = computeFloatingPanelFrame({
      clientX: -50,
      clientY: -30,
      offsetX: 10,
      offsetY: 10,
      panelSize: { width: 900, height: 1100 },
      viewportWidth: 640,
      viewportHeight: 480,
    });
    expect(clampedToViewport.width).toBe(624);
    expect(clampedToViewport.height).toBe(464);
    expect(clampedToViewport.left).toBe(8);
    expect(clampedToViewport.top).toBe(8);

    const clampedRightBottom = computeFloatingPanelFrame({
      clientX: 1500,
      clientY: 950,
      offsetX: 10,
      offsetY: 10,
      panelSize: { width: 320, height: 600 },
      viewportWidth: 1000,
      viewportHeight: 700,
    });
    expect(clampedRightBottom.left).toBe(1000 - 320 - 8);
    expect(clampedRightBottom.top).toBe(700 - 48);

    const tinyViewport = computeFloatingPanelFrame({
      clientX: 50,
      clientY: 50,
      offsetX: 10,
      offsetY: 10,
      panelSize: { width: 300, height: 500 },
      viewportWidth: 140,
      viewportHeight: 100,
    });
    expect(tinyViewport).toEqual({
      left: 8,
      top: 40,
      width: 124,
      height: 120,
    });

    const nonFiniteInputs = computeFloatingPanelFrame({
      clientX: Number.NaN,
      clientY: Number.POSITIVE_INFINITY,
      offsetX: Number.NaN,
      offsetY: Number.NEGATIVE_INFINITY,
      panelSize: { width: Number.NaN, height: 0 },
      viewportWidth: 0,
      viewportHeight: Number.NaN,
    });
    expect(nonFiniteInputs).toEqual({
      left: 8,
      top: 8,
      width: DEFAULT_LEFT_WIDTH,
      height: 400,
    });
    expect(Number.isFinite(nonFiniteInputs.left)).toBe(true);
    expect(Number.isFinite(nonFiniteInputs.top)).toBe(true);
    expect(Number.isFinite(nonFiniteInputs.width)).toBe(true);
    expect(Number.isFinite(nonFiniteInputs.height)).toBe(true);
  });

  it('computeDockDropWidth handles zero/invalid workAreaWidth, desktop clamping, and compact mode', () => {
    expect(
      computeDockDropWidth({
        side: 'left',
        leftWidth: 336,
        rightWidth: 384,
        workAreaWidth: 0,
        railWidth: 48,
        compact: false,
      }),
    ).toBe(336);
    expect(
      computeDockDropWidth({
        side: 'right',
        leftWidth: 336,
        rightWidth: 999,
        workAreaWidth: Number.NaN,
        railWidth: 48,
        compact: false,
      }),
    ).toBe(MAX_PANEL_WIDTH);

    expect(
      computeDockDropWidth({
        side: 'left',
        leftWidth: 336,
        rightWidth: 384,
        workAreaWidth: 1280,
        railWidth: 48,
        compact: false,
      }),
    ).toBe(336);

    expect(
      computeDockDropWidth({
        side: 'right',
        leftWidth: 336,
        rightWidth: 520,
        workAreaWidth: 500,
        railWidth: 48,
        compact: false,
      }),
    ).toBe(332);

    expect(
      computeDockDropWidth({
        side: 'left',
        leftWidth: 336,
        rightWidth: 384,
        workAreaWidth: 600,
        railWidth: 40,
        compact: true,
      }),
    ).toBe(248);

    expect(
      computeDockDropWidth({
        side: 'left',
        leftWidth: 336,
        rightWidth: 384,
        workAreaWidth: 230,
        railWidth: 40,
        compact: true,
      }),
    ).toBe(MIN_PANEL_WIDTH);
  });
});

describe('useLayoutStore drag lifecycle', () => {
  beforeEach(() => {
    localStorage.clear();
    setViewportSize(1280, 800);
    useLayoutStore.getState().resetLayout();
  });

  afterEach(() => {
    localStorage.clear();
    useLayoutStore.getState().resetLayout();
  });

  it('tracks startPanelDrag, setDropHoverSide, dockPanel, endPanelDrag, and resetLayout', () => {
    const store = useLayoutStore.getState();
    expect(store.draggingPanel).toBeNull();
    expect(store.draggingPanelSize).toBeNull();
    expect(store.dropHoverSide).toBeNull();

    store.startPanelDrag('files', { width: 312.6, height: 742.2 });
    let state = useLayoutStore.getState();
    expect(state.draggingPanel).toBe('files');
    expect(state.draggingPanelSize).toEqual({ width: 313, height: 742 });
    expect(state.dropHoverSide).toBeNull();

    store.setDropHoverSide('right');
    expect(useLayoutStore.getState().dropHoverSide).toBe('right');
    store.setDropHoverSide('right');
    expect(useLayoutStore.getState().dropHoverSide).toBe('right');

    store.endPanelDrag();
    state = useLayoutStore.getState();
    expect(state.draggingPanel).toBeNull();
    expect(state.draggingPanelSize).toBeNull();
    expect(state.dropHoverSide).toBeNull();
    expect(state.sideOf.files).toBe('left');

    store.startPanelDrag('files', { width: Number.NaN, height: -10 });
    state = useLayoutStore.getState();
    expect(state.draggingPanel).toBe('files');
    expect(state.draggingPanelSize).toEqual({ width: DEFAULT_LEFT_WIDTH, height: 400 });

    store.setDropHoverSide('right');
    store.setDraggingPanel(null);
    state = useLayoutStore.getState();
    expect(state.draggingPanel).toBeNull();
    expect(state.draggingPanelSize).toBeNull();
    expect(state.dropHoverSide).toBeNull();

    store.startPanelDrag('files', { width: 280, height: 600 });
    store.setDropHoverSide('right');
    store.dockPanel('files', 'right');
    state = useLayoutStore.getState();
    expect(state.sideOf.files).toBe('right');
    expect(state.activeRightPanel).toBe('files');
    expect(state.rightOpen).toBe(true);
    expect(state.draggingPanel).toBeNull();
    expect(state.draggingPanelSize).toBeNull();
    expect(state.dropHoverSide).toBeNull();

    store.setSideWidth('left', 410);
    store.startPanelDrag('library', { width: 410, height: 500 });
    store.setDropHoverSide('right');
    store.resetLayout();
    state = useLayoutStore.getState();
    expect(state.leftWidth).toBe(DEFAULT_LEFT_WIDTH);
    expect(state.rightWidth).toBe(DEFAULT_RIGHT_WIDTH);
    expect(state.sideOf.files).toBe('left');
    expect(state.draggingPanel).toBeNull();
    expect(state.draggingPanelSize).toBeNull();
    expect(state.dropHoverSide).toBeNull();
  });
});

describe('WorkbenchShell pointer-driven real-size panel drag', () => {
  let container: HTMLDivElement;
  let root: Root;

  const WORK_AREA_WIDTH = 1280;
  const PANEL_HEIGHT = 740;
  const HEADER_HEIGHT = 41;
  const RAIL_WIDTH = 48;

  function mockLayoutGeometry(leftWidth: number, rightWidth: number): void {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ): DOMRect {
      if (this.classList.contains('work-area')) {
        return makeRect(0, 27, WORK_AREA_WIDTH, PANEL_HEIGHT);
      }
      if (this.hasAttribute('data-panel')) {
        const side = this.getAttribute('data-side') === 'right' ? 'right' : 'left';
        const w = side === 'left' ? leftWidth : rightWidth;
        const left = side === 'left' ? RAIL_WIDTH : WORK_AREA_WIDTH - w;
        return makeRect(left, 27, w, PANEL_HEIGHT);
      }
      if (this.classList.contains('panel-head')) {
        const panel = this.closest('[data-panel]');
        const side = panel?.getAttribute('data-side') === 'right' ? 'right' : 'left';
        const w = side === 'left' ? leftWidth : rightWidth;
        const left = side === 'left' ? RAIL_WIDTH : WORK_AREA_WIDTH - w;
        return makeRect(left, 27, w, HEADER_HEIGHT);
      }
      if (this.getAttribute('data-dock-drop-zone') === 'left') {
        const w = Number.parseFloat(this.style.width) || leftWidth;
        return makeRect(RAIL_WIDTH, 27, w, PANEL_HEIGHT);
      }
      if (this.getAttribute('data-dock-drop-zone') === 'right') {
        const w = Number.parseFloat(this.style.width) || rightWidth;
        return makeRect(WORK_AREA_WIDTH - w, 27, w, PANEL_HEIGHT);
      }
      return makeRect(0, 0, 0, 0);
    });
  }

  beforeEach(() => {
    localStorage.clear();
    setViewportSize(WORK_AREA_WIDTH, 800);
    useLayoutStore.getState().resetLayout();
    useWorkspaceStore.getState().resetWorkspace();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    document.body.classList.remove('is-dragging-layout');
    vi.restoreAllMocks();
    localStorage.clear();
    useLayoutStore.getState().resetLayout();
    useWorkspaceStore.getState().resetWorkspace();
  });

  it.each(ALL_PANELS)(
    'drags panel "%s" at full real dimensions, sizes drop zones dynamically, and docks on opposite side',
    (panelId) => {
      const leftWidth = 336;
      const rightWidth = 384;
      mockLayoutGeometry(leftWidth, rightWidth);

      act(() => {
        useLayoutStore.getState().setSideWidth('left', leftWidth);
        useLayoutStore.getState().setSideWidth('right', rightWidth);
        useLayoutStore.getState().openPanel(panelId, true);
        root.render(React.createElement(WorkbenchShell, { commandRegistry: new CommandRegistry() }));
      });

      const initialSide: DockSide = useLayoutStore.getState().sideOf[panelId];
      const targetSide: DockSide = initialSide === 'left' ? 'right' : 'left';
      const expectedPanelWidth = initialSide === 'left' ? leftWidth : rightWidth;

      const aside = container.querySelector(`[data-panel="${panelId}"]`) as HTMLElement | null;
      expect(aside).not.toBeNull();
      const header = aside!.querySelector('.panel-head') as HTMLElement | null;
      expect(header).not.toBeNull();

      const startX = initialSide === 'left' ? RAIL_WIDTH + 60 : WORK_AREA_WIDTH - rightWidth + 60;
      const startY = 45;

      act(() => {
        dispatchPointer(header!, 'pointerdown', { clientX: startX, clientY: startY });
        dispatchPointer(window, 'pointermove', { clientX: startX + 2, clientY: startY + 2 });
      });

      expect(aside!.getAttribute('data-dragging')).not.toBe('true');
      expect(useLayoutStore.getState().draggingPanel).toBeNull();

      const moveToX = targetSide === 'right' ? WORK_AREA_WIDTH - 80 : RAIL_WIDTH + 80;
      act(() => {
        dispatchPointer(window, 'pointermove', { clientX: moveToX, clientY: 160 });
      });

      expect(aside!.getAttribute('data-dragging')).toBe('true');
      expect(document.body.classList.contains('is-dragging-layout')).toBe(true);
      expect(aside!.style.getPropertyValue('--panel-drag-width')).toBe(`${expectedPanelWidth}px`);
      expect(aside!.style.getPropertyValue('--panel-drag-height')).toBe(`${PANEL_HEIGHT}px`);
      expect(aside!.style.getPropertyValue('--panel-drag-height')).not.toBe(`${HEADER_HEIGHT}px`);

      const dropLeft = container.querySelector('.dock-drop-left') as HTMLElement | null;
      const dropRight = container.querySelector('.dock-drop-right') as HTMLElement | null;
      expect(dropLeft).not.toBeNull();
      expect(dropRight).not.toBeNull();
      expect(dropLeft!.style.width).toBe(`${leftWidth}px`);
      expect(dropRight!.style.width).toBe(`${rightWidth}px`);

      expect(useLayoutStore.getState().dropHoverSide).toBe(targetSide);
      const activeZone = targetSide === 'right' ? dropRight! : dropLeft!;
      expect(activeZone.classList.contains('active')).toBe(true);

      act(() => {
        dispatchPointer(window, 'pointerup', { clientX: moveToX, clientY: 160 });
      });

      expect(useLayoutStore.getState().sideOf[panelId]).toBe(targetSide);
      expect(useLayoutStore.getState().draggingPanel).toBeNull();
      expect(useLayoutStore.getState().dropHoverSide).toBeNull();
      expect(document.body.classList.contains('is-dragging-layout')).toBe(false);
    },
  );

  it('cancels drag without falling back to stale dropHoverSide when released outside drop zones', () => {
    const leftWidth = 320;
    const rightWidth = 360;
    mockLayoutGeometry(leftWidth, rightWidth);

    act(() => {
      useLayoutStore.getState().setSideWidth('left', leftWidth);
      useLayoutStore.getState().setSideWidth('right', rightWidth);
      useLayoutStore.getState().openPanel('files', true);
      root.render(React.createElement(WorkbenchShell, { commandRegistry: new CommandRegistry() }));
    });

    const aside = container.querySelector('[data-panel="files"]') as HTMLElement;
    const header = aside.querySelector('.panel-head') as HTMLElement;

    act(() => {
      dispatchPointer(header, 'pointerdown', { clientX: 100, clientY: 45 });
      dispatchPointer(window, 'pointermove', { clientX: WORK_AREA_WIDTH - 80, clientY: 140 });
    });
    expect(useLayoutStore.getState().dropHoverSide).toBe('right');

    // Leave drop zone to center canvas (640, 400)
    act(() => {
      dispatchPointer(window, 'pointermove', { clientX: 640, clientY: 400 });
    });
    expect(useLayoutStore.getState().dropHoverSide).toBeNull();

    // Even if dropHoverSide were stale ('right'), pointerup outside drop zones must not re-dock
    act(() => {
      useLayoutStore.getState().setDropHoverSide('right');
      dispatchPointer(window, 'pointerup', { clientX: 640, clientY: 400 });
    });

    expect(useLayoutStore.getState().sideOf.files).toBe('left');
    expect(useLayoutStore.getState().draggingPanel).toBeNull();
    expect(useLayoutStore.getState().dropHoverSide).toBeNull();
    expect(aside.hasAttribute('data-dragging')).toBe(false);
    expect(document.body.classList.contains('is-dragging-layout')).toBe(false);
  });

  it('does not start drag when interacting with .dock-actions buttons', () => {
    mockLayoutGeometry(272, 292);

    act(() => {
      useLayoutStore.getState().openPanel('files', true);
      root.render(React.createElement(WorkbenchShell, { commandRegistry: new CommandRegistry() }));
    });

    const aside = container.querySelector('[data-panel="files"]') as HTMLElement;
    const moveBtn = aside.querySelector('.dock-actions [data-move-panel="files"]') as HTMLButtonElement;
    const hideBtn = aside.querySelector('.dock-actions [data-hide-panel="files"]') as HTMLButtonElement;
    expect(moveBtn).not.toBeNull();
    expect(hideBtn).not.toBeNull();

    act(() => {
      dispatchPointer(moveBtn, 'pointerdown', { clientX: 290, clientY: 45 });
      dispatchPointer(window, 'pointermove', { clientX: 340, clientY: 85 });
      dispatchPointer(window, 'pointerup', { clientX: 340, clientY: 85 });
    });

    expect(aside.hasAttribute('data-dragging')).toBe(false);
    expect(useLayoutStore.getState().draggingPanel).toBeNull();
    expect(document.body.classList.contains('is-dragging-layout')).toBe(false);

    act(() => {
      moveBtn.click();
    });
    expect(useLayoutStore.getState().sideOf.files).toBe('right');
    expect(useLayoutStore.getState().draggingPanel).toBeNull();

    const movedAside = container.querySelector('[data-panel="files"]') as HTMLElement;
    const movedHideBtn = movedAside.querySelector(
      '.dock-actions [data-hide-panel="files"]',
    ) as HTMLButtonElement;
    act(() => {
      dispatchPointer(movedHideBtn, 'pointerdown', { clientX: 1250, clientY: 45 });
      dispatchPointer(window, 'pointermove', { clientX: 1200, clientY: 95 });
      dispatchPointer(window, 'pointerup', { clientX: 1200, clientY: 95 });
    });
    expect(useLayoutStore.getState().draggingPanel).toBeNull();
  });

  it('cancels active drag cleanly on Escape without re-docking or calling activeEngine.cancelTool()', () => {
    mockLayoutGeometry(310, 350);

    const engine = new MockEngineAdapter({ kind: 'sch' });
    vi.spyOn(engine, 'mountViewport').mockImplementation(() => () => {});
    const cancelToolSpy = vi.spyOn(engine, 'cancelTool').mockResolvedValue();
    const doc: DocumentRef = {
      id: 'escape-proj::main.kicad_sch',
      projectId: 'escape-proj',
      path: 'main.kicad_sch',
      name: 'main.kicad_sch',
      kind: 'sch',
    };

    act(() => {
      useWorkspaceStore.setState({
        tabs: [doc],
        activeTabId: doc.id,
        engines: new Map([[doc.id, engine]]),
      });
      useLayoutStore.getState().setSideWidth('left', 310);
      useLayoutStore.getState().setSideWidth('right', 350);
      useLayoutStore.getState().openPanel('files', true);
      root.render(React.createElement(WorkbenchShell, { commandRegistry: new CommandRegistry() }));
    });

    const aside = container.querySelector('[data-panel="files"]') as HTMLElement;
    const header = aside.querySelector('.panel-head') as HTMLElement;

    act(() => {
      dispatchPointer(header, 'pointerdown', { clientX: 100, clientY: 45 });
      dispatchPointer(window, 'pointermove', { clientX: WORK_AREA_WIDTH - 80, clientY: 160 });
    });
    expect(aside.getAttribute('data-dragging')).toBe('true');
    expect(useLayoutStore.getState().dropHoverSide).toBe('right');

    // Dispatch on document so capture-phase window handler in PanelHeader must stop propagation
    // before WorkbenchShell's document keydown listener calls engine.cancelTool().
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(cancelToolSpy).not.toHaveBeenCalled();
    expect(aside.hasAttribute('data-dragging')).toBe(false);
    expect(aside.style.getPropertyValue('--panel-drag-width')).toBe('');
    expect(aside.style.getPropertyValue('--panel-drag-height')).toBe('');
    expect(document.body.classList.contains('is-dragging-layout')).toBe(false);
    expect(useLayoutStore.getState().draggingPanel).toBeNull();
    expect(useLayoutStore.getState().dropHoverSide).toBeNull();
    expect(useLayoutStore.getState().sideOf.files).toBe('left');

    // Once drag is no longer active, Escape reaches WorkbenchShell and calls activeEngine.cancelTool().
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(cancelToolSpy).toHaveBeenCalledTimes(1);
    engine.dispose();
  });

  it('ignores pointermove/pointerup/pointercancel from mismatched pointerId during active drag', () => {
    mockLayoutGeometry(300, 340);

    act(() => {
      useLayoutStore.getState().setSideWidth('left', 300);
      useLayoutStore.getState().setSideWidth('right', 340);
      useLayoutStore.getState().openPanel('files', true);
      root.render(React.createElement(WorkbenchShell, { commandRegistry: new CommandRegistry() }));
    });

    const aside = container.querySelector('[data-panel="files"]') as HTMLElement;
    const header = aside.querySelector('.panel-head') as HTMLElement;

    act(() => {
      dispatchPointer(header, 'pointerdown', { clientX: 100, clientY: 45, pointerId: 1 });
      dispatchPointer(window, 'pointermove', { clientX: 600, clientY: 60, pointerId: 1 });
    });

    expect(aside.getAttribute('data-dragging')).toBe('true');
    const initialLeftVar = aside.style.getPropertyValue('--panel-drag-left');
    expect(useLayoutStore.getState().dropHoverSide).toBeNull();

    // Secondary pointer events (pointerId: 2) must be completely ignored
    act(() => {
      dispatchPointer(window, 'pointermove', {
        clientX: WORK_AREA_WIDTH - 60,
        clientY: 160,
        pointerId: 2,
      });
      dispatchPointer(window, 'pointerup', {
        clientX: WORK_AREA_WIDTH - 60,
        clientY: 160,
        pointerId: 2,
      });
      dispatchPointer(window, 'pointercancel', {
        clientX: WORK_AREA_WIDTH - 60,
        clientY: 160,
        pointerId: 2,
      });
    });

    expect(aside.getAttribute('data-dragging')).toBe('true');
    expect(aside.style.getPropertyValue('--panel-drag-left')).toBe(initialLeftVar);
    expect(useLayoutStore.getState().draggingPanel).toBe('files');
    expect(useLayoutStore.getState().dropHoverSide).toBeNull();
    expect(useLayoutStore.getState().sideOf.files).toBe('left');

    // Original pointerId: 1 finishes cleanly outside drop zones
    act(() => {
      dispatchPointer(window, 'pointerup', { clientX: 640, clientY: 400, pointerId: 1 });
    });

    expect(aside.hasAttribute('data-dragging')).toBe(false);
    expect(useLayoutStore.getState().draggingPanel).toBeNull();
    expect(useLayoutStore.getState().sideOf.files).toBe('left');
  });

  it('keeps panel docked on same side and cleans up drag state when dropped on its current dock zone', () => {
    mockLayoutGeometry(316, 356);

    act(() => {
      useLayoutStore.getState().setSideWidth('left', 316);
      useLayoutStore.getState().setSideWidth('right', 356);
      useLayoutStore.getState().openPanel('files', true);
      root.render(React.createElement(WorkbenchShell, { commandRegistry: new CommandRegistry() }));
    });

    const aside = container.querySelector('[data-panel="files"]') as HTMLElement;
    const header = aside.querySelector('.panel-head') as HTMLElement;

    act(() => {
      dispatchPointer(header, 'pointerdown', { clientX: 120, clientY: 45 });
      dispatchPointer(window, 'pointermove', { clientX: RAIL_WIDTH + 80, clientY: 180 });
    });

    expect(aside.getAttribute('data-dragging')).toBe('true');
    expect(useLayoutStore.getState().dropHoverSide).toBe('left');

    act(() => {
      dispatchPointer(window, 'pointerup', { clientX: RAIL_WIDTH + 80, clientY: 180 });
    });

    expect(useLayoutStore.getState().sideOf.files).toBe('left');
    expect(useLayoutStore.getState().activeLeftPanel).toBe('files');
    expect(useLayoutStore.getState().leftOpen).toBe(true);
    expect(useLayoutStore.getState().draggingPanel).toBeNull();
    expect(useLayoutStore.getState().draggingPanelSize).toBeNull();
    expect(useLayoutStore.getState().dropHoverSide).toBeNull();
    expect(aside.hasAttribute('data-dragging')).toBe(false);
    expect(document.body.classList.contains('is-dragging-layout')).toBe(false);
  });
});
