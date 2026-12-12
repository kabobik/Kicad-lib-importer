// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppearanceState,
  EditorKind,
  ErcDrcMarker,
  InactiveLayerMode,
  NetItem,
} from '@kicad-web-gui/protocol';
import { WasmEngineAdapter, type WasmBridgeModule } from '@kicad-web-gui/engine-wasm';

const ENGINE_HOST_HTML_PATH = path.resolve(__dirname, '../apps/web/public/engine-host.html');

interface FakeEmbindModule {
  kicadOpenFile: ReturnType<typeof vi.fn>;
  kicadOpenFileBusy: ReturnType<typeof vi.fn>;
  kicadSetChrome: ReturnType<typeof vi.fn>;
  kicadSetDarkChrome: ReturnType<typeof vi.fn>;
  kicadCollabPresenceStart: ReturnType<typeof vi.fn>;
  kicadCollabGetSelection: ReturnType<typeof vi.fn>;
  kicadPluginSelectItems: ReturnType<typeof vi.fn>;
  kicadBoardStatus: ReturnType<typeof vi.fn>;
  kicadSheetSymbols: ReturnType<typeof vi.fn>;
  kicadSheetsGetTree: ReturnType<typeof vi.fn>;
  kicadSheetsEnter: ReturnType<typeof vi.fn>;
  kicadLayersGetState: ReturnType<typeof vi.fn>;
  kicadLayersSetVisible: ReturnType<typeof vi.fn>;
  kicadLayersSetActive: ReturnType<typeof vi.fn>;
  kicadWebGetGrid: ReturnType<typeof vi.fn>;
  kicadWebSetGrid: ReturnType<typeof vi.fn>;
  kicadTestRunAction: ReturnType<typeof vi.fn>;
  kicadWebGetAppearance?: ReturnType<typeof vi.fn>;
  kicadWebSetInactiveLayerMode?: ReturnType<typeof vi.fn>;
  kicadWebSetObjectVisible?: ReturnType<typeof vi.fn>;
  kicadWebSetObjectOpacity?: ReturnType<typeof vi.fn>;
  kicadWebSetNetAppearance?: ReturnType<typeof vi.fn>;
  kicadWebGetNets?: ReturnType<typeof vi.fn>;
  kicadSheetNets?: ReturnType<typeof vi.fn>;
  kicadWebHighlightNet?: ReturnType<typeof vi.fn>;
  kicadWebResolveCrossProbeIds?: ReturnType<typeof vi.fn>;
  kicadWebMapIdsForBoardSelect?: ReturnType<typeof vi.fn>;
  kicadWebRunDRC?: ReturnType<typeof vi.fn>;
  kicadWebRunERC?: ReturnType<typeof vi.fn>;
  kicadWebGetMarkers?: ReturnType<typeof vi.fn>;
  kicadWebFocusMarker?: ReturnType<typeof vi.fn>;
  kicadWebScreenToWorldMm?: ReturnType<typeof vi.fn>;
}

interface HostWindow extends Window {
  KiCadWebHost?: {
    load(wasmScriptUrl: string, kind: EditorKind): Promise<WasmBridgeModule>;
    dispose?(): void;
  };
  Module?: Record<string, unknown>;
  FS?: unknown;
  wxElementRegistry?: {
    findAll(opts: { visible?: boolean }): Array<{ typeName: string; name: string }>;
  };
  kicadCollab?: {
    onItems(): void;
    onSave(): void;
    onLayersState(jsonStr: string): void;
    onAppearanceState(jsonStr: string): void;
    onMarkersState(jsonStr: string): void;
    onSelection(): void;
    onPropertiesState(jsonStr: string): void;
    onGridState(jsonStr: string): void;
    onCursor(x: number, y: number): void;
    onViewport(cx: number, cy: number, scale: number): void;
    onSheetChanged(file: string): void;
    onSheetsState(jsonStr: string): void;
  };
}

function createFakeDisk() {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/']);

  const ensureDir = (dir: string) => {
    const parts = dir.split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur += '/' + p;
      dirs.add(cur);
    }
  };

  return {
    files,
    mkdirTree: vi.fn((dir: string) => ensureDir(dir)),
    writeFile: vi.fn((filePath: string, bytes: Uint8Array | string) => {
      const idx = filePath.lastIndexOf('/');
      if (idx > 0) ensureDir(filePath.slice(0, idx));
      const encoded = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : new Uint8Array(bytes);
      files.set(filePath, encoded);
    }),
    readFile: vi.fn((filePath: string) => files.get(filePath) ?? new Uint8Array()),
    unlink: vi.fn((filePath: string) => {
      files.delete(filePath);
    }),
    symlink: vi.fn((target: string, linkPath: string) => {
      const data = files.get(target) ?? new Uint8Array();
      files.set(linkPath, new Uint8Array(data));
    }),
    analyzePath: vi.fn((filePath: string) => ({ exists: files.has(filePath) || dirs.has(filePath) })),
    readdir: vi.fn(() => ['.', '..']),
    lstat: vi.fn(() => ({ mode: 0o100644 })),
    isDir: vi.fn(() => false),
    isFile: vi.fn(() => true),
  };
}

function extractHostScript(): string {
  const html = fs.readFileSync(ENGINE_HOST_HTML_PATH, 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!match?.[1]) {
    throw new Error('Could not locate inline <script> in engine-host.html');
  }
  return match[1];
}

