// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DocumentRef,
  EngineAdapter,
  ProjectSnapshot,
} from '@kicad-web-gui/protocol';
import {
  CommandRegistry,
  useLayoutStore,
  useProfileStore,
  useWorkspaceStore,
} from '@kicad-web-gui/core';
import { MockEngineAdapter } from '@kicad-web-gui/engine-wasm';
import { WorkbenchShell } from '@kicad-web-gui/ui';

vi.mock('three', async () => {
  const actual = await vi.importActual<typeof import('three')>('three');
  class FakeWebGLRenderer {
    domElement: HTMLCanvasElement;
    outputColorSpace = actual.SRGBColorSpace;
    toneMapping = actual.NoToneMapping;
    toneMappingExposure = 1;
    constructor() {
      this.domElement = document.createElement('canvas');
    }
    setPixelRatio(): void {}
    setSize(): void {}
    render(): void {}
    dispose(): void {}
  }
  return {
    ...actual,
    WebGLRenderer: FakeWebGLRenderer,
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverPolyfill {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  (globalThis as unknown as Record<string, unknown>).ResizeObserver = ResizeObserverPolyfill;
  (window as unknown as Record<string, unknown>).ResizeObserver = ResizeObserverPolyfill;
}

if (typeof globalThis.PointerEvent === 'undefined') {
  class PointerEventPolyfill extends window.MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 0;
      this.pointerType = params.pointerType ?? 'mouse';
    }
  }
  (globalThis as unknown as Record<string, unknown>).PointerEvent = PointerEventPolyfill;
  (window as unknown as Record<string, unknown>).PointerEvent = PointerEventPolyfill;
}

const enc = new TextEncoder();

const SAMPLE_SCH = `(kicad_sch
  (version 20260206)
  (generator "eeschema")
  (uuid "root-sch-uuid")
  (paper "A4")
  (symbol (lib_id "Device:R") (at 50 40 0) (unit 1)
    (uuid "sym-uuid-r1")
    (property "Reference" "R1" (at 50 36 0))
    (property "Value" "10k" (at 50 44 0))
    (property "Footprint" "Resistor_SMD:R_0805" (at 50 46 0))
  )
  (symbol (lib_id "Device:C") (at 80 40 0) (unit 1)
    (uuid "sym-uuid-c1")
    (property "Reference" "C1" (at 80 36 0))
    (property "Value" "100nF" (at 80 44 0))
    (property "Footprint" "Capacitor_SMD:C_0805" (at 80 46 0))
  )
)`;

const SAMPLE_PCB = `(kicad_pcb
  (version 20260206)
  (generator "pcbnew")
  (general (thickness 1.6))
  (paper "A4")
  (gr_rect (start 0 0) (end 80 60) (layer "Edge.Cuts"))
  (footprint "Resistor_SMD:R_0805"
    (layer "F.Cu")
    (uuid "fp-uuid-r1")
    (at 20 20 0)
    (path "/sym-uuid-r1")
    (property "Reference" "R1" (at 0 -1.5 0) (layer "F.SilkS"))
    (property "Value" "10k" (at 0 1.5 0) (layer "F.Fab"))
    (pad "1" smd roundrect (at -1 0 0) (size 0.9 1.2) (layers "F.Cu" "F.Mask") (net "VCC"))
    (pad "2" smd roundrect (at 1 0 0) (size 0.9 1.2) (layers "F.Cu" "F.Mask") (net "GND"))
    (model "models/resistor.wrl"
      (offset (xyz 0 0 0))
      (scale (xyz 1 1 1))
      (rotate (xyz 0 0 0))
    )
  )
  (footprint "Capacitor_SMD:C_0805"
    (layer "F.Cu")
    (uuid "fp-uuid-c1")
    (at 40 25 0)
    (path "/sym-uuid-c1")
    (property "Reference" "C1" (at 0 -1.5 0) (layer "F.SilkS"))
    (property "Value" "100nF" (at 0 1.5 0) (layer "F.Fab"))
    (pad "1" smd roundrect (at -1 0 0) (size 0.9 1.2) (layers "F.Cu" "F.Mask") (net "VCC"))
    (pad "2" smd roundrect (at 1 0 0) (size 0.9 1.2) (layers "F.Cu" "F.Mask") (net "GND"))
    (model "\${KICAD9_3DMODEL_DIR}/Capacitor_SMD.3dshapes/C_0805.step"
      (offset (xyz 0 0 0))
      (scale (xyz 1 1 1))
      (rotate (xyz 0 0 0))
    )
  )
  (footprint "Resistor_SMD:R_0805"
    (layer "F.Cu")
    (uuid "fp-uuid-r2")
    (at 65 30 0)
    (property "Reference" "R2" (at 0 -1.5 0) (layer "F.SilkS"))
    (property "Value" "4.7k" (at 0 1.5 0) (layer "F.Fab"))
    (pad "1" smd roundrect (at -1 0 0) (size 0.9 1.2) (layers "F.Cu" "F.Mask") (net "GND"))
    (pad "2" smd roundrect (at 1 0 0) (size 0.9 1.2) (layers "F.Cu" "F.Mask") (net "VCC"))
  )
)`;

const SAMPLE_WRL = `#VRML V2.0 utf8
Shape {
  appearance Appearance { material Material { diffuseColor 0.8 0.2 0.2 } }
  geometry Box { size 1 0.5 0.3 }
}`;

const SAMPLE_PRO = JSON.stringify({
  meta: { filename: 'demo.kicad_pro', version: 1 },
});

async function flushMicrotasks(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setNativeInputValue(input: HTMLInputElement, val: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, val);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Milestone M3: Workbench UI 3D Layout Integration', () => {
  let container: HTMLDivElement;
  let root: Root;
  let createdEngines: MockEngineAdapter[];
  let registry: CommandRegistry;

  async function bootSampleProject(openPcbFirst = true): Promise<{
    pcbDoc: DocumentRef;
    schDoc: DocumentRef;
    pcbEngine: MockEngineAdapter;
  }> {
    const files = new Map<string, Uint8Array>([
      ['demo.kicad_pro', enc.encode(SAMPLE_PRO)],
      ['demo.kicad_pcb', enc.encode(SAMPLE_PCB)],
      ['demo.kicad_sch', enc.encode(SAMPLE_SCH)],
      ['models/resistor.wrl', enc.encode(SAMPLE_WRL)],
    ]);

    const snapshot: ProjectSnapshot = {
      ref: {
        providerId: 'memory',
        id: 'proj-m3',
        name: 'Demo M3',
        manifestPath: 'demo.kicad_pro',
      },
      files,
    };

    useWorkspaceStore.getState().registerServices({
      engineFactory: (kind) => {
        const eng = new MockEngineAdapter({ kind });
        vi.spyOn(eng, 'mountViewport').mockImplementation(() => () => {});
        createdEngines.push(eng);
        return eng;
      },
      workspaceProviders: [],
      libraryProviders: [],
    });

    const entry = await useWorkspaceStore.getState().openProject(snapshot, 'demo.kicad_pro');
    const pcbDoc = entry.documents.find((d) => d.kind === 'pcb')!;
    const schDoc = entry.documents.find((d) => d.kind === 'sch')!;

    if (openPcbFirst) {
      await useWorkspaceStore.getState().openDocument(pcbDoc);
    }
    await flushMicrotasks();

    const pcbEngine = useWorkspaceStore.getState().engines.get(pcbDoc.id) as MockEngineAdapter;
    return { pcbDoc, schDoc, pcbEngine };
  }

  beforeEach(() => {
    localStorage.clear();
    createdEngines = [];
    registry = new CommandRegistry();
    useLayoutStore.getState().resetLayout();
    useLayoutStore.getState().openPanel('properties', true);
    useWorkspaceStore.getState().resetWorkspace();
    useProfileStore.setState({
      loaded: true,
      profile: {
        ...useProfileStore.getState().profile,
        ui: { ...useProfileStore.getState().profile.ui, menuBarMode: 'classic' },
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(React.createElement(WorkbenchShell, { commandRegistry: registry }));
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    for (const eng of createdEngines) {
      eng.dispose();
    }
    vi.restoreAllMocks();
    localStorage.clear();
    useLayoutStore.getState().resetLayout();
    useWorkspaceStore.getState().resetWorkspace();
  });

  it('switches 2D <-> 3D preserving EngineAdapter, selection, Undo/Redo, camera presets, zoom, and Alt+3', async () => {
    const { pcbDoc, schDoc, pcbEngine } = await bootSampleProject(true);

    // Select C1 in 2D before switching
    await act(async () => {
      await pcbEngine.select(['fp-uuid-c1']);
    });
    await flushMicrotasks();

    const stage = container.querySelector('#stage') as HTMLElement;
    expect(stage).not.toBeNull();
    expect(stage.getAttribute('data-viewport-mode')).toBe('2d');

    const btn2d = container.querySelector('[data-testid="viewport-mode-2d"]') as HTMLButtonElement;
    const btn3d = container.querySelector('[data-testid="viewport-mode-3d"]') as HTMLButtonElement;
    expect(btn2d).not.toBeNull();
    expect(btn3d).not.toBeNull();
    expect(btn2d.getAttribute('aria-pressed')).toBe('true');

    // Switch to 3D via BreadcrumbBar button
    act(() => {
      btn3d.click();
    });
    await flushMicrotasks();

    expect(stage.getAttribute('data-viewport-mode')).toBe('3d');
    expect(btn3d.getAttribute('aria-pressed')).toBe('true');

    // Same EngineAdapter instance preserved + selection intact + Three.js canvas mounted with VRML resolved
    expect(useWorkspaceStore.getState().engines.get(pcbDoc.id)).toBe(pcbEngine);
    const canvas = container.querySelector('canvas[data-pcb3d-canvas="true"]') as HTMLCanvasElement;
    expect(canvas).not.toBeNull();
    expect(canvas.getAttribute('data-selected-ids')).toBe('fp-uuid-c1');
    expect(canvas.getAttribute('data-footprint-count')).toBe('3');
    expect(window.__kicadPcb3dDebug?.getState().footprintCount).toBe(3);

    // Camera presets & zoom routing in 3D mode
    const topBtn = container.querySelector('[data-testid="pcb3d-preset-top"]') as HTMLButtonElement;
    const bottomBtn = container.querySelector('[data-testid="pcb3d-preset-bottom"]') as HTMLButtonElement;
    const isoBtn = container.querySelector('[data-testid="pcb3d-preset-iso"]') as HTMLButtonElement;
    const fitBtn = container.querySelector('[data-testid="pcb3d-preset-fit"]') as HTMLButtonElement;
    expect(topBtn).not.toBeNull();
    expect(bottomBtn).not.toBeNull();
    expect(isoBtn).not.toBeNull();
    expect(fitBtn).not.toBeNull();

    act(() => {
      topBtn.click();
    });
    expect(window.__kicadPcb3dDebug?.getState().cameraPreset).toBe('top');

    act(() => {
      bottomBtn.click();
    });
    expect(window.__kicadPcb3dDebug?.getState().cameraPreset).toBe('bottom');

    const zoomBefore = window.__kicadPcb3dDebug?.getState().zoom ?? 1;
    const zoomInBtn = container.querySelector('.zoom-bar button[aria-label="Zoom In"]') as HTMLButtonElement;
    act(() => {
      zoomInBtn.click();
    });
    expect((window.__kicadPcb3dDebug?.getState().zoom ?? 0)).toBeGreaterThan(zoomBefore);

    // Alt+3 toggles back to 2D (must bypass `if (e.altKey) return;` guard!)
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '3',
          code: 'Digit3',
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushMicrotasks();
    expect(stage.getAttribute('data-viewport-mode')).toBe('2d');

    // Alt+3 toggles back to 3D
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '3',
          code: 'Digit3',
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushMicrotasks();
    expect(stage.getAttribute('data-viewport-mode')).toBe('3d');

    // Switching to Schematic resets/ignores 3D mode for non-pcb tabs
    await act(async () => {
      await useWorkspaceStore.getState().openDocument(schDoc);
    });
    await flushMicrotasks();
    expect(container.querySelector('#stage')!.getAttribute('data-viewport-mode')).toBe('2d');
    expect(container.querySelector('[data-testid="viewport-mode-3d"]')).toBeNull();
  });

  it('drives 3D ToolDock tools (select-move, rotate, flip, align/distribute, model gizmos, snap toggles) & shortcuts', async () => {
    const { pcbEngine } = await bootSampleProject(true);
    await act(async () => {
      await pcbEngine.select(['fp-uuid-r1']);
    });
    await flushMicrotasks();

    act(() => {
      (container.querySelector('[data-testid="viewport-mode-3d"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    const canvas = () =>
      container.querySelector('canvas[data-pcb3d-canvas="true"]') as HTMLCanvasElement;

    // 1) Model transform tool mode buttons + Escape reset to select-move
    act(() => {
      (container.querySelector('[data-testid="pcb3d-tool-rotate"]') as HTMLButtonElement).click();
    });
    expect(canvas().getAttribute('data-tool-mode')).toBe('rotate');

    act(() => {
      (container.querySelector('[data-testid="pcb3d-tool-model-offset"]') as HTMLButtonElement).click();
    });
    expect(canvas().getAttribute('data-tool-mode')).toBe('model-offset');

    act(() => {
      (container.querySelector('[data-testid="pcb3d-tool-model-rotate"]') as HTMLButtonElement).click();
    });
    expect(canvas().getAttribute('data-tool-mode')).toBe('model-rotate');

    act(() => {
      (container.querySelector('[data-testid="pcb3d-tool-model-scale"]') as HTMLButtonElement).click();
    });
    expect(canvas().getAttribute('data-tool-mode')).toBe('model-scale');

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    });
    expect(canvas().getAttribute('data-tool-mode')).toBe('select-move');

    // 2) Grid snap & Pad snap toggles
    const gridSnapBtn = container.querySelector('[data-testid="pcb3d-toggle-grid-snap"]') as HTMLButtonElement;
    const padSnapBtn = container.querySelector('[data-testid="pcb3d-toggle-pad-snap"]') as HTMLButtonElement;
    expect(gridSnapBtn.getAttribute('aria-pressed')).toBe('true');
    expect(padSnapBtn.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      gridSnapBtn.click();
      padSnapBtn.click();
    });
    expect(gridSnapBtn.getAttribute('aria-pressed')).toBe('false');
    expect(padSnapBtn.getAttribute('aria-pressed')).toBe('false');

    // 3) Flip Top <-> Bottom via button and via 'F' shortcut
    act(() => {
      (container.querySelector('[data-testid="pcb3d-action-flip"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(pcbEngine.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-uuid-r1')!.layer).toBe('B.Cu');

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', bubbles: true }));
    });
    await flushMicrotasks();
    expect(pcbEngine.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-uuid-r1')!.layer).toBe('F.Cu');

    // 4) Rotate +90° via 'R' shortcut
    const angleBefore = pcbEngine.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-uuid-r1')!.angleDeg;
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', bubbles: true }));
    });
    await flushMicrotasks();
    const angleAfter = pcbEngine.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-uuid-r1')!.angleDeg;
    expect(angleAfter).toBe((angleBefore + 90) % 360);

    // 5) Align Left (2 selected) and Distribute X (3 selected)
    await act(async () => {
      await pcbEngine.select(['fp-uuid-r1', 'fp-uuid-c1']);
    });
    await flushMicrotasks();

    act(() => {
      (container.querySelector('[data-testid="pcb3d-align-menu"]') as HTMLButtonElement).click();
    });
    const alignLeftBtn = container.querySelector('[data-testid="pcb3d-align-left"]') as HTMLButtonElement;
    expect(alignLeftBtn).not.toBeNull();
    expect(alignLeftBtn.disabled).toBe(false);
    act(() => {
      alignLeftBtn.click();
    });
    await flushMicrotasks();

    const r1Aligned = pcbEngine.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-uuid-r1')!;
    const c1Aligned = pcbEngine.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-uuid-c1')!;
    // R1 was rotated 90° (narrower X extent) while C1 is at 0° (wider X extent), so aligning left edges
    // shifts C1 from x=40 near R1 (x=20 + 0.85 = 20.85) so their world minX edges match.
    expect(c1Aligned.xMm).toBeCloseTo(20.85, 2);
    expect(r1Aligned.xMm).toBeCloseTo(20, 2);

    await act(async () => {
      await pcbEngine.select(['fp-uuid-r1', 'fp-uuid-c1', 'fp-uuid-r2']);
    });
    await flushMicrotasks();

    act(() => {
      (container.querySelector('[data-testid="pcb3d-align-menu"]') as HTMLButtonElement).click();
    });
    const distXBtn = container.querySelector('[data-testid="pcb3d-align-distribute-x"]') as HTMLButtonElement;
    expect(distXBtn.disabled).toBe(false);
    act(() => {
      distXBtn.click();
    });
    await flushMicrotasks();
    const r1Dist = pcbEngine.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-uuid-r1')!;
    const c1Dist = pcbEngine.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-uuid-c1')!;
    const r2Dist = pcbEngine.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-uuid-r2')!;
    expect(c1Dist.xMm).toBeGreaterThan(r1Dist.xMm);
    expect(c1Dist.xMm).toBeLessThan(r2Dist.xMm);
    expect(c1Dist.xMm).toBeCloseTo((r1Dist.xMm + r2Dist.xMm) / 2, 1);
  });

  it('syncs PropertiesPanel 3D Model XYZ & side edits atomically and handles Ctrl+Z / Ctrl+Shift+Z Undo/Redo', async () => {
    const { pcbEngine } = await bootSampleProject(true);
    await act(async () => {
      await pcbEngine.select(['fp-uuid-r1']);
    });
    await flushMicrotasks();

    act(() => {
      (container.querySelector('[data-testid="viewport-mode-3d"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    const modelGroup = container.querySelector('[data-prop-group="model3d"]');
    expect(modelGroup).not.toBeNull();

    const modelPathInput = container.querySelector('input[data-prop-field="modelPath"]') as HTMLInputElement;
    expect(modelPathInput.value).toBe('models/resistor.wrl');

    const offsetXInput = container.querySelector('input[data-prop-field="modelOffsetX"]') as HTMLInputElement;
    const rotateZInput = container.querySelector('input[data-prop-field="modelRotateZ"]') as HTMLInputElement;
    const scaleYInput = container.querySelector('input[data-prop-field="modelScaleY"]') as HTMLInputElement;
    const sideSelect = container.querySelector('select[data-prop-field="side"]') as HTMLSelectElement;
    expect(offsetXInput.value).toBe('0');
    expect(sideSelect.value).toBe('F.Cu');

    // Commit modelOffsetX = 1.75 via Enter
    act(() => {
      setNativeInputValue(offsetXInput, '1.75');
      offsetXInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushMicrotasks();

    expect(pcbEngine.getPcb3dScene()!.footprints[0].models[0].offsetMm.x).toBeCloseTo(1.75, 3);
    expect(pcbEngine.isDirty()).toBe(true);

    // Commit modelRotateZ = 45 & modelScaleY = 1.5
    act(() => {
      setNativeInputValue(rotateZInput, '45');
      rotateZInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushMicrotasks();
    act(() => {
      setNativeInputValue(scaleYInput, '1.5');
      scaleYInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushMicrotasks();

    expect(pcbEngine.getPcb3dScene()!.footprints[0].models[0].rotateDeg.z).toBe(45);
    expect(pcbEngine.getPcb3dScene()!.footprints[0].models[0].scale.y).toBeCloseTo(1.5, 3);

    // Simulate external 3D gizmo commit -> PropertiesPanel updates immediately
    await act(async () => {
      await pcbEngine.setModelTransform({
        footprintId: 'fp-uuid-r1',
        modelIndex: 0,
        offsetMm: { z: 2.25 },
      });
    });
    await flushMicrotasks();

    const offsetZInput = container.querySelector('input[data-prop-field="modelOffsetZ"]') as HTMLInputElement;
    expect(offsetZInput.value).toBe('2.25');

    // Ctrl+Z Undo reverts last transform; Ctrl+Shift+Z Redo re-applies it
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true }),
      );
    });
    await flushMicrotasks();
    expect(pcbEngine.getPcb3dScene()!.footprints[0].models[0].offsetMm.z).toBe(0);
    expect((container.querySelector('input[data-prop-field="modelOffsetZ"]') as HTMLInputElement).value).toBe('0');

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Z',
          code: 'KeyZ',
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    await flushMicrotasks();
    expect(pcbEngine.getPcb3dScene()!.footprints[0].models[0].offsetMm.z).toBeCloseTo(2.25, 3);
    expect((container.querySelector('input[data-prop-field="modelOffsetZ"]') as HTMLInputElement).value).toBe('2.25');
  });

  it('cross-probes 3D PCB <-> Schematic and exposes View/Edit/Tools commands in MenuBar', async () => {
    const { pcbDoc, schDoc, pcbEngine } = await bootSampleProject(true);
    await act(async () => {
      await pcbEngine.select(['fp-uuid-r1']);
    });
    await flushMicrotasks();

    // Verify MenuBar exposes Edit -> Flip and View -> 3D Layout Editor
    const viewMenuBtn = container.querySelector('#main-menu [data-menu="view"]') as HTMLButtonElement;
    act(() => {
      viewMenuBtn.click();
    });
    expect(container.querySelector('#popup')?.textContent).toContain('3D Layout Editor');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    // Switch to 3D and click Cross-Probe to Schematic
    act(() => {
      (container.querySelector('[data-testid="viewport-mode-3d"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    act(() => {
      (container.querySelector('[data-testid="pcb3d-action-cross-probe"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks(8);

    // Active tab switched to Schematic and matching symbol selected
    expect(useWorkspaceStore.getState().activeTabId).toBe(schDoc.id);
    const schEngine = useWorkspaceStore.getState().engines.get(schDoc.id) as MockEngineAdapter;
    expect(schEngine).toBeDefined();
    expect(schEngine.getOutline().find((i) => i.id === 'sym-uuid-r1')?.selected).toBe(true);

    // Cross-probe back from Schematic C1 -> returns to PCB tab (preserved in 3D mode) and selects fp-uuid-c1
    await act(async () => {
      await schEngine.crossProbeToCounterpart(['sym-uuid-c1']);
    });
    await flushMicrotasks(8);

    expect(useWorkspaceStore.getState().activeTabId).toBe(pcbDoc.id);
    expect(container.querySelector('#stage')!.getAttribute('data-viewport-mode')).toBe('3d');
    expect(pcbEngine.getPcb3dScene()!.selectedIds).toEqual(['fp-uuid-c1']);
  });

  it('prevents stale loadAll getProperties() from overwriting newer propertiesChanged during cross-probe', async () => {
    const { pcbDoc, schDoc, pcbEngine } = await bootSampleProject(true);
    const schEngine = (await useWorkspaceStore.getState().openDocument(schDoc)) as MockEngineAdapter;
    await flushMicrotasks();

    // Schematic initially has C1 selected; switch back to PCB with R1 selected
    await act(async () => {
      await schEngine.select(['sym-uuid-c1']);
      await useWorkspaceStore.getState().openDocument(pcbDoc);
      await pcbEngine.select(['fp-uuid-r1']);
    });
    await flushMicrotasks();

    // Force the first loadAll getProperties() on schEngine to stall until after select('sym-uuid-r1') fires propertiesChanged
    const origGetProps = schEngine.getProperties.bind(schEngine);
    let releaseStaleProps!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStaleProps = resolve;
    });
    let callIdx = 0;
    vi.spyOn(schEngine, 'getProperties').mockImplementation(async (preferred) => {
      callIdx += 1;
      const res = await origGetProps(preferred);
      if (callIdx === 1) {
        await staleGate;
      }
      return res;
    });

    // Trigger cross-probe from PCB R1 -> Schematic (already open with C1 selected)
    await act(async () => {
      useWorkspaceStore.getState().setActiveTab(schDoc.id);
    });
    await act(async () => {
      await schEngine.select(['sym-uuid-r1']);
    });
    await flushMicrotasks();

    // Release the stale C1 getProperties() from loadAll AFTER propertiesChanged for R1 already fired
    await act(async () => {
      releaseStaleProps();
      await staleGate;
    });
    await flushMicrotasks();

    const refInput = container.querySelector('input[data-prop-field="ref"]') as HTMLInputElement;
    expect(refInput).not.toBeNull();
    expect(refInput.value).toBe('R1');
  });
});
