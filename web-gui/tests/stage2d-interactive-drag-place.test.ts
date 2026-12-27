// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DocumentRef,
  EditorKind,
  EngineAdapter,
  KiCadLibraryPayload,
  LibraryFieldDef,
  LibraryProvider,
  LibraryRecord,
} from '@kicad-web-gui/protocol';
import {
  CommandRegistry,
  createDefaultUserProfile,
  useLayoutStore,
  useLocaleStore,
  useProfileStore,
  useTaskStore,
  useWorkspaceStore,
} from '@kicad-web-gui/core';
import {
  MockEngineAdapter,
  WasmEngineAdapter,
  type WasmBridgeModule,
} from '@kicad-web-gui/engine-wasm';
import {
  EditorStage,
  LibraryPanel,
  WorkbenchContext,
  type DialogState,
  type WorkbenchContextValue,
} from '@kicad-web-gui/ui';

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

const REPO_ROOT = path.resolve(__dirname, '../..');
const WEB_GUI_BRIDGE_PATH = path.resolve(__dirname, '../engine/bridge/kicad_web_placement_sync.h');
const WASM_BINDINGS_DIR = path.resolve(REPO_ROOT, 'cache/wasm-build/port-scripts/wasm/bindings');
const MIRROR_BRIDGE_PATH = path.join(WASM_BINDINGS_DIR, 'kicad_web_placement_sync.h');
const EESCHEMA_EMBIND_PATH = path.join(WASM_BINDINGS_DIR, 'eeschema_embind.cpp');
const PCBNEW_EMBIND_PATH = path.join(WASM_BINDINGS_DIR, 'pcbnew_embind.cpp');
const ENGINE_HOST_HTML_PATH = path.resolve(__dirname, '../apps/web/public/engine-host.html');

const FORBIDDEN_TOKEN = 'pcb' + 'jam';
const COLLAB_NS = `${FORBIDDEN_TOKEN}_collab`;
const PART_MIME = 'application/x-kicad-workbench-part';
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
  kicadLayersGetState: ReturnType<typeof vi.fn>;
  kicadWebGetGrid: ReturnType<typeof vi.fn>;
  kicadWebSetGrid: ReturnType<typeof vi.fn>;
  kicadTestRunAction: ReturnType<typeof vi.fn>;
  kicadWebPlaceSymbol?: ReturnType<typeof vi.fn>;
  kicadWebPlaceFootprint?: ReturnType<typeof vi.fn>;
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
    onItems(payload?: string): void;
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

async function bootHostWithFakeModule(
  kind: EditorKind,
  entryPath: string,
  options?: {
    iframeStub?: {
      style: Record<string, string>;
      focus: ReturnType<typeof vi.fn>;
      contentWindow: { focus: ReturnType<typeof vi.fn> };
    };
    customizeModule?: (mod: FakeEmbindModule) => void;
  },
) {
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

  const mod: FakeEmbindModule = {
    kicadOpenFile: vi.fn(async () => true),
    kicadOpenFileBusy: vi.fn(() => false),
    kicadSetChrome: vi.fn(),
    kicadSetDarkChrome: vi.fn(),
    kicadCollabPresenceStart: vi.fn(),
    kicadCollabGetSelection: vi.fn(() => '[]'),
    kicadPluginSelectItems: vi.fn(),
    kicadBoardStatus: vi.fn(() =>
      JSON.stringify({ footprints: [{ uuid: 'fp-1', ref: 'U1', value: 'LQFP-48' }] }),
    ),
    kicadSheetSymbols: vi.fn(() =>
      JSON.stringify([{ uuid: 'sym-1', ref: 'U1', value: 'MCU' }]),
    ),
    kicadSheetsGetTree: vi.fn(() =>
      JSON.stringify({
        current: '/root/',
        sheets: [{ path: '/root/', parent: null, uuid: 'root', name: 'Root', file: entryPath, page: '1', depth: 0 }],
      }),
    ),
    kicadLayersGetState: vi.fn(() => JSON.stringify({ active: 0, layers: [] })),
    kicadWebGetGrid: vi.fn(() => JSON.stringify({ visible: true, stepMm: 0.5 })),
    kicadWebSetGrid: vi.fn(() => true),
    kicadTestRunAction: vi.fn(() => true),
    kicadWebPlaceSymbol: vi.fn(() => JSON.stringify({ ok: true, queued: true, interactive: true })),
    kicadWebPlaceFootprint: vi.fn(() => JSON.stringify({ ok: true, queued: true, interactive: true })),
    kicadWebScreenToWorldMm: vi.fn((vx: number, vy: number) =>
      JSON.stringify({ x: vx * 0.1, y: vy * 0.1 }),
    ),
  };

  options?.customizeModule?.(mod);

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
        iframe: options?.iframeStub as unknown as HTMLIFrameElement | undefined,
        dispose: () => win.KiCadWebHost?.dispose?.(),
      };
    },
  });

  await adapter.boot(new Map([[entryPath, enc.encode('(kicad_doc)')]]), entryPath, kind);

  return {
    adapter,
    bridge: capturedBridge!,
    mod: (win.Module as unknown as FakeEmbindModule) ?? mod,
    win,
  };
}

function makeSampleSymbolPayload(): KiCadLibraryPayload {
  return {
    recordId: 'Device:R',
    name: '10 kΩ',
    refPrefix: 'R',
    symbolLibId: 'Device:R',
    footprintLibId: 'Resistor_SMD:R_0603_1608Metric',
    fields: { Description: 'Resistor 10k' },
    symbolData: '(kicad_symbol_lib (version 20251024) (symbol "R"))',
  };
}