function makeDefaultAppearance(kind: EditorKind): AppearanceState {
  if (kind === 'pcb') {
    return {
      editorKind: 'pcb',
      supportsLayers: true,
      supportsOpacity: true,
      supportsNetsTab: true,
      activeLayerId: 'F.Cu',
      inactiveLayerMode: 'dim',
      layers: [
        { id: 'F.Cu', name: 'Top Copper', color: '#c83434', visible: true, active: true },
        { id: 'B.Cu', name: 'Bottom Copper', color: '#3b6db3', visible: true, active: false },
      ],
      objects: [
        { id: 'tracks', label: 'Tracks', visible: true, opacity: 100 },
        { id: 'vias', label: 'Vias', visible: true, opacity: 90 },
        { id: 'pads', label: 'Pads', visible: true, opacity: 80 },
        { id: 'zones', label: 'Zones', visible: true, opacity: 75 },
        { id: 'references', label: 'References', visible: true },
        { id: 'values', label: 'Values', visible: true },
        { id: 'footprintText', label: 'Footprint Text', visible: true },
        { id: 'ratsnest', label: 'Ratsnest', visible: true },
        { id: 'grid', label: 'Grid', visible: true },
      ],
      nets: [
        { name: 'VCC_3V3', color: '#e17e73', ratsnestVisible: true },
        { name: 'GND', color: '#81e1bf', ratsnestVisible: false },
      ],
    };
  }
  if (kind === 'fp') {
    return {
      editorKind: 'fp',
      supportsLayers: true,
      supportsOpacity: true,
      supportsNetsTab: false,
      activeLayerId: 'F.Cu',
      inactiveLayerMode: 'normal',
      layers: [
        { id: 'F.Cu', name: 'F.Cu', color: '#c83434', visible: true, active: true },
        { id: 'F.Fab', name: 'F.Fab', color: '#afafaf', visible: true, active: false },
      ],
      objects: [
        { id: 'pads', label: 'Pads', visible: true, opacity: 100 },
        { id: 'references', label: 'References', visible: true },
        { id: 'values', label: 'Values', visible: true },
        { id: 'footprintText', label: 'Footprint Text', visible: true },
        { id: 'grid', label: 'Grid', visible: true },
      ],
      nets: [],
    };
  }
  if (kind === 'sch') {
    return {
      editorKind: 'sch',
      supportsLayers: false,
      supportsOpacity: false,
      supportsNetsTab: true,
      layers: [],
      objects: [
        { id: 'grid', label: 'Grid', visible: true },
        { id: 'hiddenPins', label: 'Hidden Pins', visible: false },
        { id: 'hiddenFields', label: 'Hidden Fields', visible: false },
        { id: 'directives', label: 'Directives', visible: true },
        { id: 'ercErrors', label: 'ERC Errors', visible: true, group: 'ercMarkers' },
        { id: 'ercWarnings', label: 'ERC Warnings', visible: true, group: 'ercMarkers' },
        { id: 'ercExclusions', label: 'ERC Exclusions', visible: false, group: 'ercMarkers' },
      ],
      nets: [],
    };
  }
  return {
    editorKind: 'sym',
    supportsLayers: false,
    supportsOpacity: false,
    supportsNetsTab: false,
    layers: [],
    objects: [
      { id: 'grid', label: 'Grid', visible: true },
      { id: 'pinTypes', label: 'Pin Electrical Types', visible: true },
      { id: 'hiddenPins', label: 'Hidden Pins', visible: false },
      { id: 'hiddenFields', label: 'Hidden Fields', visible: false },
    ],
    nets: [],
  };
}

interface HostHarness {
  adapter: WasmEngineAdapter;
  bridge: WasmBridgeModule;
  mod: FakeEmbindModule;
  win: HostWindow;
  setAppearanceState: (next: AppearanceState) => void;
  setSelection: (ids: string[]) => void;
}

