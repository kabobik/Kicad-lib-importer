import { describe, expect, it, vi } from 'vitest';
import type {
  AppearanceState,
  EngineOutlineItem,
  EngineStatus,
  ErcDrcMarker,
  PropertyContext,
  SheetTreeNode,
  ToolDef,
} from '@kicad-web-gui/protocol';
import {
  WASM_BRIDGE_PROTOCOL_VERSION,
  WasmEngineAdapter,
  WasmRuntimeUnavailableError,
  createEngineAdapter,
  type WasmBridgeEventHandler,
  type WasmBridgeModule,
} from '@kicad-web-gui/engine-wasm';

function createFakeWasmBridge(overrides: Partial<WasmBridgeModule> = {}) {
  const files = new Map<string, Uint8Array>();
  let eventHandler: WasmBridgeEventHandler | null = null;
  let chromeVisible = true;
  let dirty = false;
  let undoDepth = 0;
  let redoDepth = 0;
  let activeLayer = 'F.Cu';
  let activeTool: EngineStatus['activeTool'] = 'select';
  let value = '10k';

  const status = (): EngineStatus => ({
    coordinatesMm: { x: 12.5, y: 8.0 },
    zoom: 1.5,
    gridVisible: true,
    gridStepMm: 0.5,
    hint: activeTool === 'line' ? 'Route Track' : 'Select',
    activeTool,
    activeLayerId: activeLayer,
  });

  const appearance = (): AppearanceState => ({
    editorKind: 'pcb',
    supportsLayers: true,
    supportsOpacity: true,
    supportsNetsTab: true,
    activeLayerId: activeLayer,
    inactiveLayerMode: 'dim',
    layers: [
      { id: 'F.Cu', name: 'Top Copper', color: '#e17e73', visible: true, active: activeLayer === 'F.Cu' },
      { id: 'B.Cu', name: 'Bottom Copper', color: '#76b2e5', visible: true, active: activeLayer === 'B.Cu' },
    ],
    objects: [{ id: 'zones', label: 'Zones', visible: true, opacity: 100 }],
    nets: [{ name: '+3V3', color: '#81e1bf', ratsnestVisible: true }],
  });

  const properties = (): PropertyContext => ({
    target: 'selection',
    title: 'Capacitor C14',
    subtitle: 'KL-Capacitors:C_0805',
    alternateTargets: [{ target: 'document', label: 'panel-bp.kicad_pcb' }],
    groups: [
      {
        id: 'main',
        label: 'Properties',
        fields: [{ id: 'value', label: 'Value', kind: 'string', value }],
      },
    ],
  });

  const outline: EngineOutlineItem[] = [
    { id: 'c14', ref: 'C14', value, kind: 'footprint', selected: false },
  ];

  const tools: ToolDef[] = [
    { id: 'select', label: 'Select', icon: 'select', group: 'nav' },
    { id: 'line', label: 'Route Track', icon: 'route', group: 'edit' },
  ];

  const sheets: SheetTreeNode[] = [
    {
      instancePath: '/root/',
      parentInstancePath: null,
      sheetUuid: 'root',
      name: 'Root',
      file: 'panel-bp.kicad_sch',
      page: '1',
      depth: 0,
      children: [],
    },
  ];

  const markers: ErcDrcMarker[] = [
    {
      id: 'drc-1',
      kind: 'drc',
      severity: 'warning',
      code: 'silk_overlap',
      message: 'Silkscreen overlap near C14',
      documentPath: 'panel-bp.kicad_pcb',
      itemIds: ['c14'],
      xMm: 126.2,
      yMm: 81.1,
    },
  ];

  const bridge: WasmBridgeModule = {
    bridgeVersion: WASM_BRIDGE_PROTOCOL_VERSION,
    setEventHandler: vi.fn((h) => {
      eventHandler = h;
    }),
    writeFile: vi.fn((path, bytes) => {
      files.set(path, new Uint8Array(bytes));
    }),
    readFile: vi.fn((path) => files.get(path) ?? null),
    deleteFile: vi.fn((path) => {
      files.delete(path);
    }),
    openDocument: vi.fn(async () => true),
    closeDocument: vi.fn(),
    isBusy: vi.fn(() => false),
    setChromeVisible: vi.fn((v) => {
      chromeVisible = v;
    }),
    attachCanvas: vi.fn(),
    resizeViewport: vi.fn(),
    screenToWorldMm: vi.fn((x, y) => ({ x: x * 0.1, y: y * 0.1 })),
    zoomBy: vi.fn(),
    zoomFit: vi.fn(),
    setGrid: vi.fn(),
    getStatusJson: vi.fn(() => JSON.stringify(status())),
    getSheetTreeJson: vi.fn(() => JSON.stringify(sheets)),
    enterSheet: vi.fn(async () => true),
    select: vi.fn(),
    getOutlineJson: vi.fn(() => JSON.stringify(outline)),
    getPropertiesJson: vi.fn(() => JSON.stringify(properties())),
    setPropertyJson: vi.fn((fieldId, valueJson) => {
      if (fieldId === 'value') {
        value = JSON.parse(valueJson) as string;
        dirty = true;
        undoDepth += 1;
        redoDepth = 0;
        return true;
      }
      return false;
    }),
    getToolParamsJson: vi.fn(() => '[]'),
    setToolParamJson: vi.fn(() => true),
    getAppearanceJson: vi.fn(() => JSON.stringify(appearance())),
    setLayerVisible: vi.fn(),
    setActiveLayer: vi.fn((layerId) => {
      activeLayer = layerId;
    }),
    setInactiveLayerMode: vi.fn(),
    setObjectVisible: vi.fn(),
    setObjectOpacity: vi.fn(),
    setNetAppearanceJson: vi.fn(),
    getAvailableToolsJson: vi.fn(() => JSON.stringify(tools)),
    setTool: vi.fn((t) => {
      activeTool = t;
    }),
    cancelTool: vi.fn(() => {
      activeTool = 'select';
    }),
    runAction: vi.fn(() => true),
    placeSymbolJson: vi.fn(() => true),
    placeFootprintJson: vi.fn(() => true),
    getNetsJson: vi.fn(() => '[]'),
    highlightNet: vi.fn(),
    runERCJson: vi.fn(async () => '[]'),
    runDRCJson: vi.fn(async () => JSON.stringify(markers)),
    getMarkersJson: vi.fn(() => JSON.stringify(markers)),
    focusMarker: vi.fn(),
    exportNetlist: vi.fn(() => '(export)'),
    isDirty: vi.fn(() => dirty),
    canUndo: vi.fn(() => undoDepth > 0),
    canRedo: vi.fn(() => redoDepth > 0),
    undo: vi.fn(() => {
      if (undoDepth === 0) return false;
      undoDepth -= 1;
      redoDepth += 1;
      return true;
    }),
    redo: vi.fn(() => {
      if (redoDepth === 0) return false;
      redoDepth -= 1;
      undoDepth += 1;
      return true;
    }),
    saveModifiedPathsJson: vi.fn(async () => {
      files.set('panel-bp.kicad_pcb', new TextEncoder().encode('(kicad_pcb saved)'));
      dirty = false;
      return JSON.stringify(['panel-bp.kicad_pcb']);
    }),
    ...overrides,
  };

  return {
    bridge,
    files,
    getChromeVisible: () => chromeVisible,
    pushEvent: (name: string, payload: unknown) => eventHandler?.(name, JSON.stringify(payload)),
  };
}

