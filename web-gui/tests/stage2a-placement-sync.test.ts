// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppearanceState,
  EditorKind,
  EngineOutlineItem,
  KiCadLibraryPayload,
} from '@kicad-web-gui/protocol';
import { ProjectVFSImpl } from '@kicad-web-gui/core';
import { WasmEngineAdapter, type WasmBridgeModule } from '@kicad-web-gui/engine-wasm';
import { StandardLibraryProvider } from '@kicad-web-gui/providers';

const ENGINE_HOST_HTML_PATH = path.resolve(__dirname, '../apps/web/public/engine-host.html');
const enc = new TextEncoder();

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
  kicadWebPlaceSymbol?: ReturnType<typeof vi.fn>;
  kicadWebPlaceFootprint?: ReturnType<typeof vi.fn>;
  kicadPlaceImportedItem?: ReturnType<typeof vi.fn>;
  kicadWebExportNetlist?: ReturnType<typeof vi.fn>;
  kicadWebUpdateBoardFromNetlist?: ReturnType<typeof vi.fn>;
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
    onItems(payload?: string): void;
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
      const encoded = typeof bytes === 'string' ? enc.encode(bytes) : new Uint8Array(bytes);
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
        { id: 'pads', label: 'Pads', visible: true, opacity: 100 },
        { id: 'grid', label: 'Grid', visible: true },
      ],
      nets: [{ name: 'VCC_3V3', color: '#e17e73', ratsnestVisible: true }],
    };
  }
  return {
    editorKind: kind,
    supportsLayers: false,
    supportsOpacity: false,
    supportsNetsTab: kind === 'sch',
    layers: [],
    objects: [{ id: 'grid', label: 'Grid', visible: true }],
    nets: [],
  };
}

interface HostHarness {
  adapter: WasmEngineAdapter;
  bridge: WasmBridgeModule;
  mod: FakeEmbindModule;
  win: HostWindow;
  setSheetSymbols: (syms: Array<{ uuid: string; ref: string; value: string }>) => void;
  setBoardFootprints: (fps: Array<{ uuid: string; ref: string; value: string }>) => void;
  setAppearanceState: (next: AppearanceState) => void;
}