async function bootHostWithFakeModule(
  kind: EditorKind,
  entryPath: string,
  customizeModule?: (mod: FakeEmbindModule, state: {
    getAppearance: () => AppearanceState;
    setAppearance: (a: AppearanceState) => void;
    getSelection: () => string[];
    setSelection: (ids: string[]) => void;
    win: HostWindow;
  }) => void,
): Promise<HostHarness> {
  const win = window as unknown as HostWindow;
  document.body.innerHTML =
    '<div id="main-window"><canvas id="canvas" tabindex="0"></canvas></div>' +
    '<div id="window-container"></div>' +
    '<output id="loading"></output>';

  const disk = createFakeDisk();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    })),
  );

  let appearanceState = makeDefaultAppearance(kind);
  let selectionIds: string[] = [];
  let gridVisible = true;
  let markersState: ErcDrcMarker[] = [];

  const mod: FakeEmbindModule = {
    kicadOpenFile: vi.fn(async () => true),
    kicadOpenFileBusy: vi.fn(() => false),
    kicadSetChrome: vi.fn(),
    kicadSetDarkChrome: vi.fn(),
    kicadCollabPresenceStart: vi.fn(),
    kicadCollabGetSelection: vi.fn(() => JSON.stringify(selectionIds)),
    kicadPluginSelectItems: vi.fn((idsJson: string) => {
      selectionIds = JSON.parse(idsJson) as string[];
    }),
    kicadBoardStatus: vi.fn(() =>
      JSON.stringify({
        footprints: [
          { uuid: 'fp-uuid-1', ref: 'U1', value: 'ESP32' },
          { uuid: 'fp-uuid-2', ref: 'R1', value: '10k' },
        ],
      }),
    ),
    kicadSheetSymbols: vi.fn(() =>
      JSON.stringify([
        { uuid: 'sym-uuid-1', ref: 'U1', value: 'ESP32' },
        { uuid: 'sym-uuid-2', ref: 'R1', value: '10k' },
      ]),
    ),
    kicadSheetsGetTree: vi.fn(() =>
      JSON.stringify({
        current: '/root/',
        sheets: [{ path: '/root/', parent: null, uuid: 'root', name: 'Root', file: entryPath, page: '1', depth: 0 }],
      }),
    ),
    kicadSheetsEnter: vi.fn(() => true),
    kicadLayersGetState: vi.fn(() =>
      JSON.stringify({
        active: 0,
        layers: appearanceState.layers.map((l, idx) => ({
          id: idx,
          canonical: l.id,
          name: l.name,
          color: l.color,
          visible: l.visible,
        })),
      }),
    ),
    kicadLayersSetVisible: vi.fn(() => true),
    kicadLayersSetActive: vi.fn(() => true),
    kicadWebGetGrid: vi.fn(() => JSON.stringify({ visible: gridVisible, stepMm: 0.5 })),
    kicadWebSetGrid: vi.fn((vis: boolean) => {
      gridVisible = vis;
      return true;
    }),
    kicadTestRunAction: vi.fn(() => true),
    kicadWebGetAppearance: vi.fn(() => JSON.stringify(appearanceState)),
    kicadWebSetInactiveLayerMode: vi.fn(() => true),
    kicadWebSetObjectVisible: vi.fn((objectId: string, vis: boolean) => {
      if (objectId === 'grid') gridVisible = vis;
      return true;
    }),
    kicadWebSetObjectOpacity: vi.fn(() => true),
    kicadWebSetNetAppearance: vi.fn(() => true),
    kicadWebGetNets: vi.fn(() => '[]'),
    kicadSheetNets: vi.fn(() => '[]'),
    kicadWebHighlightNet: vi.fn(() => true),
    kicadWebResolveCrossProbeIds: vi.fn((idsJson: string) => idsJson),
    kicadWebMapIdsForBoardSelect: vi.fn((idsJson: string) => idsJson),
    kicadWebRunDRC: vi.fn(() => {
      queueMicrotask(() => win.kicadCollab?.onMarkersState(JSON.stringify(markersState)));
      return true;
    }),
    kicadWebRunERC: vi.fn(() => {
      queueMicrotask(() => win.kicadCollab?.onMarkersState(JSON.stringify(markersState)));
      return true;
    }),
    kicadWebGetMarkers: vi.fn(() => JSON.stringify(markersState)),
    kicadWebFocusMarker: vi.fn(() => true),
    kicadWebScreenToWorldMm: vi.fn((vx: number, vy: number) => JSON.stringify({ x: vx * 0.25, y: vy * 0.25 })),
  };

  if (customizeModule) {
    customizeModule(mod, {
      getAppearance: () => appearanceState,
      setAppearance: (a) => {
        appearanceState = a;
      },
      getSelection: () => selectionIds,
      setSelection: (ids) => {
        selectionIds = ids;
      },
      win,
    });
  }

  const origAppend = document.head.appendChild.bind(document.head);
  vi.spyOn(document.head, 'appendChild').mockImplementation(((node: Node): Node => {
    if ((node as unknown as HTMLElement).tagName === 'SCRIPT') {
      const scriptEl = node as unknown as HTMLScriptElement;
      if (scriptEl.src.endsWith('kicad_editor.js')) {
        win.FS = disk;
        win.wxElementRegistry = {
          findAll: () => [{ typeName: 'KiCadTopFrame', name: 'KiCadTopFrame' }],
        };
        if (win.Module) {
          Object.assign(win.Module, mod);
          const preRun = win.Module.preRun;
          if (Array.isArray(preRun)) {
            for (const fn of preRun) {
              if (typeof fn === 'function') fn();
            }
          }
        }
      }
      queueMicrotask(() => {
        scriptEl.onload?.(new Event('load'));
      });
      return node;
    }
    return origAppend(node);
  }) as typeof document.head.appendChild);

  // Evaluate the real <script> from engine-host.html
  const runHostScript = new Function(extractHostScript());
  runHostScript();

  let capturedBridge: WasmBridgeModule | null = null;
  const adapter = new WasmEngineAdapter({
    kind,
    wasmUrl: 'http://localhost/engine/kicad_engine.js',
    hostPageUrl: 'http://localhost/engine-host.html',
    bridgeLoader: async (req) => {
      const bridge = await win.KiCadWebHost!.load(req.wasmUrl, req.kind);
      capturedBridge = bridge;
      return {
        bridge,
        canvasId: 'canvas',
        dispose: () => win.KiCadWebHost?.dispose?.(),
      };
    },
  });

  const files = new Map<string, Uint8Array>([
    [entryPath, new TextEncoder().encode('(kicad_doc)')],
  ]);
  await adapter.boot(files, entryPath, kind);

  return {
    adapter,
    bridge: capturedBridge!,
    mod: (win.Module as unknown as FakeEmbindModule) ?? mod,
    win,
    setAppearanceState: (next) => {
      appearanceState = next;
    },
    setSelection: (ids) => {
      selectionIds = ids;
    },
  };
}