function makeSampleFootprintPayload(): KiCadLibraryPayload {
  return {
    recordId: 'Resistor_SMD:R_0603_1608Metric',
    name: 'R_0603',
    refPrefix: 'R',
    footprintLibId: 'Resistor_SMD:R_0603_1608Metric',
    fields: { Description: 'SMD 0603 Resistor' },
    footprintData: '(footprint "R_0603" (version 20260206) (layer "F.Cu"))',
  };
}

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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushPromises(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function dispatchPointerEvent(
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

function createMockWasmEngine(kind: EditorKind): EngineAdapter & {
  focusViewport: ReturnType<typeof vi.fn>;
  screenToWorldMm: ReturnType<typeof vi.fn>;
  placeSymbol: ReturnType<typeof vi.fn>;
  placeFootprint: ReturnType<typeof vi.fn>;
  setTool: ReturnType<typeof vi.fn>;
} {
  return {
    id: `wasm-engine-mock-${kind}`,
    kind,
    ready: true,
    boot: vi.fn(async () => {}),
    mountViewport: vi.fn(() => () => {}),
    resize: vi.fn(),
    dispose: vi.fn(),
    on: vi.fn(() => () => {}),
    getSheetTree: vi.fn(async () => []),
    enterSheet: vi.fn(async () => {}),
    select: vi.fn(async () => {}),
    getOutline: vi.fn(() => []),
    getProperties: vi.fn(async () => ({
      target: 'document',
      title: 'doc',
      alternateTargets: [],
      groups: [],
    })),
    setProperty: vi.fn(async () => {}),
    getToolParams: vi.fn(async () => []),
    setToolParam: vi.fn(async () => {}),
    getAppearance: vi.fn(async () => ({
      editorKind: kind,
      supportsLayers: kind === 'pcb',
      supportsOpacity: false,
      supportsNetsTab: false,
      layers: [],
      objects: [],
      nets: [],
    })),
    setLayerVisible: vi.fn(async () => {}),
    setActiveLayer: vi.fn(async () => {}),
    setInactiveLayerMode: vi.fn(async () => {}),
    setObjectVisible: vi.fn(async () => {}),
    setObjectOpacity: vi.fn(async () => {}),
    setNetAppearance: vi.fn(async () => {}),
    getAvailableTools: vi.fn(() => []),
    setTool: vi.fn(async () => {}),
    cancelTool: vi.fn(async () => {}),
    runAction: vi.fn(async () => {}),
    focusViewport: vi.fn(),
    screenToWorldMm: vi.fn((vx: number, vy: number) => ({
      x: Number((vx * 0.25).toFixed(2)),
      y: Number((vy * 0.25).toFixed(2)),
    })),
    placeSymbol: vi.fn(async () => {}),
    placeFootprint: vi.fn(async () => {}),
    zoomBy: vi.fn(),
    zoomFit: vi.fn(),
    setGrid: vi.fn(),
    getStatus: vi.fn(() => ({
      coordinatesMm: null,
      zoom: 1,
      gridVisible: true,
      gridStepMm: 0.5,
      hint: '',
      activeTool: 'select',
    })),
    getNets: vi.fn(async () => []),
    highlightNet: vi.fn(async () => {}),
    crossProbeToCounterpart: vi.fn(async () => {}),
    runERC: vi.fn(async () => []),
    runDRC: vi.fn(async () => []),
    getMarkers: vi.fn(() => []),
    focusMarker: vi.fn(async () => {}),
    isDirty: vi.fn(() => false),
    canUndo: vi.fn(() => false),
    canRedo: vi.fn(() => false),
    undo: vi.fn(async () => {}),
    redo: vi.fn(async () => {}),
    save: vi.fn(async () => []),
    syncFile: vi.fn(async () => {}),
  };
}

function createMockWorkbenchContext(
  overrides: Partial<WorkbenchContextValue> = {},
): WorkbenchContextValue {
  return {
    hostConfig: {},
    commands: new CommandRegistry(),
    dialog: { kind: 'none' },
    setDialog: vi.fn() as React.Dispatch<React.SetStateAction<DialogState>>,
    closeDialog: vi.fn(),
    pendingPlacePart: null,
    setPendingPlacePart: vi.fn(),
    preferredPropertyTarget: undefined,
    setPreferredPropertyTarget: vi.fn(),
    activeTab: null,
    activeEngine: null,
    engineState: {
      ready: true,
      busy: false,
      status: {
        coordinatesMm: null,
        zoom: 1,
        gridVisible: true,
        gridStepMm: 0.5,
        hint: 'Select',
        activeTool: 'select',
      },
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
    },
    refreshEngineSnapshot: vi.fn(async () => {}),
    openSnapshotWithChoice: vi.fn(async () => {}),
    requestCloseTab: vi.fn(),
    requestCloseProject: vi.fn(),
    ...overrides,
  };
}

function makeFakeLibraryProvider(
  records: LibraryRecord[],
  resolveFn: (recordId: string) => Promise<KiCadLibraryPayload>,
): LibraryProvider {
  const fields: LibraryFieldDef[] = [
    { id: 'Description', label: 'Description', groupable: true, defaultVisible: true },
  ];
  return {
    id: 'test-lib',
    label: 'Test Library',
    scope: 'global',
    listFields: vi.fn(async () => fields),
    query: vi.fn(async () => records),
    resolvePayload: vi.fn(resolveFn),
  };
}

describe('Stage 2D: Instant Pointer-Driven Drag-to-Place & Interactive Placement', () => {
  const cleanups: Array<() => void> = [];
  const containers: HTMLDivElement[] = [];
  const roots: Root[] = [];
  let origInnerWidth = 1280;

  function mountComponent(element: React.ReactElement): {
    container: HTMLDivElement;
    root: Root;
  } {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    containers.push(container);
    roots.push(root);
    act(() => {
      root.render(element);
    });
    return { container, root };
  }

  function createStageViewportHost(rect: DOMRect): HTMLDivElement {
    const stage = document.createElement('div');
    stage.id = 'stage';
    const host = document.createElement('div');
    host.className = 'viewport-host';
    host.getBoundingClientRect = () => rect;
    stage.appendChild(host);
    document.body.appendChild(stage);
    containers.push(stage);
    return host;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      value: 1280,
      configurable: true,
      writable: true,
    });
    document.body.classList.remove('is-dragging-layout');
    useWorkspaceStore.getState().resetWorkspace();
    useLayoutStore.getState().resetLayout();
    useLocaleStore.getState().setLocale('en');
    useTaskStore.getState().clearNotices();
    useProfileStore.setState({
      profile: createDefaultUserProfile('2026-01-01T00:00:00.000Z'),
      provider: null,
      loaded: false,
      saving: false,
      lastError: null,
    });
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    while (roots.length > 0) {
      const r = roots.pop()!;
      act(() => {
        r.unmount();
      });
    }
    while (containers.length > 0) {
      containers.pop()!.remove();
    }
    document.body.innerHTML = '';
    document.body.classList.remove('is-dragging-layout');
    Object.defineProperty(window, 'innerWidth', {
      value: origInnerWidth,
      configurable: true,
      writable: true,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    const win = window as unknown as HostWindow;
    win.KiCadWebHost?.dispose?.();
    delete win.KiCadWebHost;
    delete win.FS;
    delete win.wxElementRegistry;
    localStorage.clear();
    useWorkspaceStore.getState().resetWorkspace();
    useLayoutStore.getState().resetLayout();
    useLocaleStore.getState().setLocale('en');
    useTaskStore.getState().clearNotices();
  });

  // ==========================================================================
  // 1. C++ Bridge & Embind Contract
  // ==========================================================================
  describe('1. C++ Bridge & Embind Contract', () => {
    it('mirrors kicad_web_placement_sync.h byte-identically with <wx/weakref.h> and zero forbidden tokens', () => {
      expect(fs.existsSync(WEB_GUI_BRIDGE_PATH)).toBe(true);
      expect(fs.existsSync(MIRROR_BRIDGE_PATH)).toBe(true);

      const webGuiBytes = fs.readFileSync(WEB_GUI_BRIDGE_PATH);
      const mirrorBytes = fs.readFileSync(MIRROR_BRIDGE_PATH);
      expect(Buffer.compare(webGuiBytes, mirrorBytes)).toBe(0);

      const header = webGuiBytes.toString('utf8');
      expect(header.toLowerCase()).not.toContain(FORBIDDEN_TOKEN);
      expect(header).toContain('#include <wx/weakref.h>');
    });

    it('supports interactive flag in ParseOptionalPositionMm and ParseAndPrepare* helpers', () => {
      const header = fs.readFileSync(WEB_GUI_BRIDGE_PATH, 'utf8');

      expect(header).toMatch(
        /ParseOptionalPositionMm\([\s\S]*bool\*\s*aOutInteractive\s*=\s*nullptr/,
      );
      expect(header).toContain('pos.contains( "interactive" )');
      expect(header).toContain('if( !pos.contains( "x" ) && !pos.contains( "y" ) && interactive )');
      expect(header).toMatch(
        /ParseAndPrepareFootprint\([\s\S]*bool\*\s*aOutInteractive\s*=\s*nullptr/,
      );
      expect(header).toMatch(
        /ParseAndPrepareSymbol\([\s\S]*bool\*\s*aOutInteractive\s*=\s*nullptr/,
      );
    });

    it('commits symbols/footprints with AddToScreen, SCH_COMMIT Added/Push, and ForceRefresh()', () => {
      const header = fs.readFileSync(WEB_GUI_BRIDGE_PATH, 'utf8');

      const commitSymMatch = header.match(
        /inline bool CommitPlacedSymbol\([\s\S]*?\n\}/,
      );
      expect(commitSymMatch).not.toBeNull();
      const commitSymBody = commitSymMatch![0];
      expect(commitSymBody).toContain('aFrame->AddToScreen( sym, screen )');
      expect(commitSymBody).toContain('commit.Added( sym, screen )');
      expect(commitSymBody).toContain('commit.Push( _( "Place Symbol" ) )');
      expect(commitSymBody).toContain('canvas->ForceRefresh()');

      const commitFpMatch = header.match(
        /inline bool CommitPlacedFootprint\([\s\S]*?\n\}/,
      );
      expect(commitFpMatch).not.toBeNull();
      expect(commitFpMatch![0]).toContain('canvas->ForceRefresh()');
    });

    it('primes cursor, cancels interactive twice, and calls ForceRefresh() in RunInteractiveSymbolPlacement & RunInteractiveFootprintPlacement', () => {
      const header = fs.readFileSync(WEB_GUI_BRIDGE_PATH, 'utf8');

      const symMatch = header.match(
        /inline void RunInteractiveSymbolPlacement\([\s\S]*?\n\}/,
      );
      expect(symMatch).not.toBeNull();
      const symBody = symMatch![0];
      expect(symBody).toContain('bool aHasPos');
      expect(symBody).toContain('const VECTOR2I& aPosIU');
      expect(symBody.match(/ACTIONS::cancelInteractive/g)).toHaveLength(2);
      expect(symBody).toContain('vc->SetCursorPosition( VECTOR2D( startPos ), false )');
      expect(symBody).not.toContain('vc->GetMousePosition()');
      expect(symBody).toContain('canvas->ForceRefresh()');

      const fpMatch = header.match(
        /inline bool RunInteractiveFootprintPlacement\([\s\S]*?\n\}/,
      );
      expect(fpMatch).not.toBeNull();
      const fpBody = fpMatch![0];
      expect(fpBody).toContain('bool aHasPos');
      expect(fpBody).toContain('const VECTOR2I& aPosIU');
      expect(fpBody.match(/ACTIONS::cancelInteractive/g)).toHaveLength(2);
      expect(fpBody).toContain('vc->SetCursorPosition( VECTOR2D( startPos ), false )');
      expect(fpBody).not.toContain('vc->GetMousePosition()');
      expect(fpBody).toContain('wxWeakRef<PCB_EDIT_FRAME>');
      expect(fpBody).toContain('aFrame->CallAfter(');
      expect(fpBody).toContain('c->ForceRefresh()');
      expect(fpBody).toContain('canvas->ForceRefresh()');
    });

    it('dispatches interactive mode in eeschema_embind.cpp and pcbnew_embind.cpp with applyBusy deadlock guard', () => {
      const eeschemaSrc = fs.readFileSync(EESCHEMA_EMBIND_PATH, 'utf8');
      const pcbnewSrc = fs.readFileSync(PCBNEW_EMBIND_PATH, 'utf8');

      const schFnMatch = eeschemaSrc.match(
        /std::string schWebPlaceSymbol\([\s\S]*?\n\}/,
      );
      expect(schFnMatch).not.toBeNull();
      const schFn = schFnMatch![0];
      expect(schFn).toContain('const bool useInteractive = interactive || !hasPos;');
      expect(schFn).toContain('RunInteractiveSymbolPlacement(');
      expect(schFn).toContain('{ "interactive", useInteractive }');
      expect(schFn).toContain('canvas->ForceRefresh()');
      expect(schFn).toContain('fr->Refresh()');

      const pcbFnMatch = pcbnewSrc.match(
        /std::string pcbWebPlaceFootprint\([\s\S]*?\n\}/,
      );
      expect(pcbFnMatch).not.toBeNull();
      const pcbFn = pcbFnMatch![0];
      expect(pcbFn).toContain('const bool useInteractive = interactive || !hasPos;');
      expect(pcbFn).toContain(`if( ${COLLAB_NS}::applyBusy() )`);
      expect(pcbFn).toContain('fr->CallAfter(');
      expect(pcbFn.match(/ACTIONS::cancelInteractive/g)).toHaveLength(2);
      expect(pcbFn).toContain('RunInteractiveFootprintPlacement(');
      expect(pcbFn).toContain('{ "interactive", useInteractive }');
    });
  });

  // ==========================================================================
  // 2. engine-host.html + WasmEngineAdapter interactive + focus contract
  // ==========================================================================
  describe('2. engine-host.html + WasmEngineAdapter interactive + focus contract', () => {
    it('serializes { x, y, interactive: true } and { interactive: true } without premature dirtying on sch & pcb', async () => {
      const symPayload = makeSampleSymbolPayload();
      const schHarness = await bootHostWithFakeModule('sch', 'main.kicad_sch');
      cleanups.push(() => schHarness.adapter.dispose());

      const schDirty: boolean[] = [];
      schHarness.adapter.on('dirtyChanged', ({ dirty }) => schDirty.push(dirty));

      await schHarness.adapter.placeSymbol(symPayload, { x: 12.5, y: 24.75 }, { interactive: true });
      expect(schHarness.mod.kicadWebPlaceSymbol).toHaveBeenLastCalledWith(
        JSON.stringify(symPayload),
        JSON.stringify({ x: 12.5, y: 24.75, interactive: true }),
      );
      expect(schHarness.adapter.isDirty()).toBe(false);
      expect(schDirty).toEqual([]);

      await schHarness.adapter.placeSymbol(symPayload, undefined, { interactive: true });
      expect(schHarness.mod.kicadWebPlaceSymbol).toHaveBeenLastCalledWith(
        JSON.stringify(symPayload),
        JSON.stringify({ interactive: true }),
      );
      expect(schHarness.adapter.isDirty()).toBe(false);
      expect(schDirty).toEqual([]);

      schHarness.win.kicadCollab!.onItems('{}');
      expect(schHarness.adapter.isDirty()).toBe(true);
      expect(schDirty).toEqual([true]);

      const fpPayload = makeSampleFootprintPayload();
      const pcbHarness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb');
      cleanups.push(() => pcbHarness.adapter.dispose());

      const pcbDirty: boolean[] = [];
      pcbHarness.adapter.on('dirtyChanged', ({ dirty }) => pcbDirty.push(dirty));

      await pcbHarness.adapter.placeFootprint(fpPayload, { x: 40, y: 55 }, { interactive: true });
      expect(pcbHarness.mod.kicadWebPlaceFootprint).toHaveBeenLastCalledWith(
        JSON.stringify(fpPayload),
        JSON.stringify({ x: 40, y: 55, interactive: true }),
      );
      expect(pcbHarness.adapter.isDirty()).toBe(false);
      expect(pcbDirty).toEqual([]);

      pcbHarness.win.kicadCollab!.onItems('{}');
      expect(pcbHarness.adapter.isDirty()).toBe(true);
      expect(pcbDirty).toEqual([true]);
    });

    it('preserves backward-compatibility when options are omitted', async () => {
      const symPayload = makeSampleSymbolPayload();
      const harness = await bootHostWithFakeModule('sch', 'main.kicad_sch', {
        customizeModule: (mod) => {
          mod.kicadWebPlaceSymbol = vi.fn(() =>
            JSON.stringify({ ok: true, queued: true, interactive: false }),
          );
        },
      });
      cleanups.push(() => harness.adapter.dispose());

      await harness.adapter.placeSymbol(symPayload, { x: 10, y: 20 });
      expect(harness.mod.kicadWebPlaceSymbol).toHaveBeenLastCalledWith(
        JSON.stringify(symPayload),
        JSON.stringify({ x: 10, y: 20 }),
      );

      await harness.adapter.placeSymbol(symPayload);
      expect(harness.mod.kicadWebPlaceSymbol).toHaveBeenLastCalledWith(
        JSON.stringify(symPayload),
        '',
      );
    });

    it('focusViewport(vx, vy) focuses iframe, contentWindow, and #canvas and dispatches a single bubbling mousemove', async () => {
      const iframeStub = {
        style: {} as Record<string, string>,
        focus: vi.fn(),
        contentWindow: { focus: vi.fn() },
      };
      const harness = await bootHostWithFakeModule('sch', 'main.kicad_sch', { iframeStub });
      cleanups.push(() => harness.adapter.dispose());

      const canvas = document.getElementById('canvas') as HTMLCanvasElement;
      const canvasFocusSpy = vi.spyOn(canvas, 'focus');
      const canvasMoves: Array<{ x: number; y: number; bubbles: boolean }> = [];
      const docMoves: Array<{ x: number; y: number; target: EventTarget | null }> = [];

      canvas.addEventListener('mousemove', (ev) => {
        canvasMoves.push({ x: ev.clientX, y: ev.clientY, bubbles: ev.bubbles });
      });
      document.addEventListener('mousemove', (ev) => {
        docMoves.push({ x: ev.clientX, y: ev.clientY, target: ev.target });
      });

      harness.adapter.focusViewport(185, 240);

      expect(iframeStub.focus).toHaveBeenCalledTimes(1);
      expect(iframeStub.contentWindow.focus).toHaveBeenCalledTimes(1);
      expect(canvasFocusSpy).toHaveBeenCalledTimes(1);
      expect(canvasMoves).toEqual([{ x: 185, y: 240, bubbles: true }]);
      expect(docMoves).toEqual([{ x: 185, y: 240, target: canvas }]);

      // Calling without coordinates focuses without dispatching mousemove
      harness.adapter.focusViewport();
      expect(canvasFocusSpy).toHaveBeenCalledTimes(2);
      expect(canvasMoves).toHaveLength(1);
      expect(docMoves).toHaveLength(1);
    });
  });

  // ==========================================================================
  // 3. LibraryPanel pointer-drag handoff (sch and pcb, WASM & mock)
  // ==========================================================================
  describe('3. LibraryPanel pointer-drag handoff (sch and pcb, WASM & mock)', () => {
    const symRecord: LibraryRecord = {
      id: 'Device:R',
      providerId: 'test-lib',
      name: '10 kΩ',
      refPrefix: 'R',
      symbolLibId: 'Device:R',
      footprintLibId: 'Resistor_SMD:R_0603_1608Metric',
      fields: { Description: 'Resistor 10k' },
    };

    const fpRecord: LibraryRecord = {
      id: 'Resistor_SMD:R_0603_1608Metric',
      providerId: 'test-lib',
      name: 'R_0603',
      refPrefix: 'R',
      footprintLibId: 'Resistor_SMD:R_0603_1608Metric',
      fields: { Description: 'SMD 0603 Resistor' },
    };

    it('activates ghost >6px, clears selection, adds body.is-dragging-layout, and hands off immediately on sch viewport entry', async () => {
      const symPayload = makeSampleSymbolPayload();
      const provider = makeFakeLibraryProvider([symRecord], async () => symPayload);
      const wasmSch = createMockWasmEngine('sch');
      const schTab: DocumentRef = {
        id: 'proj::main.kicad_sch',
        projectId: 'proj',
        path: 'main.kicad_sch',
        name: 'main.kicad_sch',
        kind: 'sch',
      };

      useWorkspaceStore.getState().registerServices({
        engineFactory: () => wasmSch,
        workspaceProviders: [],
        libraryProviders: [provider],
      });

      createStageViewportHost(makeRect(300, 60, 800, 600));
      const removeAllRangesSpy = vi.fn();
      vi.spyOn(window, 'getSelection').mockReturnValue({
        removeAllRanges: removeAllRangesSpy,
      } as unknown as Selection);

      const ctx = createMockWorkbenchContext({ activeTab: schTab, activeEngine: wasmSch });
      const { container } = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: ctx }, React.createElement(LibraryPanel)),
      );
      await act(async () => {
        await flushPromises(8);
      });

      const row = container.querySelector('tr[data-part="Device:R"]') as HTMLTableRowElement | null;
      expect(row).not.toBeNull();

      // Pointer down + <= 6px jitter does NOT activate drag
      act(() => {
        dispatchPointerEvent(row!, 'pointerdown', { clientX: 80, clientY: 200, button: 0, pointerId: 1 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 84, clientY: 203, pointerId: 1 });
      });
      expect(container.querySelector('.lib-drag-ghost')).toBeNull();
      expect(document.body.classList.contains('is-dragging-layout')).toBe(false);
      expect(provider.resolvePayload).not.toHaveBeenCalled();

      // Move > 6px outside viewport -> activates ghost, clears selection, sets is-dragging-layout, starts resolvePayload
      act(() => {
        dispatchPointerEvent(window, 'pointermove', { clientX: 120, clientY: 200, pointerId: 1 });
      });
      const ghost = container.querySelector('.lib-drag-ghost') as HTMLElement | null;
      expect(ghost).not.toBeNull();
      expect(ghost!.textContent).toContain('10 kΩ');
      expect(ghost!.textContent).toContain('Device:R');
      expect(removeAllRangesSpy).toHaveBeenCalledTimes(1);
      expect(document.body.classList.contains('is-dragging-layout')).toBe(true);
      expect(provider.resolvePayload).toHaveBeenCalledTimes(1);
      expect(provider.resolvePayload).toHaveBeenCalledWith('Device:R');

      // Move into #stage .viewport-host (BEFORE pointerup!) -> immediate handoff
      act(() => {
        dispatchPointerEvent(window, 'pointermove', { clientX: 460, clientY: 260, pointerId: 1 });
      });
      expect(container.querySelector('.lib-drag-ghost')).toBeNull();
      expect(document.body.classList.contains('is-dragging-layout')).toBe(false);
      await act(async () => {
        await flushPromises(6);
      });

      expect(wasmSch.focusViewport).toHaveBeenCalledWith(160, 200);
      expect(wasmSch.screenToWorldMm).toHaveBeenCalledWith(160, 200);
      expect(wasmSch.placeSymbol).toHaveBeenCalledWith(
        symPayload,
        { x: 40, y: 50 },
        { interactive: true },
      );
    });

    it('hands off immediately on pcb viewport entry with placeFootprint(..., { interactive: true })', async () => {
      const fpPayload = makeSampleFootprintPayload();
      const provider = makeFakeLibraryProvider([fpRecord], async () => fpPayload);
      const wasmPcb = createMockWasmEngine('pcb');
      const pcbTab: DocumentRef = {
        id: 'proj::board.kicad_pcb',
        projectId: 'proj',
        path: 'board.kicad_pcb',
        name: 'board.kicad_pcb',
        kind: 'pcb',
      };

      useWorkspaceStore.getState().registerServices({
        engineFactory: () => wasmPcb,
        workspaceProviders: [],
        libraryProviders: [provider],
      });

      createStageViewportHost(makeRect(250, 50, 700, 500));
      const ctx = createMockWorkbenchContext({ activeTab: pcbTab, activeEngine: wasmPcb });
      const { container } = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: ctx }, React.createElement(LibraryPanel)),
      );
      await act(async () => {
        await flushPromises(8);
      });

      const row = container.querySelector(
        'tr[data-part="Resistor_SMD:R_0603_1608Metric"]',
      ) as HTMLTableRowElement;
      act(() => {
        dispatchPointerEvent(row, 'pointerdown', { clientX: 60, clientY: 160, button: 0, pointerId: 2 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 100, clientY: 160, pointerId: 2 });
      });
      expect(container.querySelector('.lib-drag-ghost')).not.toBeNull();

      await act(async () => {
        dispatchPointerEvent(window, 'pointermove', { clientX: 450, clientY: 250, pointerId: 2 });
        await flushPromises(6);
      });

      expect(wasmPcb.focusViewport).toHaveBeenCalledWith(200, 200);
      expect(wasmPcb.screenToWorldMm).toHaveBeenCalledWith(200, 200);
      expect(wasmPcb.placeFootprint).toHaveBeenCalledWith(
        fpPayload,
        { x: 50, y: 50 },
        { interactive: true },
      );
      expect(wasmPcb.placeSymbol).not.toHaveBeenCalled();
    });

    it('routes mock engine handoff via setPendingPlacePart + setTool("place")', async () => {
      const symPayload = makeSampleSymbolPayload();
      const provider = makeFakeLibraryProvider([symRecord], async () => symPayload);
      const mockEngine = new MockEngineAdapter({ kind: 'sch' });
      cleanups.push(() => mockEngine.dispose());
      const setToolSpy = vi.spyOn(mockEngine, 'setTool').mockResolvedValue(undefined);
      const placeSymSpy = vi.spyOn(mockEngine, 'placeSymbol');
      const setPendingPlacePart = vi.fn();

      const schTab: DocumentRef = {
        id: 'proj::main.kicad_sch',
        projectId: 'proj',
        path: 'main.kicad_sch',
        name: 'main.kicad_sch',
        kind: 'sch',
      };

      useWorkspaceStore.getState().registerServices({
        engineFactory: () => mockEngine,
        workspaceProviders: [],
        libraryProviders: [provider],
      });

      createStageViewportHost(makeRect(300, 60, 800, 600));
      const ctx = createMockWorkbenchContext({
        activeTab: schTab,
        activeEngine: mockEngine,
        setPendingPlacePart,
      });
      const { container } = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: ctx }, React.createElement(LibraryPanel)),
      );
      await act(async () => {
        await flushPromises(8);
      });

      const row = container.querySelector('tr[data-part="Device:R"]') as HTMLTableRowElement;
      act(() => {
        dispatchPointerEvent(row, 'pointerdown', { clientX: 50, clientY: 180, button: 0, pointerId: 3 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 90, clientY: 180, pointerId: 3 });
      });

      await act(async () => {
        dispatchPointerEvent(window, 'pointermove', { clientX: 500, clientY: 220, pointerId: 3 });
        await flushPromises(6);
      });

      expect(setPendingPlacePart).toHaveBeenCalledWith(symPayload);
      expect(setToolSpy).toHaveBeenCalledWith('place');
      expect(placeSymSpy).not.toHaveBeenCalled();
    });

    it('clears ghost immediately while resolvePayload is pending, and aborts handoff if tab, engine, or mount changes', async () => {
      const symPayload = makeSampleSymbolPayload();

      // Case A: Slow resolvePayload still clears ghost immediately and places when settled
      const deferred1 = createDeferred<KiCadLibraryPayload>();
      const provider1 = makeFakeLibraryProvider([symRecord], () => deferred1.promise);
      const wasm1 = createMockWasmEngine('sch');
      const tab1: DocumentRef = {
        id: 'proj::sheet1.kicad_sch',
        projectId: 'proj',
        path: 'sheet1.kicad_sch',
        name: 'sheet1.kicad_sch',
        kind: 'sch',
      };
      useWorkspaceStore.getState().registerServices({
        engineFactory: () => wasm1,
        workspaceProviders: [],
        libraryProviders: [provider1],
      });
      createStageViewportHost(makeRect(300, 60, 800, 600));

      const ctx1 = createMockWorkbenchContext({ activeTab: tab1, activeEngine: wasm1 });
      const { container, root } = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: ctx1 }, React.createElement(LibraryPanel)),
      );
      await act(async () => {
        await flushPromises(8);
      });

      const row = container.querySelector('tr[data-part="Device:R"]') as HTMLTableRowElement;
      act(() => {
        dispatchPointerEvent(row, 'pointerdown', { clientX: 40, clientY: 120, button: 0, pointerId: 10 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 80, clientY: 120, pointerId: 10 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 420, clientY: 160, pointerId: 10 });
      });
      expect(container.querySelector('.lib-drag-ghost')).toBeNull();
      expect(document.body.classList.contains('is-dragging-layout')).toBe(false);
      expect(wasm1.placeSymbol).not.toHaveBeenCalled();

      await act(async () => {
        deferred1.resolve(symPayload);
        await flushPromises(6);
      });
      expect(wasm1.placeSymbol).toHaveBeenCalledTimes(1);

      // Case B: Tab switches while resolvePayload is pending -> placement suppressed
      const deferredTabSwitch = createDeferred<KiCadLibraryPayload>();
      (provider1.resolvePayload as ReturnType<typeof vi.fn>).mockImplementationOnce(
        () => deferredTabSwitch.promise,
      );
      const rowAgain = container.querySelector('tr[data-part="Device:R"]') as HTMLTableRowElement;
      act(() => {
        dispatchPointerEvent(rowAgain, 'pointerdown', { clientX: 40, clientY: 120, button: 0, pointerId: 11 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 80, clientY: 120, pointerId: 11 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 420, clientY: 160, pointerId: 11 });
      });
      const tab2: DocumentRef = { ...tab1, id: 'proj::sheet2.kicad_sch', path: 'sheet2.kicad_sch', name: 'sheet2.kicad_sch' };
      act(() => {
        root.render(
          React.createElement(
            WorkbenchContext.Provider,
            { value: createMockWorkbenchContext({ activeTab: tab2, activeEngine: wasm1 }) },
            React.createElement(LibraryPanel),
          ),
        );
      });
      await act(async () => {
        deferredTabSwitch.resolve(symPayload);
        await flushPromises(6);
      });
      expect(wasm1.placeSymbol).toHaveBeenCalledTimes(1);

      // Case C: Engine switches while resolvePayload is pending -> placement suppressed
      const deferredEngineSwitch = createDeferred<KiCadLibraryPayload>();
      (provider1.resolvePayload as ReturnType<typeof vi.fn>).mockImplementationOnce(
        () => deferredEngineSwitch.promise,
      );
      const wasm2 = createMockWasmEngine('sch');
      const rowForC = container.querySelector('tr[data-part="Device:R"]') as HTMLTableRowElement;
      act(() => {
        dispatchPointerEvent(rowForC, 'pointerdown', { clientX: 40, clientY: 120, button: 0, pointerId: 12 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 80, clientY: 120, pointerId: 12 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 420, clientY: 160, pointerId: 12 });
      });
      act(() => {
        root.render(
          React.createElement(
            WorkbenchContext.Provider,
            { value: createMockWorkbenchContext({ activeTab: tab2, activeEngine: wasm2 }) },
            React.createElement(LibraryPanel),
          ),
        );
      });
      await act(async () => {
        deferredEngineSwitch.resolve(symPayload);
        await flushPromises(6);
      });
      expect(wasm1.placeSymbol).toHaveBeenCalledTimes(1);
      expect(wasm2.placeSymbol).not.toHaveBeenCalled();

      // Case D: Unmount while resolvePayload is pending -> placement suppressed
      const deferredUnmount = createDeferred<KiCadLibraryPayload>();
      (provider1.resolvePayload as ReturnType<typeof vi.fn>).mockImplementationOnce(
        () => deferredUnmount.promise,
      );
      const rowForD = container.querySelector('tr[data-part="Device:R"]') as HTMLTableRowElement;
      act(() => {
        dispatchPointerEvent(rowForD, 'pointerdown', { clientX: 40, clientY: 120, button: 0, pointerId: 13 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 80, clientY: 120, pointerId: 13 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 420, clientY: 160, pointerId: 13 });
      });
      act(() => {
        root.unmount();
      });
      await act(async () => {
        deferredUnmount.resolve(symPayload);
        await flushPromises(6);
      });
      expect(wasm2.placeSymbol).not.toHaveBeenCalled();
    });

    it('cancels cleanly before entering canvas on pointerup or Escape without calling placeSymbol/placeFootprint', async () => {
      const symPayload = makeSampleSymbolPayload();
      const provider = makeFakeLibraryProvider([symRecord], async () => symPayload);
      const wasmSch = createMockWasmEngine('sch');
      const schTab: DocumentRef = {
        id: 'proj::main.kicad_sch',
        projectId: 'proj',
        path: 'main.kicad_sch',
        name: 'main.kicad_sch',
        kind: 'sch',
      };

      useWorkspaceStore.getState().registerServices({
        engineFactory: () => wasmSch,
        workspaceProviders: [],
        libraryProviders: [provider],
      });
      createStageViewportHost(makeRect(300, 60, 800, 600));

      const ctx = createMockWorkbenchContext({ activeTab: schTab, activeEngine: wasmSch });
      const { container } = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: ctx }, React.createElement(LibraryPanel)),
      );
      await act(async () => {
        await flushPromises(8);
      });

      const row = container.querySelector('tr[data-part="Device:R"]') as HTMLTableRowElement;

      // Cancel via pointerup outside canvas
      act(() => {
        dispatchPointerEvent(row, 'pointerdown', { clientX: 50, clientY: 150, button: 0, pointerId: 21 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 110, clientY: 150, pointerId: 21 });
      });
      expect(container.querySelector('.lib-drag-ghost')).not.toBeNull();
      expect(document.body.classList.contains('is-dragging-layout')).toBe(true);

      await act(async () => {
        dispatchPointerEvent(window, 'pointerup', { clientX: 140, clientY: 150, pointerId: 21 });
        await flushPromises(4);
      });
      expect(container.querySelector('.lib-drag-ghost')).toBeNull();
      expect(document.body.classList.contains('is-dragging-layout')).toBe(false);
      expect(wasmSch.placeSymbol).not.toHaveBeenCalled();

      // Cancel via Escape key
      act(() => {
        dispatchPointerEvent(row, 'pointerdown', { clientX: 50, clientY: 150, button: 0, pointerId: 22 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 110, clientY: 150, pointerId: 22 });
      });
      expect(container.querySelector('.lib-drag-ghost')).not.toBeNull();

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await flushPromises(4);
      });
      expect(container.querySelector('.lib-drag-ghost')).toBeNull();
      expect(document.body.classList.contains('is-dragging-layout')).toBe(false);
      expect(wasmSch.placeSymbol).not.toHaveBeenCalled();
      expect(wasmSch.placeFootprint).not.toHaveBeenCalled();
    });

    it('collapses library panel side on narrow viewports (innerWidth <= 760) during canvas handoff', async () => {
      Object.defineProperty(window, 'innerWidth', {
        value: 640,
        configurable: true,
        writable: true,
      });
      useLayoutStore.getState().openPanel('library', true);
      expect(useLayoutStore.getState().leftOpen).toBe(true);

      const symPayload = makeSampleSymbolPayload();
      const provider = makeFakeLibraryProvider([symRecord], async () => symPayload);
      const wasmSch = createMockWasmEngine('sch');
      const schTab: DocumentRef = {
        id: 'proj::main.kicad_sch',
        projectId: 'proj',
        path: 'main.kicad_sch',
        name: 'main.kicad_sch',
        kind: 'sch',
      };

      useWorkspaceStore.getState().registerServices({
        engineFactory: () => wasmSch,
        workspaceProviders: [],
        libraryProviders: [provider],
      });
      createStageViewportHost(makeRect(260, 48, 380, 500));

      const ctx = createMockWorkbenchContext({ activeTab: schTab, activeEngine: wasmSch });
      const { container } = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: ctx }, React.createElement(LibraryPanel)),
      );
      await act(async () => {
        await flushPromises(8);
      });

      const row = container.querySelector('tr[data-part="Device:R"]') as HTMLTableRowElement;
      await act(async () => {
        dispatchPointerEvent(row, 'pointerdown', { clientX: 50, clientY: 140, button: 0, pointerId: 30 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 90, clientY: 140, pointerId: 30 });
        dispatchPointerEvent(window, 'pointermove', { clientX: 350, clientY: 180, pointerId: 30 });
        await flushPromises(6);
      });

      expect(useLayoutStore.getState().leftOpen).toBe(false);
      expect(wasmSch.placeSymbol).toHaveBeenCalledTimes(1);
    });
  });

  // ==========================================================================
  // 4. + Place button & EditorStage.handleDrop
  // ==========================================================================
  describe('4. + Place button & EditorStage.handleDrop', () => {
    it('clicking + Place focuses viewport center and places interactively on sch & pcb WASM engines', async () => {
      const symPayload = makeSampleSymbolPayload();
      const symRecord: LibraryRecord = {
        id: 'Device:R',
        providerId: 'test-lib',
        name: '10 kΩ',
        refPrefix: 'R',
        symbolLibId: 'Device:R',
        fields: { Description: 'Resistor' },
      };
      const provider = makeFakeLibraryProvider([symRecord], async () => symPayload);
      const wasmSch = createMockWasmEngine('sch');
      const schTab: DocumentRef = {
        id: 'proj::main.kicad_sch',
        projectId: 'proj',
        path: 'main.kicad_sch',
        name: 'main.kicad_sch',
        kind: 'sch',
      };

      useWorkspaceStore.getState().registerServices({
        engineFactory: () => wasmSch,
        workspaceProviders: [],
        libraryProviders: [provider],
      });
      createStageViewportHost(makeRect(200, 40, 800, 600));

      const { container } = mountComponent(
        React.createElement(
          WorkbenchContext.Provider,
          { value: createMockWorkbenchContext({ activeTab: schTab, activeEngine: wasmSch }) },
          React.createElement(LibraryPanel),
        ),
      );
      await act(async () => {
        await flushPromises(8);
      });

      const placeBtn = container.querySelector('button.lib-place-btn') as HTMLButtonElement | null;
      expect(placeBtn).not.toBeNull();
      expect(placeBtn!.disabled).toBe(false);

      await act(async () => {
        placeBtn!.click();
        await flushPromises(6);
      });

      expect(wasmSch.focusViewport).toHaveBeenCalledWith(400, 300);
      expect(wasmSch.screenToWorldMm).toHaveBeenCalledWith(400, 300);
      expect(wasmSch.placeSymbol).toHaveBeenCalledWith(
        symPayload,
        { x: 100, y: 75 },
        { interactive: true },
      );

      // Verify PCB + Place as well
      const fpPayload = makeSampleFootprintPayload();
      const fpRecord: LibraryRecord = {
        id: 'Resistor_SMD:R_0603_1608Metric',
        providerId: 'test-lib',
        name: 'R_0603',
        refPrefix: 'R',
        footprintLibId: 'Resistor_SMD:R_0603_1608Metric',
        fields: { Description: 'SMD 0603' },
      };
      const fpProvider = makeFakeLibraryProvider([fpRecord], async () => fpPayload);
      const wasmPcb = createMockWasmEngine('pcb');
      const pcbTab: DocumentRef = {
        id: 'proj::board.kicad_pcb',
        projectId: 'proj',
        path: 'board.kicad_pcb',
        name: 'board.kicad_pcb',
        kind: 'pcb',
      };
      useWorkspaceStore.getState().registerServices({
        engineFactory: () => wasmPcb,
        workspaceProviders: [],
        libraryProviders: [fpProvider],
      });
      const { container: pcbContainer } = mountComponent(
        React.createElement(
          WorkbenchContext.Provider,
          { value: createMockWorkbenchContext({ activeTab: pcbTab, activeEngine: wasmPcb }) },
          React.createElement(LibraryPanel),
        ),
      );
      await act(async () => {
        await flushPromises(8);
      });
      await act(async () => {
        (pcbContainer.querySelector('button.lib-place-btn') as HTMLButtonElement).click();
        await flushPromises(6);
      });
      expect(wasmPcb.focusViewport).toHaveBeenCalledWith(400, 300);
      expect(wasmPcb.placeFootprint).toHaveBeenCalledWith(
        fpPayload,
        { x: 100, y: 75 },
        { interactive: true },
      );
    });

    it('EditorStage.handleDrop focuses viewport and calls placeSymbol/placeFootprint with { interactive: true } on WASM engines', async () => {
      const symPayload = makeSampleSymbolPayload();
      const fpPayload = makeSampleFootprintPayload();
      const provider = makeFakeLibraryProvider([], async (id) =>
        id === 'fp-1' ? fpPayload : symPayload,
      );

      // Schematic drop on WASM engine
      const wasmSch = createMockWasmEngine('sch');
      const schTab: DocumentRef = {
        id: 'proj::main.kicad_sch',
        projectId: 'proj',
        path: 'main.kicad_sch',
        name: 'main.kicad_sch',
        kind: 'sch',
      };
      useWorkspaceStore.getState().registerServices({
        engineFactory: () => wasmSch,
        workspaceProviders: [],
        libraryProviders: [provider],
      });

      const { container: schContainer } = mountComponent(
        React.createElement(
          WorkbenchContext.Provider,
          { value: createMockWorkbenchContext({ activeTab: schTab, activeEngine: wasmSch }) },
          React.createElement(EditorStage),
        ),
      );
      const schViewport = schContainer.querySelector('#stage .viewport-host') as HTMLDivElement;
      schViewport.getBoundingClientRect = () => makeRect(100, 50, 600, 400);

      await act(async () => {
        const dropEv = new MouseEvent('drop', {
          bubbles: true,
          cancelable: true,
          clientX: 250,
          clientY: 170,
        });
        Object.defineProperty(dropEv, 'dataTransfer', {
          value: {
            types: [PART_MIME],
            getData: (mime: string) =>
              mime === PART_MIME ? JSON.stringify({ providerId: 'test-lib', recordId: 'sym-1' }) : '',
          },
        });
        schContainer.querySelector('#stage')!.dispatchEvent(dropEv);
        await flushPromises(6);
      });

      expect(wasmSch.focusViewport).toHaveBeenCalledWith(150, 120);
      expect(wasmSch.screenToWorldMm).toHaveBeenCalledWith(150, 120);
      expect(wasmSch.placeSymbol).toHaveBeenCalledWith(
        symPayload,
        { x: 37.5, y: 30 },
        { interactive: true },
      );

      // PCB drop on WASM engine
      const wasmPcb = createMockWasmEngine('pcb');
      const pcbTab: DocumentRef = {
        id: 'proj::board.kicad_pcb',
        projectId: 'proj',
        path: 'board.kicad_pcb',
        name: 'board.kicad_pcb',
        kind: 'pcb',
      };
      useWorkspaceStore.getState().registerServices({
        engineFactory: () => wasmPcb,
        workspaceProviders: [],
        libraryProviders: [provider],
      });

      const { container: pcbContainer } = mountComponent(
        React.createElement(
          WorkbenchContext.Provider,
          { value: createMockWorkbenchContext({ activeTab: pcbTab, activeEngine: wasmPcb }) },
          React.createElement(EditorStage),
        ),
      );
      const pcbViewport = pcbContainer.querySelector('#stage .viewport-host') as HTMLDivElement;
      pcbViewport.getBoundingClientRect = () => makeRect(100, 50, 600, 400);

      await act(async () => {
        const dropEv = new MouseEvent('drop', {
          bubbles: true,
          cancelable: true,
          clientX: 300,
          clientY: 250,
        });
        Object.defineProperty(dropEv, 'dataTransfer', {
          value: {
            types: [PART_MIME],
            getData: (mime: string) =>
              mime === PART_MIME ? JSON.stringify({ providerId: 'test-lib', recordId: 'fp-1' }) : '',
          },
        });
        pcbContainer.querySelector('#stage')!.dispatchEvent(dropEv);
        await flushPromises(6);
      });

      expect(wasmPcb.focusViewport).toHaveBeenCalledWith(200, 200);
      expect(wasmPcb.screenToWorldMm).toHaveBeenCalledWith(200, 200);
      expect(wasmPcb.placeFootprint).toHaveBeenCalledWith(
        fpPayload,
        { x: 50, y: 50 },
        { interactive: true },
      );
    });
  });
});