async function bootHostWithFakeModule(
  kind: EditorKind,
  entryPath: string,
  customizeModule?: (
    mod: FakeEmbindModule,
    state: {
      win: HostWindow;
      setSheetSymbols: (syms: Array<{ uuid: string; ref: string; value: string }>) => void;
      setBoardFootprints: (fps: Array<{ uuid: string; ref: string; value: string }>) => void;
      setAppearanceState: (next: AppearanceState) => void;
    },
  ) => void,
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
  let sheetSymbols = [{ uuid: 'sym-1', ref: 'U1', value: 'MCU' }];
  let boardFootprints = [{ uuid: 'fp-1', ref: 'U1', value: 'LQFP-48' }];

  const mod: FakeEmbindModule = {
    kicadOpenFile: vi.fn(async () => true),
    kicadOpenFileBusy: vi.fn(() => false),
    kicadSetChrome: vi.fn(),
    kicadSetDarkChrome: vi.fn(),
    kicadCollabPresenceStart: vi.fn(),
    kicadCollabGetSelection: vi.fn(() => '[]'),
    kicadPluginSelectItems: vi.fn(),
    kicadBoardStatus: vi.fn(() => JSON.stringify({ footprints: boardFootprints })),
    kicadSheetSymbols: vi.fn(() => JSON.stringify(sheetSymbols)),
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
    kicadWebGetGrid: vi.fn(() => JSON.stringify({ visible: true, stepMm: 0.5 })),
    kicadWebSetGrid: vi.fn(() => true),
    kicadTestRunAction: vi.fn(() => true),
    kicadWebGetAppearance: vi.fn(() => JSON.stringify(appearanceState)),
    kicadWebPlaceSymbol: vi.fn(() => JSON.stringify({ ok: true, queued: true, interactive: false })),
    kicadWebPlaceFootprint: vi.fn(() => JSON.stringify({ ok: true, queued: true, interactive: false })),
    kicadPlaceImportedItem: vi.fn(() => JSON.stringify({ ok: true })),
    kicadWebExportNetlist: vi.fn(() => '(export (version "E") (components) (nets))'),
    kicadWebUpdateBoardFromNetlist: vi.fn(() =>
      JSON.stringify({ ok: true, summary: '1 updated', warnings: [] }),
    ),
  };

  const stateApi = {
    win,
    setSheetSymbols: (syms: Array<{ uuid: string; ref: string; value: string }>) => {
      sheetSymbols = syms;
    },
    setBoardFootprints: (fps: Array<{ uuid: string; ref: string; value: string }>) => {
      boardFootprints = fps;
    },
    setAppearanceState: (next: AppearanceState) => {
      appearanceState = next;
    },
  };

  if (customizeModule) {
    customizeModule(mod, stateApi);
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

  const files = new Map<string, Uint8Array>([[entryPath, enc.encode('(kicad_doc)')]]);
  await adapter.boot(files, entryPath, kind);

  return {
    adapter,
    bridge: capturedBridge!,
    mod: (win.Module as unknown as FakeEmbindModule) ?? mod,
    win,
    ...stateApi,
  };
}

function makeSymbolPayload(symbolData: string): KiCadLibraryPayload {
  return {
    recordId: 'Device:R',
    name: '10 kΩ',
    refPrefix: 'R',
    symbolLibId: 'Device:R',
    footprintLibId: 'Resistor_SMD:R_0603_1608Metric',
    fields: {
      Description: 'Resistor 10k',
      Value: '10k',
    },
    symbolData,
  };
}

function makeFootprintPayload(footprintData: string): KiCadLibraryPayload {
  return {
    recordId: 'Device:R',
    name: '10 kΩ',
    refPrefix: 'R',
    symbolLibId: 'Device:R',
    footprintLibId: 'Resistor_SMD:R_0603_1608Metric',
    fields: {
      Description: 'Resistor 10k',
    },
    footprintData,
  };
}

describe('Stage 2A Placement, Library Parsing & Netlist Sync', () => {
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

  describe('1. placeSymbol via WasmEngineAdapter + engine-host.html', () => {
    const symPayload = makeSymbolPayload('(kicad_symbol_lib (version 20251024) (symbol "R"))');

    it('places at finite { x, y } without premature dirtying and commits via window.kicadCollab.onItems("{}")', async () => {
      const harness = await bootHostWithFakeModule('sch', 'main.kicad_sch', (mod) => {
        mod.kicadWebPlaceSymbol = vi.fn(() =>
          JSON.stringify({ ok: true, queued: true, interactive: false }),
        );
      });
      cleanups.push(() => harness.adapter.dispose());

      const dirtyEvents: boolean[] = [];
      const outlineEvents: EngineOutlineItem[][] = [];
      const historyEvents: Array<{ canUndo: boolean; canRedo: boolean }> = [];
      harness.adapter.on('dirtyChanged', ({ dirty }) => dirtyEvents.push(dirty));
      harness.adapter.on('outlineChanged', ({ items }) => outlineEvents.push(items));
      harness.adapter.on('historyChanged', (ev) => historyEvents.push(ev));

      await harness.adapter.placeSymbol(symPayload, { x: 25.4, y: 50.8 });

      expect(harness.mod.kicadWebPlaceSymbol).toHaveBeenCalledTimes(1);
      expect(harness.mod.kicadWebPlaceSymbol).toHaveBeenCalledWith(
        JSON.stringify(symPayload),
        JSON.stringify({ x: 25.4, y: 50.8 }),
      );
      // Queued placement must not mark document dirty or emit change events synchronously
      expect(harness.adapter.isDirty()).toBe(false);
      expect(dirtyEvents).toEqual([]);
      expect(outlineEvents).toEqual([]);
      expect(historyEvents).toEqual([]);

      // Simulate C++ coroutine commit pushing updated schematic symbols and onItems("{}")
      harness.setSheetSymbols([
        { uuid: 'sym-1', ref: 'U1', value: 'MCU' },
        { uuid: 'sym-2', ref: 'R1', value: '10 kΩ' },
      ]);
      harness.win.kicadCollab!.onItems('{}');

      expect(harness.adapter.isDirty()).toBe(true);
      expect(dirtyEvents).toEqual([true]);
      expect(outlineEvents).toHaveLength(1);
      expect(outlineEvents[0]!.map((i) => i.ref)).toEqual(['U1', 'R1']);
      expect(historyEvents).toEqual([{ canUndo: true, canRedo: true }]);
    });

    it('supports click-to-place without coordinates: stays clean on cancel and emits events on commit', async () => {
      const harness = await bootHostWithFakeModule('sch', 'main.kicad_sch', (mod) => {
        mod.kicadWebPlaceSymbol = vi.fn(() =>
          JSON.stringify({ ok: true, queued: true, interactive: true }),
        );
      });
      cleanups.push(() => harness.adapter.dispose());

      const dirtyEvents: boolean[] = [];
      const outlineEvents: EngineOutlineItem[][] = [];
      const historyEvents: Array<{ canUndo: boolean; canRedo: boolean }> = [];
      harness.adapter.on('dirtyChanged', ({ dirty }) => dirtyEvents.push(dirty));
      harness.adapter.on('outlineChanged', ({ items }) => outlineEvents.push(items));
      harness.adapter.on('historyChanged', (ev) => historyEvents.push(ev));

      await harness.adapter.placeSymbol(symPayload);

      expect(harness.mod.kicadWebPlaceSymbol).toHaveBeenCalledWith(JSON.stringify(symPayload), '');
      // Cancelled interactive placement (no onItems) leaves document clean
      expect(harness.adapter.isDirty()).toBe(false);
      expect(dirtyEvents).toEqual([]);
      expect(outlineEvents).toEqual([]);
      expect(historyEvents).toEqual([]);

      // Commit interactive placement via onItems("{}")
      harness.setSheetSymbols([
        { uuid: 'sym-1', ref: 'U1', value: 'MCU' },
        { uuid: 'sym-3', ref: 'R2', value: '10 kΩ' },
      ]);
      harness.win.kicadCollab!.onItems('{}');

      expect(harness.adapter.isDirty()).toBe(true);
      expect(dirtyEvents).toEqual([true]);
      expect(outlineEvents).toHaveLength(1);
      expect(outlineEvents[0]!.some((i) => i.ref === 'R2')).toBe(true);
      expect(historyEvents).toEqual([{ canUndo: true, canRedo: true }]);

      // Rejects cleanly if C++ returns ok:false
      harness.mod.kicadWebPlaceSymbol!.mockReturnValueOnce(
        JSON.stringify({ ok: false, error: 'invalid symbolData' }),
      );
      await expect(harness.adapter.placeSymbol(symPayload)).rejects.toThrow(/could not place symbol/i);
    });

    it('falls back to guarded kicadPlaceImportedItem only for (kicad_sch... and kicadTestRunAction for (kicad_symbol_lib...)', async () => {
      // Case A: (kicad_sch ...) uses kicadPlaceImportedItem
      const schDataPayload = makeSymbolPayload('  (kicad_sch (version 20260306) (symbol (lib_id "Device:R")))');
      const schHarness = await bootHostWithFakeModule('sch', 'main.kicad_sch', (mod) => {
        delete mod.kicadWebPlaceSymbol;
      });
      cleanups.push(() => schHarness.adapter.dispose());

      const dirtyEvents: boolean[] = [];
      schHarness.adapter.on('dirtyChanged', ({ dirty }) => dirtyEvents.push(dirty));

      await schHarness.adapter.placeSymbol(schDataPayload);
      expect(schHarness.mod.kicadPlaceImportedItem).toHaveBeenCalledTimes(1);
      expect(schHarness.mod.kicadPlaceImportedItem).toHaveBeenCalledWith(schDataPayload.symbolData);
      expect(schHarness.mod.kicadTestRunAction).not.toHaveBeenCalled();
      expect(schHarness.adapter.isDirty()).toBe(true);
      expect(dirtyEvents).toContain(true);

      // Case B: (kicad_symbol_lib ...) skips kicadPlaceImportedItem and falls back to action
      const symLibPayload = makeSymbolPayload('(kicad_symbol_lib (version 20251024) (symbol "R"))');
      const libHarness = await bootHostWithFakeModule('sch', 'main.kicad_sch', (mod) => {
        delete mod.kicadWebPlaceSymbol;
      });
      cleanups.push(() => libHarness.adapter.dispose());

      await libHarness.adapter.placeSymbol(symLibPayload);
      expect(libHarness.mod.kicadPlaceImportedItem).not.toHaveBeenCalled();
      expect(libHarness.mod.kicadTestRunAction).toHaveBeenCalledTimes(1);
      expect(libHarness.mod.kicadTestRunAction).toHaveBeenCalledWith('eeschema.DrawingTool.placeSymbol');
    });
  });

  describe('2. placeFootprint via WasmEngineAdapter + engine-host.html', () => {
    const fpSexpr = '(footprint "R_0603" (version 20260206) (layer "F.Cu"))';
    const fpPayload = makeFootprintPayload(fpSexpr);

    it('places at finite { x, y } and click-to-place without premature dirtying, emitting events on onItems("{}")', async () => {
      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        mod.kicadWebPlaceFootprint = vi
          .fn()
          .mockReturnValueOnce(JSON.stringify({ ok: true, queued: true, interactive: false }))
          .mockReturnValueOnce(JSON.stringify({ ok: true, queued: true, interactive: true }));
      });
      cleanups.push(() => harness.adapter.dispose());

      const dirtyEvents: boolean[] = [];
      const outlineEvents: EngineOutlineItem[][] = [];
      const historyEvents: Array<{ canUndo: boolean; canRedo: boolean }> = [];
      harness.adapter.on('dirtyChanged', ({ dirty }) => dirtyEvents.push(dirty));
      harness.adapter.on('outlineChanged', ({ items }) => outlineEvents.push(items));
      harness.adapter.on('historyChanged', (ev) => historyEvents.push(ev));

      // 1) Drag-and-drop with coordinates
      await harness.adapter.placeFootprint(fpPayload, { x: 100.25, y: 75.5 });
      expect(harness.mod.kicadWebPlaceFootprint).toHaveBeenNthCalledWith(
        1,
        JSON.stringify(fpPayload),
        JSON.stringify({ x: 100.25, y: 75.5 }),
      );
      expect(harness.adapter.isDirty()).toBe(false);
      expect(dirtyEvents).toEqual([]);
      expect(outlineEvents).toEqual([]);
      expect(historyEvents).toEqual([]);

      harness.setBoardFootprints([
        { uuid: 'fp-1', ref: 'U1', value: 'LQFP-48' },
        { uuid: 'fp-2', ref: 'R1', value: '10 kΩ' },
      ]);
      harness.win.kicadCollab!.onItems('{}');

      expect(harness.adapter.isDirty()).toBe(true);
      expect(dirtyEvents).toEqual([true]);
      expect(outlineEvents).toHaveLength(1);
      expect(outlineEvents[0]!.map((i) => i.ref)).toEqual(['U1', 'R1']);
      expect(historyEvents).toEqual([{ canUndo: true, canRedo: true }]);

      // 2) Click-to-place without coordinates (interactive)
      await harness.adapter.placeFootprint(fpPayload);
      expect(harness.mod.kicadWebPlaceFootprint).toHaveBeenNthCalledWith(
        2,
        JSON.stringify(fpPayload),
        '',
      );
      // Before commit (or on Esc cancel), no second onItems -> no additional events
      expect(dirtyEvents).toEqual([true]);
      expect(outlineEvents).toHaveLength(1);

      harness.setBoardFootprints([
        { uuid: 'fp-1', ref: 'U1', value: 'LQFP-48' },
        { uuid: 'fp-2', ref: 'R1', value: '10 kΩ' },
        { uuid: 'fp-3', ref: 'R2', value: '10 kΩ' },
      ]);
      harness.win.kicadCollab!.onItems('{}');

      expect(dirtyEvents).toEqual([true, true]);
      expect(outlineEvents).toHaveLength(2);
      expect(outlineEvents[1]!.map((i) => i.ref)).toEqual(['U1', 'R1', 'R2']);
      expect(historyEvents).toHaveLength(2);
    });

    it('keeps interactive click-to-place clean on cancel when document starts clean', async () => {
      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        mod.kicadWebPlaceFootprint = vi.fn(() =>
          JSON.stringify({ ok: true, queued: true, interactive: true }),
        );
      });
      cleanups.push(() => harness.adapter.dispose());

      const dirtyEvents: boolean[] = [];
      harness.adapter.on('dirtyChanged', ({ dirty }) => dirtyEvents.push(dirty));

      await harness.adapter.placeFootprint(fpPayload);
      expect(harness.mod.kicadWebPlaceFootprint).toHaveBeenCalledWith(JSON.stringify(fpPayload), '');
      expect(harness.adapter.isDirty()).toBe(false);
      expect(dirtyEvents).toEqual([]);
    });

    it('falls back to guarded kicadPlaceImportedItem for (footprint/(module and kicadTestRunAction otherwise', async () => {
      // Case A: (footprint ...) -> kicadPlaceImportedItem
      const fpHarness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        delete mod.kicadWebPlaceFootprint;
      });
      cleanups.push(() => fpHarness.adapter.dispose());

      await fpHarness.adapter.placeFootprint(fpPayload);
      expect(fpHarness.mod.kicadPlaceImportedItem).toHaveBeenCalledWith(fpSexpr);
      expect(fpHarness.mod.kicadTestRunAction).not.toHaveBeenCalled();
      expect(fpHarness.adapter.isDirty()).toBe(true);

      // Case B: legacy (module ...) -> kicadPlaceImportedItem
      const modPayload = makeFootprintPayload('  (module "R_0603" (layer F.Cu))');
      const modHarness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        delete mod.kicadWebPlaceFootprint;
      });
      cleanups.push(() => modHarness.adapter.dispose());

      await modHarness.adapter.placeFootprint(modPayload);
      expect(modHarness.mod.kicadPlaceImportedItem).toHaveBeenCalledWith(modPayload.footprintData);
      expect(modHarness.mod.kicadTestRunAction).not.toHaveBeenCalled();

      // Case C: non-footprint payload -> skips kicadPlaceImportedItem, falls back to kicadTestRunAction
      const fallbackPayload = makeFootprintPayload('(kicad_symbol_lib (symbol "NotAFootprint"))');
      const actionHarness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        delete mod.kicadWebPlaceFootprint;
      });
      cleanups.push(() => actionHarness.adapter.dispose());

      await actionHarness.adapter.placeFootprint(fallbackPayload);
      expect(actionHarness.mod.kicadPlaceImportedItem).not.toHaveBeenCalled();
      expect(actionHarness.mod.kicadTestRunAction).toHaveBeenCalledWith(
        'pcbnew.InteractiveEdit.addFootprint',
      );
    });
  });

  describe('3. exportNetlist and updateFromNetlist', () => {
    const sampleNetlist = [
      '(export (version "E")',
      '  (components',
      '    (comp (ref "R1") (value "10k") (footprint "Resistor_SMD:R_0603_1608Metric")))',
      '  (nets',
      '    (net (code "1") (name "VCC_3V3") (node (ref "R1") (pin "1")))))',
    ].join('\n');

    it('exports schematic netlist S-expr via kicadWebExportNetlist', async () => {
      const harness = await bootHostWithFakeModule('sch', 'main.kicad_sch', (mod) => {
        mod.kicadWebExportNetlist = vi.fn(() => sampleNetlist);
      });
      cleanups.push(() => harness.adapter.dispose());

      const exported = await harness.adapter.exportNetlist();
      expect(harness.mod.kicadWebExportNetlist).toHaveBeenCalledTimes(1);
      expect(exported).toBe(sampleNetlist);
    });

    it('updates board via kicadWebUpdateBoardFromNetlist and emits dirty/outline/appearance/history events on success', async () => {
      const updatedAppearance: AppearanceState = {
        ...makeDefaultAppearance('pcb'),
        nets: [
          { name: 'VCC_3V3', color: '#e17e73', ratsnestVisible: true },
          { name: 'GND', color: '#81e1bf', ratsnestVisible: true },
        ],
      };

      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod, state) => {
        mod.kicadWebUpdateBoardFromNetlist = vi.fn(() => {
          state.setBoardFootprints([
            { uuid: 'fp-1', ref: 'U1', value: 'LQFP-48' },
            { uuid: 'fp-2', ref: 'R1', value: '10k' },
          ]);
          state.setAppearanceState(updatedAppearance);
          return JSON.stringify({
            ok: true,
            summary: '1 footprint updated, 2 nets connected',
            warnings: ['Adjusted net GND ratsnest'],
          });
        });
      });
      cleanups.push(() => harness.adapter.dispose());

      const dirtyEvents: boolean[] = [];
      const outlineEvents: EngineOutlineItem[][] = [];
      const appearanceEvents: AppearanceState[] = [];
      const historyEvents: Array<{ canUndo: boolean; canRedo: boolean }> = [];
      harness.adapter.on('dirtyChanged', ({ dirty }) => dirtyEvents.push(dirty));
      harness.adapter.on('outlineChanged', ({ items }) => outlineEvents.push(items));
      harness.adapter.on('appearanceChanged', ({ state }) => appearanceEvents.push(state));
      harness.adapter.on('historyChanged', (ev) => historyEvents.push(ev));

      const res = await harness.adapter.updateFromNetlist(sampleNetlist);

      expect(harness.mod.kicadWebUpdateBoardFromNetlist).toHaveBeenCalledTimes(1);
      expect(harness.mod.kicadWebUpdateBoardFromNetlist).toHaveBeenCalledWith(sampleNetlist);
      expect(res).toEqual({
        ok: true,
        summary: '1 footprint updated, 2 nets connected',
        warnings: ['Adjusted net GND ratsnest'],
      });
      expect(harness.adapter.isDirty()).toBe(true);
      expect(dirtyEvents).toContain(true);
      expect(outlineEvents.some((items) => items.some((i) => i.ref === 'R1'))).toBe(true);
      expect(appearanceEvents.some((st) => st.nets.some((n) => n.name === 'GND'))).toBe(true);
      expect(historyEvents).toContainEqual({ canUndo: true, canRedo: true });
    });

    it('returns { ok: false, summary, warnings } without false dirtying on failure', async () => {
      const harness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb', (mod) => {
        mod.kicadWebUpdateBoardFromNetlist = vi.fn(() =>
          JSON.stringify({
            ok: false,
            error: 'busy',
            warnings: ['Footprint library missing for U99'],
          }),
        );
      });
      cleanups.push(() => harness.adapter.dispose());

      const dirtyEvents: boolean[] = [];
      const outlineEvents: EngineOutlineItem[][] = [];
      const appearanceEvents: AppearanceState[] = [];
      const historyEvents: Array<{ canUndo: boolean; canRedo: boolean }> = [];
      harness.adapter.on('dirtyChanged', ({ dirty }) => dirtyEvents.push(dirty));
      harness.adapter.on('outlineChanged', ({ items }) => outlineEvents.push(items));
      harness.adapter.on('appearanceChanged', ({ state }) => appearanceEvents.push(state));
      harness.adapter.on('historyChanged', (ev) => historyEvents.push(ev));

      const res = await harness.adapter.updateFromNetlist(sampleNetlist);

      expect(harness.mod.kicadWebUpdateBoardFromNetlist).toHaveBeenCalledWith(sampleNetlist);
      expect(res).toEqual({
        ok: false,
        summary: 'busy',
        warnings: ['Footprint library missing for U99'],
      });
      expect(harness.adapter.isDirty()).toBe(false);
      expect(dirtyEvents).toEqual([]);
      expect(outlineEvents).toEqual([]);
      expect(appearanceEvents).toEqual([]);
      expect(historyEvents).toEqual([]);
    });
  });

  describe('4. StandardLibraryProvider multi-symbol .kicad_sym parsing & KiCad 10 S-expr generation', () => {
    it('extracts per-symbol metadata, sub-units, comments, escaped quotes, and (extends ...) from ProjectVFS', async () => {
      const multiSymContent = [
        '(kicad_symbol_lib',
        '\t(version 20251024)',
        '\t(generator "kicad_symbol_editor")',
        '\t; Top-level comment with (ignored "tokens")',
        '\t(symbol "BaseOpAmp"',
        '\t\t(property "Reference" "U?" (at 0 2.54 0))',
        '\t\t(property "Value" "LM358" (at 0 -2.54 0))',
        '\t\t(property "Footprint" "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" (at 0 0 0))',
        '\t\t(property "Description" "Dual \\"Low-Power\\" Op-Amp" (at 0 0 0))',
        '\t\t; Nested sub-units must not appear as separate library records',
        '\t\t(symbol "BaseOpAmp_0_1"',
        '\t\t\t(rectangle (start -2.54 -2.54) (end 2.54 2.54))',
        '\t\t)',
        '\t\t(symbol "BaseOpAmp_1_1"',
        '\t\t\t(pin passive line (at -5.08 0 0) (length 2.54) (name "IN+" (effects)) (number "3" (effects)))',
        '\t\t)',
        '\t)',
        '\t(symbol "PrecisionResistor"',
        '\t\t(property "Reference" "R?" (at 0 2.54 0))',
        '\t\t(property "Value" "10k_0.1%" (at 0 -2.54 0))',
        '\t\t(property "Footprint" "Resistor_SMD:R_0805_2012Metric" (at 0 0 0))',
        '\t\t(property "ki_description" "Thin-film 0805 resistor" (at 0 0 0))',
        '\t\t(symbol "PrecisionResistor_0_1"',
        '\t\t\t(rectangle (start -1.016 -2.54) (end 1.016 2.54))',
        '\t\t)',
        '\t)',
        '\t(symbol "DerivedOpAmp"',
        '\t\t(extends "BaseOpAmp")',
        '\t\t(property "Reference" "IC?" (at 0 2.54 0))',
        '\t\t(property "Value" "LM358A" (at 0 -2.54 0))',
        '\t\t(symbol "DerivedOpAmp_1_1"',
        '\t\t\t(rectangle (start -2.54 -2.54) (end 2.54 2.54))',
        '\t\t)',
        '\t)',
        ')',
      ].join('\n');

      const vfs = new ProjectVFSImpl(
        'stage2a-lib-test',
        new Map([['libs/ProjectParts.kicad_sym', enc.encode(multiSymContent)]]),
      );
      cleanups.push(() => vfs.dispose());

      const std = new StandardLibraryProvider(() => vfs.snapshot());
      const records = await std.query({ filters: { Scope: 'Project' } });

      expect(records.map((r) => r.name)).toEqual([
        'BaseOpAmp',
        'PrecisionResistor',
        'DerivedOpAmp',
      ]);

      const baseRec = records.find((r) => r.name === 'BaseOpAmp')!;
      expect(baseRec.id).toBe('Project:ProjectParts:BaseOpAmp');
      expect(baseRec.symbolLibId).toBe('ProjectParts:BaseOpAmp');
      expect(baseRec.refPrefix).toBe('U');
      expect(baseRec.fields.Value).toBe('LM358');
      expect(baseRec.footprintLibId).toBe('Package_SO:SOIC-8_3.9x4.9mm_P1.27mm');
      expect(baseRec.fields.Description).toBe('Dual "Low-Power" Op-Amp');

      const resRec = records.find((r) => r.name === 'PrecisionResistor')!;
      expect(resRec.refPrefix).toBe('R');
      expect(resRec.fields.Value).toBe('10k_0.1%');
      expect(resRec.footprintLibId).toBe('Resistor_SMD:R_0805_2012Metric');
      expect(resRec.fields.Description).toBe('Thin-film 0805 resistor');

      const derivedRec = records.find((r) => r.name === 'DerivedOpAmp')!;
      expect(derivedRec.refPrefix).toBe('IC');
      expect(derivedRec.fields.Value).toBe('LM358A');
      expect(derivedRec.footprintLibId).toBe('Package_SO:SOIC-8_3.9x4.9mm_P1.27mm');
      expect(derivedRec.fields.Description).toBe('Dual "Low-Power" Op-Amp');

      const basePayload = await std.resolvePayload(baseRec.id);
      expect(basePayload.symbolData).toContain('(kicad_symbol_lib');
      expect(basePayload.symbolData).toContain('(symbol "BaseOpAmp"');
      expect(basePayload.symbolData).toContain('(symbol "BaseOpAmp_0_1"');
      expect(basePayload.symbolData).not.toContain('(symbol "PrecisionResistor"');
      expect(basePayload.symbolData).not.toContain('(symbol "DerivedOpAmp"');

      const resPayload = await std.resolvePayload(resRec.id);
      expect(resPayload.symbolData).toContain('(kicad_symbol_lib');
      expect(resPayload.symbolData).toContain('(symbol "PrecisionResistor"');
      expect(resPayload.symbolData).not.toContain('(symbol "BaseOpAmp"');
      expect(resPayload.symbolData).not.toContain('(symbol "DerivedOpAmp"');

      const derivedPayload = await std.resolvePayload(derivedRec.id);
      expect(derivedPayload.symbolData).toContain('(kicad_symbol_lib');
      expect(derivedPayload.symbolData).toContain('(symbol "BaseOpAmp"');
      expect(derivedPayload.symbolData).toContain('(symbol "DerivedOpAmp"');
      expect(derivedPayload.symbolData).not.toContain('(symbol "PrecisionResistor"');
    });

    it('generates valid KiCad 10 S-exprs with bare symbol name (no Lib: prefix) for built-in records', async () => {
      const std = new StandardLibraryProvider();

      for (const { recordId, bareName } of [
        { recordId: 'Device:R', bareName: 'R' },
        { recordId: 'Regulator_Linear:AP2112K-3.3', bareName: 'AP2112K-3.3' },
      ]) {
        const payload = await std.resolvePayload(recordId);
        expect(payload.symbolData).toBeDefined();
        expect(payload.footprintData).toBeDefined();

        const symData = payload.symbolData!;
        expect(symData).toContain('(kicad_symbol_lib');
        expect(symData).toContain('(version 20251024)');
        expect(symData).toContain('(generator_version "10.0")');
        expect(symData).toContain(`(symbol "${bareName}"`);
        expect(symData).toContain(`(symbol "${bareName}_1_1"`);
        expect(symData).not.toContain(`(symbol "${recordId}"`);
        expect(symData).not.toContain(`(symbol "${recordId}_1_1"`);
        expect(symData).toContain('(property "Reference"');
        expect(symData).toContain('(property "Value"');
        expect(symData).toContain('(property "Footprint"');

        const fpData = payload.footprintData!;
        expect(fpData).toContain('(footprint "');
        expect(fpData).toContain('(version 20260206)');
        expect(fpData).toContain('(generator_version "10.0")');
        expect(fpData).toContain('(layer "F.Cu")');
        expect(fpData).toContain('(property "Reference"');
        expect(fpData).toContain('(property "Value"');
        expect(fpData).toContain('(pad "1"');
        expect(fpData).toContain('(pad "2"');
        expect(fpData).toContain('(layers "F.Cu" "F.Paste" "F.Mask")');
      }
    });

    it('handles adversarial .kicad_sym (forward extends, unbalanced comment tokens, escaped backslashes, prefix names) and .kicad_mod', async () => {
      const advSym = [
        '(kicad_symbol_lib',
        '\t(version 20251024)',
        '\t(symbol "DerivedFirst"',
        '\t\t(extends "BaseLater")',
        '\t\t; comment with unbalanced ((( ) and "unclosed quote',
        '\t\t(property "Reference" "U?" (at 0 2.54 0))',
        '\t\t(property "Description" "Backslash\\\\" (at 0 0 0))',
        '\t\t(property "Value" "DerivedVal" (at 0 -2.54 0))',
        '\t)',
        '\t(symbol "R"',
        '\t\t(property "Reference" "R?" (at 0 2.54 0))',
        '\t\t(property "Value" "R" (at 0 -2.54 0))',
        '\t)',
        '\t(symbol "R_US"',
        '\t\t(property "Reference" "R?" (at 0 2.54 0))',
        '\t\t(property "Value" "R_US" (at 0 -2.54 0))',
        '\t)',
        '\t(symbol "BaseLater"',
        '\t\t(property "Reference" "IC?" (at 0 2.54 0))',
        '\t\t(property "Footprint" "Package_SO:SOIC-8" (at 0 0 0))',
        '\t\t(property "Description" "Base Desc" (at 0 0 0))',
        '\t\t(symbol "BaseLater_1_1"',
        '\t\t\t(rectangle (start -1 -1) (end 1 1))',
        '\t\t)',
        '\t)',
        ')',
      ].join('\n');

      const fpMod = '(footprint "CustomMod" (version 20260206) (layer "F.Cu"))';
      const vfs = new ProjectVFSImpl(
        'stage2a-adv-lib-test',
        new Map([
          ['libs/Adv.kicad_sym', enc.encode(advSym)],
          ['libs/CustomMod.kicad_mod', enc.encode(fpMod)],
        ]),
      );
      cleanups.push(() => vfs.dispose());

      const std = new StandardLibraryProvider(() => vfs.snapshot());
      const records = await std.query({ filters: { Scope: 'Project' } });

      expect(records.map((r) => r.name)).toEqual(['DerivedFirst', 'R', 'R_US', 'BaseLater', 'CustomMod']);

      const derived = records.find((r) => r.name === 'DerivedFirst')!;
      expect(derived.refPrefix).toBe('U');
      expect(derived.fields.Description).toBe('Backslash\\');
      expect(derived.footprintLibId).toBe('Package_SO:SOIC-8');

      const derivedPayload = await std.resolvePayload(derived.id);
      const baseIdx = derivedPayload.symbolData!.indexOf('(symbol "BaseLater"');
      const derivedIdx = derivedPayload.symbolData!.indexOf('(symbol "DerivedFirst"');
      expect(baseIdx).toBeGreaterThan(-1);
      expect(derivedIdx).toBeGreaterThan(baseIdx);
      expect(derivedPayload.symbolData).not.toContain('(symbol "R_US"');

      const rPayload = await std.resolvePayload('Project:Adv:R');
      expect(rPayload.symbolData).toContain('(symbol "R"');
      expect(rPayload.symbolData).not.toContain('(symbol "R_US"');

      const modPayload = await std.resolvePayload('ProjectFP:CustomMod');
      expect(modPayload.footprintData).toBe(fpMod);
    });
  });

  describe('5. Edge-case normalization & already-dirty interactive placement regression', () => {
    it('normalizes non-finite positionMm to empty string instead of passing NaN', async () => {
      const symPayload = makeSymbolPayload('(kicad_symbol_lib (version 20251024) (symbol "R"))');
      const harness = await bootHostWithFakeModule('sch', 'main.kicad_sch', (mod) => {
        mod.kicadWebPlaceSymbol = vi.fn(() =>
          JSON.stringify({ ok: true, queued: true, interactive: true }),
        );
      });
      cleanups.push(() => harness.adapter.dispose());

      await harness.adapter.placeSymbol(symPayload, { x: Number.NaN, y: 10 });
      expect(harness.mod.kicadWebPlaceSymbol).toHaveBeenCalledWith(JSON.stringify(symPayload), '');
      expect(harness.bridge.placeSymbolJson(JSON.stringify(symPayload), 'not-json')).toBe(true);
      expect(harness.mod.kicadWebPlaceSymbol).toHaveBeenLastCalledWith(JSON.stringify(symPayload), '');
    });

    it('does not emit premature dirty/outline events for queued interactive placeSymbol on an already-dirty document', async () => {
      const symPayload = makeSymbolPayload('(kicad_symbol_lib (version 20251024) (symbol "R"))');
      const harness = await bootHostWithFakeModule('sch', 'main.kicad_sch', (mod) => {
        mod.kicadWebPlaceSymbol = vi.fn(() =>
          JSON.stringify({ ok: true, queued: true, interactive: true }),
        );
      });
      cleanups.push(() => harness.adapter.dispose());

      const dirtyEvents: boolean[] = [];
      const outlineEvents: EngineOutlineItem[][] = [];
      harness.adapter.on('dirtyChanged', ({ dirty }) => dirtyEvents.push(dirty));
      harness.adapter.on('outlineChanged', ({ items }) => outlineEvents.push(items));

      // First placement commits and dirties document
      await harness.adapter.placeSymbol(symPayload, { x: 10, y: 10 });
      harness.win.kicadCollab!.onItems('{}');
      expect(dirtyEvents).toEqual([true]);
      expect(outlineEvents).toHaveLength(1);

      // Second queued interactive placement before user clicks/cancels must not emit premature events
      await harness.adapter.placeSymbol(symPayload);
      expect(dirtyEvents).toEqual([true]);
      expect(outlineEvents).toHaveLength(1);
    });
  });
});