describe('Stage 1B Bridge Integration (engine-host.html + WasmEngineAdapter)', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    const win = window as unknown as HostWindow;
    win.KiCadWebHost?.dispose?.();
    delete win.KiCadWebHost;
    delete win.FS;
    delete win.wxElementRegistry;
  });

  describe('1. Appearance across pcb, fp, sch, and sym', () => {
    it.each<{
      kind: EditorKind;
      entry: string;
      supportsLayers: boolean;
      supportsOpacity: boolean;
      supportsNetsTab: boolean;
      expectedObjectIds: string[];
    }>([
      {
        kind: 'pcb',
        entry: 'board.kicad_pcb',
        supportsLayers: true,
        supportsOpacity: true,
        supportsNetsTab: true,
        expectedObjectIds: [
          'tracks',
          'vias',
          'pads',
          'zones',
          'references',
          'values',
          'footprintText',
          'ratsnest',
          'grid',
        ],
      },
      {
        kind: 'fp',
        entry: 'part.kicad_mod',
        supportsLayers: true,
        supportsOpacity: true,
        supportsNetsTab: false,
        expectedObjectIds: ['pads', 'references', 'values', 'footprintText', 'grid'],
      },
      {
        kind: 'sch',
        entry: 'main.kicad_sch',
        supportsLayers: false,
        supportsOpacity: false,
        supportsNetsTab: true,
        expectedObjectIds: [
          'grid',
          'hiddenPins',
          'hiddenFields',
          'directives',
          'ercErrors',
          'ercWarnings',
          'ercExclusions',
        ],
      },
      {
        kind: 'sym',
        entry: 'lib.kicad_sym',
        supportsLayers: false,
        supportsOpacity: false,
        supportsNetsTab: false,
        expectedObjectIds: ['grid', 'pinTypes', 'hiddenPins', 'hiddenFields'],
      },
    ])(
      'reads live kicadWebGetAppearance for $kind with valid capabilities, object IDs, and #rrggbb colors',
      async ({ kind, entry, supportsLayers, supportsOpacity, supportsNetsTab, expectedObjectIds }) => {
        const harness = await bootHostWithFakeModule(kind, entry);
        cleanups.push(() => harness.adapter.dispose());

        const state = await harness.adapter.getAppearance();
        expect(harness.mod.kicadWebGetAppearance).toHaveBeenCalled();
        expect(state.editorKind).toBe(kind);
        expect(state.supportsLayers).toBe(supportsLayers);
        expect(state.supportsOpacity).toBe(supportsOpacity);
        expect(state.supportsNetsTab).toBe(supportsNetsTab);
        expect(state.objects.map((o) => o.id)).toEqual(expectedObjectIds);

        for (const layer of state.layers) {
          expect(layer.color).toMatch(/^#[0-9a-fA-F]{6}$/);
        }
        for (const net of state.nets) {
          expect(net.color).toMatch(/^#[0-9a-fA-F]{6}$/);
        }
      },
    );

    it('forwards setInactiveLayerMode with optimistic override and clears stale cache on C++ push events', async () => {
      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb');
      cleanups.push(() => harness.adapter.dispose());

      const pushedStates: AppearanceState[] = [];
      harness.adapter.on('appearanceChanged', ({ state }) => pushedStates.push(state));

      const modes: InactiveLayerMode[] = ['normal', 'dim', 'hide'];
      for (const mode of modes) {
        await harness.adapter.setInactiveLayerMode(mode);
        expect(harness.mod.kicadWebSetInactiveLayerMode).toHaveBeenCalledWith(mode);
        // Immediate read reflects optimistic pending override before C++ updates
        expect((await harness.adapter.getAppearance()).inactiveLayerMode).toBe(mode);
      }

      // 1) Clearing via onAppearanceState
      const cppState1 = { ...makeDefaultAppearance('pcb'), inactiveLayerMode: 'normal' as const };
      harness.setAppearanceState(cppState1);
      harness.win.kicadCollab!.onAppearanceState(JSON.stringify(cppState1));
      expect((await harness.adapter.getAppearance()).inactiveLayerMode).toBe('normal');

      // 2) Clearing via onLayersState
      await harness.adapter.setInactiveLayerMode('hide');
      expect((await harness.adapter.getAppearance()).inactiveLayerMode).toBe('hide');
      const cppState2 = { ...makeDefaultAppearance('pcb'), inactiveLayerMode: 'dim' as const };
      harness.setAppearanceState(cppState2);
      harness.win.kicadCollab!.onLayersState(harness.mod.kicadLayersGetState());
      expect((await harness.adapter.getAppearance()).inactiveLayerMode).toBe('dim');

      // 3) Clearing via onGridState
      await harness.adapter.setInactiveLayerMode('hide');
      expect((await harness.adapter.getAppearance()).inactiveLayerMode).toBe('hide');
      const cppState3 = { ...makeDefaultAppearance('pcb'), inactiveLayerMode: 'normal' as const };
      harness.setAppearanceState(cppState3);
      harness.win.kicadCollab!.onGridState(JSON.stringify({ visible: false, stepMm: 1.0 }));
      expect((await harness.adapter.getAppearance()).inactiveLayerMode).toBe('normal');
      expect(pushedStates.length).toBeGreaterThanOrEqual(3);
    });

    it('forwards setObjectVisible, refreshes status on grid, and falls back to legacy grid control when absent', async () => {
      const harness = await bootHostWithFakeModule('sch', 'main.kicad_sch');
      cleanups.push(() => harness.adapter.dispose());

      const statusEvents: boolean[] = [];
      harness.adapter.on('statusChanged', (s) => statusEvents.push(s.gridVisible));

      await harness.adapter.setObjectVisible('hiddenPins', true);
      expect(harness.mod.kicadWebSetObjectVisible).toHaveBeenCalledWith('hiddenPins', true);
      expect(
        (await harness.adapter.getAppearance()).objects.find((o) => o.id === 'hiddenPins')?.visible,
      ).toBe(true);

      await harness.adapter.setObjectVisible('grid', false);
      expect(harness.mod.kicadWebSetObjectVisible).toHaveBeenCalledWith('grid', false);
      expect(harness.adapter.getStatus().gridVisible).toBe(false);
      expect(statusEvents).toContain(false);

      // Legacy fallback when kicadWebSetObjectVisible is absent
      const legacyHarness = await bootHostWithFakeModule('pcb', 'legacy.kicad_pcb', (mod) => {
        delete mod.kicadWebSetObjectVisible;
        delete mod.kicadWebGetAppearance;
      });
      cleanups.push(() => legacyHarness.adapter.dispose());

      await legacyHarness.adapter.setObjectVisible('grid', false);
      expect(legacyHarness.mod.kicadWebSetGrid).toHaveBeenCalledWith(false, -1);
      expect(legacyHarness.adapter.getStatus().gridVisible).toBe(false);

      // Action fallback when both kicadWebSetObjectVisible and kicadWebSetGrid are absent
      const actionHarness = await bootHostWithFakeModule('pcb', 'legacy2.kicad_pcb', (mod) => {
        delete mod.kicadWebSetObjectVisible;
        delete mod.kicadWebSetGrid;
        delete mod.kicadWebGetAppearance;
      });
      cleanups.push(() => actionHarness.adapter.dispose());

      await actionHarness.adapter.setObjectVisible('grid', false);
      expect(actionHarness.mod.kicadTestRunAction).toHaveBeenCalledWith('common.Control.toggleGrid');
    });

    it('preserves pendingGrid.visible on deferred kicadWebSetObjectVisible("grid", false) until onGridState reconciles', async () => {
      let cppGridVisible = true;
      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        mod.kicadWebGetGrid = vi.fn(() => JSON.stringify({ visible: cppGridVisible, stepMm: 0.5 }));
        // Deferred C++ coroutine: returns true without mutating cppGridVisible yet
        mod.kicadWebSetObjectVisible = vi.fn(() => true);
      });
      cleanups.push(() => harness.adapter.dispose());

      await harness.adapter.setObjectVisible('grid', false);
      // Immediate status reflects pendingGrid.visible === false despite kicadWebGetGrid() still returning true
      expect(harness.adapter.getStatus().gridVisible).toBe(false);

      // C++ coroutine completes and pushes onGridState({ visible: true }) -> clears pendingGrid and reconciles
      cppGridVisible = true;
      harness.win.kicadCollab!.onGridState(JSON.stringify({ visible: true, stepMm: 0.5 }));
      expect(harness.adapter.getStatus().gridVisible).toBe(true);
    });

    it('clamps/rounds setObjectOpacity to 0..100 and forwards setNetAppearance', async () => {
      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb');
      cleanups.push(() => harness.adapter.dispose());

      await harness.adapter.setObjectOpacity('tracks', 135.7);
      expect(harness.mod.kicadWebSetObjectOpacity).toHaveBeenCalledWith('tracks', 100);
      expect((await harness.adapter.getAppearance()).objects.find((o) => o.id === 'tracks')?.opacity).toBe(100);

      await harness.adapter.setObjectOpacity('pads', -12.4);
      expect(harness.mod.kicadWebSetObjectOpacity).toHaveBeenCalledWith('pads', 0);

      await harness.adapter.setObjectOpacity('zones', 42.6);
      expect(harness.mod.kicadWebSetObjectOpacity).toHaveBeenCalledWith('zones', 43);
      expect((await harness.adapter.getAppearance()).objects.find((o) => o.id === 'zones')?.opacity).toBe(43);

      await harness.adapter.setNetAppearance('VCC_3V3', { color: '#ff5500', ratsnestVisible: false });
      expect(harness.mod.kicadWebSetNetAppearance).toHaveBeenCalledWith(
        'VCC_3V3',
        JSON.stringify({ color: '#ff5500', ratsnestVisible: false }),
      );
      const updatedNet = (await harness.adapter.getAppearance()).nets.find((n) => n.name === 'VCC_3V3');
      expect(updatedNet).toEqual({ name: 'VCC_3V3', color: '#ff5500', ratsnestVisible: false });

      // C++ push clears pending net/opacity overrides
      const liveState = makeDefaultAppearance('pcb');
      harness.setAppearanceState(liveState);
      harness.win.kicadCollab!.onAppearanceState(JSON.stringify(liveState));
      expect((await harness.adapter.getAppearance()).objects.find((o) => o.id === 'zones')?.opacity).toBe(75);
      expect((await harness.adapter.getAppearance()).nets.find((n) => n.name === 'VCC_3V3')?.color).toBe('#e17e73');
    });
  });

  describe('2. Nets, Highlight & Bidirectional Cross-Probe', () => {
    it('returns full NetItem[] metrics on PCB from kicadWebGetNets', async () => {
      const pcbNets: NetItem[] = [
        {
          name: 'VCC_3V3',
          netClass: 'Power',
          trackLengthMm: 42.5,
          viaCount: 3,
          padCount: 5,
          pins: [
            {
              sheetPath: 'power.kicad_sch',
              sheetName: 'power.kicad_sch',
              itemId: 'fp-uuid-1',
              ref: 'U1',
              pinNumber: '1',
            },
          ],
        },
      ];
      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        mod.kicadWebGetNets = vi.fn(() => JSON.stringify(pcbNets));
      });
      cleanups.push(() => harness.adapter.dispose());

      const nets = await harness.adapter.getNets();
      expect(harness.mod.kicadWebGetNets).toHaveBeenCalled();
      expect(nets).toEqual(pcbNets);
    });

    it('maps schematic kicadSheetNets ({ net, pins }) onto NetItem[] for the active sheet', async () => {
      const harness = await bootHostWithFakeModule('sch', 'root.kicad_sch', (mod) => {
        mod.kicadSheetNets = vi.fn(() =>
          JSON.stringify([
            {
              net: 'SDA',
              pins: [
                { uuid: 'sym-uuid-1', ref: 'U1', pin: '4', name: 'GPIO4_SDA' },
                { uuid: 'sym-uuid-2', ref: 'R1', pin: '2', name: '' },
              ],
            },
            'GND',
          ]),
        );
      });
      cleanups.push(() => harness.adapter.dispose());

      // Switch active sheet via onSheetChanged with WORK_ROOT prefix
      harness.win.kicadCollab!.onSheetChanged('/home/kicad/documents/kicad/10.0/projects/work/sheets/power.kicad_sch');

      const nets = await harness.adapter.getNets();
      expect(harness.mod.kicadSheetNets).toHaveBeenCalled();
      expect(nets).toEqual([
        {
          name: 'SDA',
          netClass: 'Default',
          trackLengthMm: 0,
          viaCount: 0,
          padCount: 2,
          pins: [
            {
              sheetPath: 'sheets/power.kicad_sch',
              sheetName: 'sheets/power.kicad_sch',
              itemId: 'sym-uuid-1',
              ref: 'U1',
              pinNumber: '4',
              signal: 'GPIO4_SDA',
            },
            {
              sheetPath: 'sheets/power.kicad_sch',
              sheetName: 'sheets/power.kicad_sch',
              itemId: 'sym-uuid-2',
              ref: 'R1',
              pinNumber: '2',
              signal: '',
            },
          ],
        },
        {
          name: 'GND',
          netClass: 'Default',
          trackLengthMm: 0,
          viaCount: 0,
          padCount: 0,
          pins: [],
        },
      ]);
    });

    it('forwards highlightNet(name) and highlightNet(null) to kicadWebHighlightNet', async () => {
      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb');
      cleanups.push(() => harness.adapter.dispose());

      await harness.adapter.highlightNet('VCC_3V3');
      expect(harness.mod.kicadWebHighlightNet).toHaveBeenCalledWith('VCC_3V3');

      await harness.adapter.highlightNet(null);
      expect(harness.mod.kicadWebHighlightNet).toHaveBeenCalledWith('');
    });

    it('resolves PCB -> SCH cross-probe IDs via kicadWebResolveCrossProbeIds and maps SCH -> PCB select IDs via kicadWebMapIdsForBoardSelect', async () => {
      // SCH -> PCB: schematic emits crossProbe with targetKind='pcb'
      const schHarness = await bootHostWithFakeModule('sch', 'root.kicad_sch');
      cleanups.push(() => schHarness.adapter.dispose());
      const schCrossProbes: Array<{ targetKind: EditorKind; itemIds: string[]; netName?: string }> = [];
      schHarness.adapter.on('crossProbe', (ev) => schCrossProbes.push(ev));
      await schHarness.adapter.crossProbeToCounterpart(['sym-uuid-1'], 'VCC_3V3');
      expect(schCrossProbes).toEqual([
        { targetKind: 'pcb', itemIds: ['sym-uuid-1'], netName: 'VCC_3V3' },
      ]);

      // PCB frame (in its own iframe in browser, here booted on window.Module)
      const pcbHarness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        mod.kicadWebResolveCrossProbeIds = vi.fn((idsJson: string) => {
          const ids = JSON.parse(idsJson) as string[];
          return JSON.stringify(ids.map((id) => (id === 'fp-uuid-1' ? 'sym-uuid-1' : id)));
        });
        mod.kicadWebMapIdsForBoardSelect = vi.fn((idsJson: string) => {
          const ids = JSON.parse(idsJson) as string[];
          return JSON.stringify(ids.map((id) => (id === 'sym-uuid-1' ? 'fp-uuid-1' : id)));
        });
      });
      cleanups.push(() => pcbHarness.adapter.dispose());

      const pcbCrossProbes: Array<{ targetKind: EditorKind; itemIds: string[]; netName?: string }> = [];
      pcbHarness.adapter.on('crossProbe', (ev) => pcbCrossProbes.push(ev));

      // PCB -> SCH: footprint UUID mapped to schematic symbol UUID before emitting crossProbe
      await pcbHarness.adapter.crossProbeToCounterpart(['fp-uuid-1'], 'VCC_3V3');
      expect(pcbHarness.mod.kicadWebResolveCrossProbeIds).toHaveBeenCalledWith(JSON.stringify(['fp-uuid-1']));
      expect(pcbCrossProbes).toEqual([
        { targetKind: 'sch', itemIds: ['sym-uuid-1'], netName: 'VCC_3V3' },
      ]);

      // Board select() maps incoming SCH symbol UUID -> footprint UUID
      await pcbHarness.adapter.select(schCrossProbes[0]!.itemIds);
      expect(pcbHarness.mod.kicadWebMapIdsForBoardSelect).toHaveBeenCalledWith(JSON.stringify(['sym-uuid-1']));
      expect(pcbHarness.mod.kicadPluginSelectItems).toHaveBeenCalledWith(JSON.stringify(['fp-uuid-1']));
    });
  });

  describe('3. ERC / DRC, Markers & Atomic focusMarker', () => {
    it('runs DRC on PCB, awaits onMarkersState, caches markers, emits markersChanged, and handles failure safely', async () => {
      const drcMarkers: ErcDrcMarker[] = [
        {
          id: 'drc-1',
          kind: 'drc',
          severity: 'error',
          code: 'clearance',
          message: 'Clearance violation between U1 and track',
          documentPath: 'board.kicad_pcb',
          itemIds: ['fp-uuid-1'],
          xMm: 102.5,
          yMm: 54.25,
        },
      ];

      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod, state) => {
        mod.kicadWebRunDRC = vi.fn(() => {
          queueMicrotask(() => state.win.kicadCollab?.onMarkersState(JSON.stringify(drcMarkers)));
          return true;
        });
        mod.kicadWebGetMarkers = vi.fn(() => JSON.stringify(drcMarkers));
      });
      cleanups.push(() => harness.adapter.dispose());

      const markerEvents: ErcDrcMarker[][] = [];
      harness.adapter.on('markersChanged', ({ markers }) => markerEvents.push(markers));

      const result = await harness.adapter.runDRC();
      expect(harness.mod.kicadWebRunDRC).toHaveBeenCalledTimes(1);
      expect(result).toEqual(drcMarkers);
      expect(harness.adapter.getMarkers()).toEqual(drcMarkers);
      expect(markerEvents).toContainEqual(drcMarkers);

      // getMarkersJson reads live kicadWebGetMarkers
      expect(JSON.parse(harness.bridge.getMarkersJson())).toEqual(drcMarkers);

      // Unsupported runERC on PCB resolves cleanly to []
      expect(await harness.adapter.runERC()).toEqual([]);

      // Failure return (false) from kicadWebRunDRC resolves safely to []
      harness.mod.kicadWebRunDRC!.mockImplementationOnce(() => false);
      expect(await harness.adapter.runDRC()).toEqual([]);
    });

    it('runs ERC on SCH and executes atomic focusMarker with (xMm, yMm, itemIdsJson, instancePath)', async () => {
      const ercMarkers: ErcDrcMarker[] = [
        {
          id: 'erc-1',
          kind: 'erc',
          severity: 'warning',
          code: 'pin_not_connected',
          message: 'Unconnected pin on U1',
          documentPath: 'sheets/power.kicad_sch',
          instancePath: '/root/power/',
          itemIds: ['sym-uuid-1'],
          xMm: 45.75,
          yMm: 88.5,
        },
      ];

      const harness = await bootHostWithFakeModule('sch', 'root.kicad_sch', (mod, state) => {
        mod.kicadWebRunERC = vi.fn(() => {
          queueMicrotask(() => state.win.kicadCollab?.onMarkersState(JSON.stringify(ercMarkers)));
          return true;
        });
        mod.kicadWebGetMarkers = vi.fn(() => JSON.stringify(ercMarkers));
        mod.kicadWebFocusMarker = vi.fn((_x: number, _y: number, itemIdsJson: string) => {
          state.setSelection(JSON.parse(itemIdsJson) as string[]);
          return true;
        });
      });
      cleanups.push(() => harness.adapter.dispose());

      const selectionEvents: string[][] = [];
      const statusEvents: number[] = [];
      harness.adapter.on('selectionChanged', ({ ids }) => selectionEvents.push(ids));
      harness.adapter.on('statusChanged', () => statusEvents.push(Date.now()));

      const markers = await harness.adapter.runERC();
      expect(harness.mod.kicadWebRunERC).toHaveBeenCalledTimes(1);
      expect(markers).toEqual(ercMarkers);

      // Unsupported runDRC on SCH resolves safely to []
      expect(await harness.adapter.runDRC()).toEqual([]);

      // Atomic focusMarker passes all 4 arguments directly without separate kicadSheetsEnter
      await harness.adapter.focusMarker('erc-1');
      expect(harness.mod.kicadSheetsEnter).not.toHaveBeenCalled();
      expect(harness.mod.kicadWebFocusMarker).toHaveBeenCalledWith(
        45.75,
        88.5,
        JSON.stringify(['sym-uuid-1']),
        '/root/power/',
      );
      expect(selectionEvents).toContainEqual(['sym-uuid-1']);
      expect(statusEvents.length).toBeGreaterThan(0);

      // Failure return (false) from kicadWebRunERC resolves safely to []
      harness.mod.kicadWebRunERC!.mockImplementationOnce(() => false);
      expect(await harness.adapter.runERC()).toEqual([]);

      // focusMarker refreshes via getMarkersJson when lastMarkers is not yet populated
      const freshHarness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        const marker: ErcDrcMarker = {
          id: 'drc-99',
          kind: 'drc',
          severity: 'error',
          code: 'short',
          message: 'Shorted pads',
          documentPath: 'board.kicad_pcb',
          itemIds: ['fp-uuid-2'],
          xMm: 12.5,
          yMm: 34.5,
        };
        let booted = false;
        mod.kicadWebGetMarkers = vi.fn(() => {
          if (!booted) {
            booted = true;
            return '[]';
          }
          return JSON.stringify([marker]);
        });
      });
      cleanups.push(() => freshHarness.adapter.dispose());
      await freshHarness.adapter.focusMarker('drc-99');
      expect(freshHarness.mod.kicadWebFocusMarker).toHaveBeenCalledWith(
        12.5,
        34.5,
        JSON.stringify(['fp-uuid-2']),
        '',
      );
    });

    it('settles concurrent runDRC calls on single onMarkersState push and resolves pending runERC to [] on closeDocument()', async () => {
      const drcMarkers: ErcDrcMarker[] = [
        {
          id: 'drc-concurrent',
          kind: 'drc',
          severity: 'warning',
          code: 'silk',
          message: 'Silk overlap',
          documentPath: 'board.kicad_pcb',
          itemIds: [],
          xMm: 10,
          yMm: 20,
        },
      ];

      const pcbHarness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        // Return true without auto-firing onMarkersState so both calls stay pending concurrently
        mod.kicadWebRunDRC = vi.fn(() => true);
      });
      cleanups.push(() => pcbHarness.adapter.dispose());

      const p1 = pcbHarness.adapter.runDRC();
      const p2 = pcbHarness.adapter.runDRC();
      pcbHarness.win.kicadCollab!.onMarkersState(JSON.stringify(drcMarkers));
      await expect(Promise.all([p1, p2])).resolves.toEqual([drcMarkers, drcMarkers]);

      // Pending runERC promise settles immediately to [] when closeDocument() is called
      const schHarness = await bootHostWithFakeModule('sch', 'root.kicad_sch', (mod) => {
        mod.kicadWebRunERC = vi.fn(() => true);
      });
      cleanups.push(() => schHarness.adapter.dispose());

      const pendingErc = schHarness.adapter.runERC();
      schHarness.bridge.closeDocument();
      await expect(pendingErc).resolves.toEqual([]);
    });
  });

  describe('4. Coordinate Conversion (screenToWorldMm)', () => {
    it('forwards logical CSS coordinates without DPR scaling and handles invalid/missing responses', async () => {
      const origDprDesc = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
      Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
      cleanups.push(() => {
        if (origDprDesc) {
          Object.defineProperty(window, 'devicePixelRatio', origDprDesc);
        } else {
          Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true });
        }
      });

      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        mod.kicadWebScreenToWorldMm = vi.fn((vx: number, vy: number) =>
          JSON.stringify({ x: vx * 0.5, y: vy * 0.25 }),
        );
      });
      cleanups.push(() => harness.adapter.dispose());

      expect(harness.adapter.screenToWorldMm(120, 240)).toEqual({ x: 60, y: 60 });
      expect(harness.mod.kicadWebScreenToWorldMm).toHaveBeenCalledWith(120, 240);

      // Non-finite or non-numeric inputs return null without invoking C++ kicadWebScreenToWorldMm
      harness.mod.kicadWebScreenToWorldMm!.mockClear();
      expect(harness.adapter.screenToWorldMm(Number.NaN, 10)).toBeNull();
      expect(harness.adapter.screenToWorldMm(null as unknown as number, 10)).toBeNull();
      expect(harness.adapter.screenToWorldMm(10, Number.POSITIVE_INFINITY)).toBeNull();
      expect(harness.mod.kicadWebScreenToWorldMm).not.toHaveBeenCalled();

      // Invalid / non-finite / empty responses return null
      harness.mod.kicadWebScreenToWorldMm!.mockReturnValueOnce('');
      expect(harness.adapter.screenToWorldMm(10, 20)).toBeNull();

      harness.mod.kicadWebScreenToWorldMm!.mockReturnValueOnce('not-json');
      expect(harness.adapter.screenToWorldMm(10, 20)).toBeNull();

      harness.mod.kicadWebScreenToWorldMm!.mockReturnValueOnce(JSON.stringify({ x: null, y: 5 }));
      expect(harness.adapter.screenToWorldMm(10, 20)).toBeNull();

      // Missing export returns null
      delete harness.mod.kicadWebScreenToWorldMm;
      expect(harness.adapter.screenToWorldMm(10, 20)).toBeNull();
    });
  });
});