describe('WasmEngineAdapter (KiCad 10.0.8 Embind Bridge v1)', () => {
  it('boots with native chrome hidden, writes project files into VFS, and handles push events', async () => {
    const fake = createFakeWasmBridge();
    const disposeHost = vi.fn();
    const adapter = createEngineAdapter('wasm', {
      kind: 'pcb',
      bridgeLoader: async () => ({ bridge: fake.bridge, canvasId: 'kicad-gal-canvas', dispose: disposeHost }),
    });
    expect(adapter).toBeInstanceOf(WasmEngineAdapter);

    const readySpy = vi.fn();
    const selectionSpy = vi.fn();
    adapter.on('ready', readySpy);
    adapter.on('selectionChanged', selectionSpy);

    const projectFiles = new Map<string, Uint8Array>([
      ['panel-bp.kicad_pro', new TextEncoder().encode('{}')],
      ['panel-bp.kicad_pcb', new TextEncoder().encode('(kicad_pcb)')],
    ]);

    await adapter.boot(projectFiles, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');

    expect(adapter.ready).toBe(true);
    expect(fake.getChromeVisible()).toBe(false);
    expect(fake.files.has('panel-bp.kicad_pcb')).toBe(true);
    expect(fake.bridge.attachCanvas).toHaveBeenCalledWith('kicad-gal-canvas', expect.any(Number), expect.any(Number), expect.any(Number));
    expect(readySpy).toHaveBeenCalledWith({ documentPath: 'panel-bp.kicad_pcb' });

    // Verify push event from C++ propagates immediately without polling
    fake.pushEvent('selectionChanged', { ids: ['c14'] });
    expect(selectionSpy).toHaveBeenCalledWith({ ids: ['c14'] });

    // Property edit -> dirty + undo + save -> FileDelta[]
    await adapter.setProperty('value', '220nF', 'selection');
    expect(adapter.isDirty()).toBe(true);
    expect(adapter.canUndo()).toBe(true);

    const deltas = await adapter.save();
    expect(deltas).toHaveLength(1);
    expect(deltas[0]?.path).toBe('panel-bp.kicad_pcb');
    expect(new TextDecoder().decode(deltas[0]?.bytes ?? new Uint8Array())).toBe('(kicad_pcb saved)');
    expect(adapter.isDirty()).toBe(false);

    // Layer & DRC bridge calls
    await adapter.setActiveLayer('B.Cu');
    expect((await adapter.getAppearance()).activeLayerId).toBe('B.Cu');
    expect(await adapter.runDRC()).toHaveLength(1);

    // Dispose tears down C++ document + iframe handle cleanly
    adapter.dispose();
    expect(adapter.ready).toBe(false);
    expect(fake.bridge.closeDocument).toHaveBeenCalled();
    expect(disposeHost).toHaveBeenCalled();
  });

  it('rejects incompatible Embind bridge protocol versions cleanly', async () => {
    const fake = createFakeWasmBridge({ bridgeVersion: 99 });
    const disposeHost = vi.fn();
    const adapter = new WasmEngineAdapter({
      kind: 'sch',
      bridgeLoader: async () => ({ bridge: fake.bridge, dispose: disposeHost }),
    });

    await expect(adapter.boot(new Map(), 'main.kicad_sch', 'sch')).rejects.toBeInstanceOf(
      WasmRuntimeUnavailableError,
    );
    expect(disposeHost).toHaveBeenCalled();
  });
});
