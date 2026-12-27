// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppearanceState,
  EditorKind,
  EngineOutlineItem,
  PropertyContext,
  PropertyField,
  PropertyTargetKind,
  ToolId,
  WorkspaceServices,
} from '@kicad-web-gui/protocol';
import {
  CommandRegistry,
  createDefaultUserProfile,
  dictionaries,
  useLayoutStore,
  useLocaleStore,
  useProfileStore,
  useWorkspaceStore,
} from '@kicad-web-gui/core';
import {
  MockEngineAdapter,
  WasmEngineAdapter,
  createDefaultAppearance,
  createEngineAdapter,
  type WasmBridgeModule,
} from '@kicad-web-gui/engine-wasm';
import {
  BreadcrumbBar,
  ExplorerPanel,
  PropertiesPanel,
  ToolDock,
  WorkbenchContext,
  WorkbenchShell,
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
const WEB_GUI_BRIDGE_PATH = path.resolve(__dirname, '../engine/bridge/kicad_web_tool_params.h');
const WASM_BINDINGS_DIR = path.resolve(REPO_ROOT, 'cache/wasm-build/port-scripts/wasm/bindings');
const MIRROR_BRIDGE_PATH = path.join(WASM_BINDINGS_DIR, 'kicad_web_tool_params.h');
const PCBNEW_EMBIND_PATH = path.join(WASM_BINDINGS_DIR, 'pcbnew_embind.cpp');
const EESCHEMA_EMBIND_PATH = path.join(WASM_BINDINGS_DIR, 'eeschema_embind.cpp');
const KICAD_EDITOR_EMBIND_PATH = path.join(WASM_BINDINGS_DIR, 'kicad_editor_embind.cpp');
const ENGINE_HOST_HTML_PATH = path.resolve(__dirname, '../apps/web/public/engine-host.html');

const FORBIDDEN_TOKEN = 'pcb' + 'jam';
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
  kicadLayersSetVisible: ReturnType<typeof vi.fn>;
  kicadLayersSetActive: ReturnType<typeof vi.fn>;
  kicadWebGetGrid: ReturnType<typeof vi.fn>;
  kicadWebSetGrid: ReturnType<typeof vi.fn>;
  kicadTestRunAction: ReturnType<typeof vi.fn>;
  kicadWebGetAppearance: ReturnType<typeof vi.fn>;
  kicadWebGetProperties?: ReturnType<typeof vi.fn>;
  kicadWebSetProperty?: ReturnType<typeof vi.fn>;
  kicadWebGetToolParams?: ReturnType<typeof vi.fn>;
  kicadWebSetToolParam?: ReturnType<typeof vi.fn>;
  kicadWebGetOutline?: ReturnType<typeof vi.fn>;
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
    onToolParamsState?(jsonStr: string): void;
    onPropertiesState?(jsonStr: string): void;
    onGridState?(jsonStr: string): void;
    onLayersState?(jsonStr: string): void;
    onAppearanceState?(jsonStr: string): void;
    onSelection?(): void;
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

function makeDefaultAppearanceForHost(kind: EditorKind): AppearanceState {
  return createDefaultAppearance(kind, kind === 'pcb' || kind === 'sch' ? ['GND', 'VCC'] : []);
}

async function bootHostWithFakeModule(
  kind: EditorKind,
  entryPath: string,
  customizeModule?: (
    mod: FakeEmbindModule,
    ctx: {
      getSelection: () => string[];
      setSelection: (ids: string[]) => void;
      win: HostWindow;
    },
  ) => void,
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

  const appearanceState = makeDefaultAppearanceForHost(kind);
  let selectionIds: string[] = [];
  let gridVisible = true;
  let gridStepMm = kind === 'sch' || kind === 'sym' ? 1.27 : 0.5;
  let activeLayerId = 'F.Cu';
  let trackWidthMm = 0.25;
  let routerMode = 'walkaround';
  let padType = 'smd';
  let wireAngleMode = '90';
  let pinLengthMm = 2.54;

  const buildLiveToolParams = (toolId: string): PropertyField[] => {
    if (!toolId || toolId === 'select' || toolId === 'pan') return [];
    if (kind === 'pcb') {
      return [
        {
          id: 'activeLayerId',
          label: 'Active Layer',
          kind: 'enum',
          value: activeLayerId,
          choices: appearanceState.layers.map((l) => ({ value: l.id, label: l.id })),
        },
        { id: 'trackWidthMm', label: 'Track Width', kind: 'unit', value: trackWidthMm, unit: 'mm', step: 0.05, min: 0.05, max: 10 },
        { id: 'viaDiameterMm', label: 'Via Diameter', kind: 'unit', value: 0.6, unit: 'mm', step: 0.05, min: 0.1, max: 10 },
        { id: 'viaDrillMm', label: 'Via Drill', kind: 'unit', value: 0.3, unit: 'mm', step: 0.05, min: 0.05, max: 9.5 },
        {
          id: 'routerMode',
          label: 'Router Mode',
          kind: 'enum',
          value: routerMode,
          choices: [
            { value: 'highlight', label: 'Highlight' },
            { value: 'shove', label: 'Shove' },
            { value: 'walkaround', label: 'Walk Around' },
          ],
        },
        { id: 'lineWidthMm', label: 'Line Width', kind: 'unit', value: 0.15, unit: 'mm', step: 0.05, min: 0.01, max: 5 },
        { id: 'gridStepMm', label: 'Grid Step', kind: 'unit', value: gridStepMm, unit: 'mm', step: 0.05, min: 0.01, max: 25 },
        { id: 'gridVisible', label: 'Show Grid', kind: 'boolean', value: gridVisible },
      ];
    }
    if (kind === 'fp') {
      return [
        {
          id: 'activeLayerId',
          label: 'Active Layer',
          kind: 'enum',
          value: activeLayerId,
          choices: appearanceState.layers.map((l) => ({ value: l.id, label: l.id })),
        },
        {
          id: 'padType',
          label: 'Pad Type',
          kind: 'enum',
          value: padType,
          choices: [
            { value: 'smd', label: 'SMD' },
            { value: 'thru_hole', label: 'Through-Hole' },
            { value: 'np_thru_hole', label: 'NPTH' },
          ],
        },
        { id: 'padShape', label: 'Pad Shape', kind: 'enum', value: 'roundrect', choices: [{ value: 'rect', label: 'Rectangle' }, { value: 'roundrect', label: 'Rounded Rect' }] },
        { id: 'padSizeXMm', label: 'Pad Width', kind: 'unit', value: 1.5, unit: 'mm', step: 0.05, min: 0.05, max: 50 },
        { id: 'padSizeYMm', label: 'Pad Height', kind: 'unit', value: 0.8, unit: 'mm', step: 0.05, min: 0.05, max: 50 },
        { id: 'padDrillMm', label: 'Pad Drill', kind: 'unit', value: 0, unit: 'mm', step: 0.05, min: 0, max: 50 },
        { id: 'padRoundRectRatio', label: 'Corner Radius Ratio', kind: 'number', value: 25, unit: '%', step: 1, min: 0, max: 50 },
        { id: 'lineWidthMm', label: 'Line Width', kind: 'unit', value: 0.12, unit: 'mm', step: 0.05, min: 0.01, max: 5 },
        { id: 'gridStepMm', label: 'Grid Step', kind: 'unit', value: gridStepMm, unit: 'mm', step: 0.05, min: 0.01, max: 25 },
        { id: 'gridVisible', label: 'Show Grid', kind: 'boolean', value: gridVisible },
      ];
    }
    if (kind === 'sym') {
      return [
        { id: 'pinLengthMm', label: 'Pin Length', kind: 'unit', value: pinLengthMm, unit: 'mm', step: 0.25, min: 0.25, max: 25 },
        { id: 'pinNameSizeMm', label: 'Pin Name Size', kind: 'unit', value: 1.27, unit: 'mm', step: 0.1, min: 0.2, max: 10 },
        { id: 'pinNumberSizeMm', label: 'Pin Number Size', kind: 'unit', value: 1.27, unit: 'mm', step: 0.1, min: 0.2, max: 10 },
        { id: 'lineWidthMm', label: 'Line Width', kind: 'unit', value: 0.254, unit: 'mm', step: 0.05, min: 0, max: 5 },
        { id: 'defaultTextSizeMm', label: 'Default Text Size', kind: 'unit', value: 1.27, unit: 'mm', step: 0.1, min: 0.2, max: 20 },
        { id: 'gridStepMm', label: 'Grid Step', kind: 'unit', value: gridStepMm, unit: 'mm', step: 0.05, min: 0.05, max: 25 },
        { id: 'gridVisible', label: 'Show Grid', kind: 'boolean', value: gridVisible },
      ];
    }
    return [
      {
        id: 'wireAngleMode',
        label: 'Wire Angle Mode',
        kind: 'enum',
        value: wireAngleMode,
        choices: [
          { value: '90', label: '90°' },
          { value: '45', label: '45°' },
          { value: 'free', label: 'Free Angle' },
        ],
      },
      { id: 'defaultTextSizeMm', label: 'Default Text Size', kind: 'unit', value: 1.27, unit: 'mm', step: 0.1, min: 0.2, max: 20 },
      { id: 'lineWidthMm', label: 'Line Width', kind: 'unit', value: 0.1524, unit: 'mm', step: 0.05, min: 0.05, max: 5 },
      { id: 'gridStepMm', label: 'Grid Step', kind: 'unit', value: gridStepMm, unit: 'mm', step: 0.05, min: 0.05, max: 25 },
      { id: 'gridVisible', label: 'Show Grid', kind: 'boolean', value: gridVisible },
    ];
  };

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
        footprints: [{ uuid: 'fp-1', ref: 'U1', value: 'MCU' }],
      }),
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
    kicadWebGetGrid: vi.fn(() => JSON.stringify({ visible: gridVisible, stepMm: gridStepMm })),
    kicadWebSetGrid: vi.fn((vis: boolean, step: number) => {
      gridVisible = vis;
      if (step > 0) gridStepMm = step;
      return true;
    }),
    kicadTestRunAction: vi.fn(() => true),
    kicadWebGetAppearance: vi.fn(() => JSON.stringify(appearanceState)),
    kicadWebGetProperties: vi.fn(() => {
      if (selectionIds.length === 0) return '';
      return JSON.stringify({
        target: 'selection',
        title: `Item ${selectionIds[0]}`,
        alternateTargets: [
          { target: 'document', label: entryPath },
          { target: 'selection', label: `Selection (${selectionIds.length})` },
        ],
        groups: [
          {
            id: 'properties',
            label: 'Properties',
            fields: [{ id: 'ref', label: 'Reference', kind: 'string', value: 'U1' }],
          },
        ],
      } satisfies PropertyContext);
    }),
    kicadWebSetProperty: vi.fn(() => true),
    kicadWebGetToolParams: vi.fn((toolId: string) => JSON.stringify(buildLiveToolParams(toolId))),
    kicadWebSetToolParam: vi.fn((fieldId: string, valueJson: string) => {
      const val = JSON.parse(valueJson) as unknown;
      if (fieldId === 'activeLayerId') {
        activeLayerId = String(val);
        appearanceState.activeLayerId = activeLayerId;
      } else if (fieldId === 'trackWidthMm') {
        trackWidthMm = Number(val);
      } else if (fieldId === 'routerMode') {
        routerMode = String(val);
      } else if (fieldId === 'padType') {
        padType = String(val);
      } else if (fieldId === 'wireAngleMode') {
        wireAngleMode = String(val);
      } else if (fieldId === 'pinLengthMm') {
        pinLengthMm = Number(val);
      } else if (fieldId === 'gridStepMm') {
        gridStepMm = Number(val);
      } else if (fieldId === 'gridVisible') {
        gridVisible = Boolean(val);
      }
      return true;
    }),
    kicadWebGetOutline: vi.fn(() => {
      if (kind === 'sym') {
        return JSON.stringify([
          { id: 'pin-1', ref: '1', value: 'VCC', kind: 'pin', selected: selectionIds.includes('pin-1') },
          { id: 'fld-ref', ref: 'Reference', value: 'U', kind: 'field', selected: selectionIds.includes('fld-ref') },
        ]);
      }
      if (kind === 'fp') {
        return JSON.stringify([
          { id: 'pad-1', ref: '1', value: 'SMD 1.5×0.8mm', kind: 'pad', selected: selectionIds.includes('pad-1') },
          { id: 'fp-fld-ref', ref: 'Reference', value: 'REF**', kind: 'field', selected: selectionIds.includes('fp-fld-ref') },
          { id: 'fp-txt-1', ref: 'Text', value: 'PIN1', kind: 'text', selected: selectionIds.includes('fp-txt-1') },
        ]);
      }
      return '[]';
    }),
  };

  if (customizeModule) {
    customizeModule(mod, {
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

  await adapter.boot(new Map([[entryPath, enc.encode('(kicad_doc)')]]), entryPath, kind);

  return {
    adapter,
    bridge: capturedBridge!,
    mod: (win.Module as unknown as FakeEmbindModule) ?? mod,
    win,
    setSelection: (ids: string[]) => {
      selectionIds = ids;
    },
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
    },
    refreshEngineSnapshot: vi.fn(async () => {}),
    openSnapshotWithChoice: vi.fn(async () => {}),
    requestCloseTab: vi.fn(),
    requestCloseProject: vi.fn(),
    ...overrides,
  };
}

function flattenLeaves(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenLeaves(v as Record<string, unknown>, full));
    } else if (typeof v === 'string') {
      out[full] = v;
    }
  }
  return out;
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function flushPromises(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe('Stage 2D: Live ToolParams & 4-Editor Polish (sch, pcb, sym, fp)', () => {
  const cleanups: Array<() => void> = [];
  const containers: HTMLDivElement[] = [];
  const roots: Root[] = [];

  function mountComponent(element: React.ReactElement): HTMLDivElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    containers.push(container);
    roots.push(root);
    act(() => {
      root.render(element);
    });
    return container;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    useWorkspaceStore.getState().resetWorkspace();
    useLayoutStore.getState().resetLayout();
    useLocaleStore.getState().setLocale('en');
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
  });

  // ==========================================================================
  // 1. C++ Bridge & Embind Contract
  // ==========================================================================
  describe('1. C++ Bridge & Embind Contract', () => {
    it('mirrors kicad_web_tool_params.h byte-identically with zero forbidden vendor tokens', () => {
      expect(fs.existsSync(WEB_GUI_BRIDGE_PATH)).toBe(true);
      expect(fs.existsSync(MIRROR_BRIDGE_PATH)).toBe(true);

      const webGuiBytes = fs.readFileSync(WEB_GUI_BRIDGE_PATH);
      const mirrorBytes = fs.readFileSync(MIRROR_BRIDGE_PATH);
      expect(Buffer.compare(webGuiBytes, mirrorBytes)).toBe(0);

      const text = webGuiBytes.toString('utf8');
      expect(text.toLowerCase()).not.toContain(FORBIDDEN_TOKEN);
      expect(text).toContain('#ifdef KICAD_WEB_ENABLE_PCB');
      expect(text).toContain('#ifdef KICAD_WEB_ENABLE_SCH');
      expect(text).toContain('GetPcbToolParamsJson');
      expect(text).toContain('SetPcbToolParamJson');
      expect(text).toContain('GetPcbOutlineJson');
      expect(text).toContain('GetSchToolParamsJson');
      expect(text).toContain('SetSchToolParamJson');
      expect(text).toContain('GetSchOutlineJson');
    });

    it('registers kicadWebGetToolParams, kicadWebSetToolParam & kicadWebGetOutline across embind TUs with pcbBaseEditorActive/schBaseEditorActive dispatch', () => {
      const pcbnewSrc = fs.readFileSync(PCBNEW_EMBIND_PATH, 'utf8');
      const eeschemaSrc = fs.readFileSync(EESCHEMA_EMBIND_PATH, 'utf8');
      const mergedSrc = fs.readFileSync(KICAD_EDITOR_EMBIND_PATH, 'utf8');

      for (const fnName of ['kicadWebGetToolParams', 'kicadWebSetToolParam', 'kicadWebGetOutline']) {
        expect(pcbnewSrc).toContain(`function("${fnName}"`);
        expect(eeschemaSrc).toContain(`function("${fnName}"`);
        expect(mergedSrc).toContain(`function("${fnName}"`);
      }

      // Merged dispatcher must probe base frames (pcb + fp, sch + sym)
      expect(mergedSrc).toMatch(/webGetToolParams[\s\S]*pcbBaseEditorActive\(\)[\s\S]*schBaseEditorActive\(\)/);
      expect(mergedSrc).toMatch(/webSetToolParam[\s\S]*pcbBaseEditorActive\(\)[\s\S]*schBaseEditorActive\(\)/);
      expect(mergedSrc).toMatch(/webGetOutline[\s\S]*pcbBaseEditorActive\(\)[\s\S]*schBaseEditorActive\(\)/);

      // Standalone guards in per-editor TUs
      expect(pcbnewSrc).toMatch(/#ifndef KICAD_MERGED_EMBIND[\s\S]*kicadWebGetToolParams[\s\S]*kicadWebSetToolParam[\s\S]*kicadWebGetOutline/);
      expect(eeschemaSrc).toMatch(/#ifndef KICAD_MERGED_EMBIND[\s\S]*kicadWebGetToolParams[\s\S]*kicadWebSetToolParam[\s\S]*kicadWebGetOutline/);
    });
  });

  // ==========================================================================
  // 2. engine-host.html + WasmEngineAdapter Live ToolParams & 4-Editor Actions
  // ==========================================================================
  describe('2. engine-host.html + WasmEngineAdapter Live ToolParams & 4-Editor Actions', () => {
    it.each<{
      kind: EditorKind;
      entry: string;
      expectedToolIds: ToolId[];
      actionExpectations: Array<{ tool: ToolId; expectedAction: string | null }>;
    }>([
      {
        kind: 'sch',
        entry: 'main.kicad_sch',
        expectedToolIds: ['select', 'pan', 'line', 'via', 'label', 'place', 'text', 'measure'],
        actionExpectations: [
          { tool: 'select', expectedAction: 'common.InteractiveSelection.selectionTool' },
          { tool: 'pan', expectedAction: null },
          { tool: 'line', expectedAction: 'eeschema.InteractiveDrawingLineWireBus.drawWires' },
          { tool: 'via', expectedAction: 'eeschema.InteractiveDrawing.placeJunction' },
          { tool: 'label', expectedAction: 'eeschema.InteractiveDrawing.placeLabel' },
          { tool: 'place', expectedAction: 'eeschema.InteractiveDrawing.placeSymbol' },
          { tool: 'text', expectedAction: 'eeschema.InteractiveDrawing.placeSchematicText' },
          { tool: 'measure', expectedAction: null },
        ],
      },
      {
        kind: 'pcb',
        entry: 'board.kicad_pcb',
        expectedToolIds: ['select', 'pan', 'line', 'via', 'zone', 'place', 'text', 'measure'],
        actionExpectations: [
          { tool: 'select', expectedAction: 'common.InteractiveSelection.selectionTool' },
          { tool: 'pan', expectedAction: null },
          { tool: 'line', expectedAction: 'pcbnew.InteractiveRouter.SingleTrack' },
          { tool: 'via', expectedAction: 'pcbnew.InteractiveDrawing.via' },
          { tool: 'zone', expectedAction: 'pcbnew.InteractiveDrawing.zone' },
          { tool: 'place', expectedAction: 'pcbnew.EditorControl.placeFootprint' },
          { tool: 'text', expectedAction: 'pcbnew.InteractiveDrawing.text' },
          { tool: 'measure', expectedAction: 'common.Interactive.measureTool' },
        ],
      },
      {
        kind: 'sym',
        entry: 'lib.kicad_sym',
        expectedToolIds: ['select', 'pan', 'place', 'line', 'rect', 'circle', 'text', 'measure'],
        actionExpectations: [
          { tool: 'select', expectedAction: 'common.InteractiveSelection.selectionTool' },
          { tool: 'pan', expectedAction: null },
          { tool: 'place', expectedAction: 'eeschema.SymbolDrawing.placeSymbolPin' },
          { tool: 'line', expectedAction: 'eeschema.SymbolDrawing.drawSymbolLines' },
          { tool: 'rect', expectedAction: 'eeschema.InteractiveDrawing.drawRectangle' },
          { tool: 'circle', expectedAction: 'eeschema.InteractiveDrawing.drawCircle' },
          { tool: 'text', expectedAction: 'eeschema.SymbolDrawing.placeSymbolText' },
          { tool: 'measure', expectedAction: null },
        ],
      },
      {
        kind: 'fp',
        entry: 'part.kicad_mod',
        expectedToolIds: ['select', 'pan', 'place', 'line', 'rect', 'circle', 'text', 'measure'],
        actionExpectations: [
          { tool: 'select', expectedAction: 'common.InteractiveSelection.selectionTool' },
          { tool: 'pan', expectedAction: null },
          { tool: 'place', expectedAction: 'pcbnew.PadTool.placePad' },
          { tool: 'line', expectedAction: 'pcbnew.InteractiveDrawing.line' },
          { tool: 'rect', expectedAction: 'pcbnew.InteractiveDrawing.rectangle' },
          { tool: 'circle', expectedAction: 'pcbnew.InteractiveDrawing.circle' },
          { tool: 'text', expectedAction: 'pcbnew.InteractiveDrawing.text' },
          { tool: 'measure', expectedAction: 'common.Interactive.measureTool' },
        ],
      },
    ])(
      'maps 4-editor toolsets & verified KiCad 10.0.8 TOOL_ACTION strings for $kind',
      async ({ kind, entry, expectedToolIds, actionExpectations }) => {
        const harness = await bootHostWithFakeModule(kind, entry);
        cleanups.push(() => harness.adapter.dispose());

        expect(harness.adapter.getAvailableTools().map((t) => t.id)).toEqual(expectedToolIds);

        for (const { tool, expectedAction } of actionExpectations) {
          harness.mod.kicadTestRunAction.mockClear();
          await harness.adapter.setTool(tool);
          expect(harness.adapter.getStatus().activeTool).toBe(tool);
          if (expectedAction === null) {
            expect(harness.mod.kicadTestRunAction).not.toHaveBeenCalled();
          } else {
            expect(harness.mod.kicadTestRunAction).toHaveBeenCalledWith(expectedAction);
          }
        }

        harness.mod.kicadTestRunAction.mockClear();
        await harness.adapter.cancelTool();
        expect(harness.adapter.getStatus().activeTool).toBe('select');
        expect(harness.mod.kicadTestRunAction).toHaveBeenCalledWith('common.Interactive.cancel');
      },
    );

    it('wires live getToolParams, setToolParam, setProperty("tool"), onToolParamsState, and sym/fp kicadWebGetOutline', async () => {
      const pcbHarness = await bootHostWithFakeModule('pcb', 'board.kicad_pcb');
      cleanups.push(() => pcbHarness.adapter.dispose());

      const toolEvents: ToolId[] = [];
      const propContexts: PropertyContext[] = [];
      pcbHarness.adapter.on('toolChanged', ({ tool }) => toolEvents.push(tool));
      pcbHarness.adapter.on('propertiesChanged', ({ context }) => propContexts.push(context));

      // Activating an editing tool with no selection auto-focuses 'tool' target
      await pcbHarness.adapter.setTool('line');
      expect(toolEvents).toContain('line');
      expect(propContexts.at(-1)?.target).toBe('tool');
      expect(propContexts.at(-1)?.alternateTargets.map((a) => a.target)).toEqual(
        expect.arrayContaining(['document', 'tool']),
      );

      const liveParams = await pcbHarness.adapter.getToolParams();
      expect(liveParams.map((f) => f.id)).toEqual(
        expect.arrayContaining(['activeLayerId', 'trackWidthMm', 'viaDiameterMm', 'viaDrillMm', 'routerMode', 'lineWidthMm', 'gridStepMm', 'gridVisible']),
      );

      // setProperty(..., 'tool') routes cleanly through setToolParam
      await pcbHarness.adapter.setProperty('trackWidthMm', 0.45, 'tool');
      expect(pcbHarness.mod.kicadWebSetToolParam).toHaveBeenCalledWith('trackWidthMm', '0.45');
      expect((await pcbHarness.adapter.getToolParams()).find((f) => f.id === 'trackWidthMm')?.value).toBe(0.45);

      // activeLayerId & grid params sync status & appearance
      await pcbHarness.adapter.setToolParam('activeLayerId', 'B.Cu');
      expect(pcbHarness.adapter.getStatus().activeLayerId).toBe('B.Cu');
      expect((await pcbHarness.adapter.getAppearance()).activeLayerId).toBe('B.Cu');

      await pcbHarness.adapter.setToolParam('gridStepMm', 1.25);
      await pcbHarness.adapter.setToolParam('gridVisible', false);
      expect(pcbHarness.adapter.getStatus().gridStepMm).toBe(1.25);
      expect(pcbHarness.adapter.getStatus().gridVisible).toBe(false);

      // onToolParamsState push refreshes propertiesChanged
      const countBeforePush = propContexts.length;
      pcbHarness.win.kicadCollab?.onToolParamsState?.('[]');
      expect(propContexts.length).toBe(countBeforePush + 1);
      expect(propContexts.at(-1)?.target).toBe('tool');

      // cancelTool returns to select & document properties
      await pcbHarness.adapter.cancelTool();
      expect(propContexts.at(-1)?.target).toBe('document');

      // Symbol Editor outline via kicadWebGetOutline (pins + fields) + selection vs tool precedence
      const symHarness = await bootHostWithFakeModule('sym', 'opamp.kicad_sym');
      cleanups.push(() => symHarness.adapter.dispose());
      expect(symHarness.mod.kicadWebGetOutline).toHaveBeenCalled();
      expect(symHarness.adapter.getOutline()).toEqual([
        { id: 'pin-1', ref: '1', value: 'VCC', kind: 'pin', selected: false },
        { id: 'fld-ref', ref: 'Reference', value: 'U', kind: 'field', selected: false },
      ]);
      await symHarness.adapter.setTool('place');
      symHarness.setSelection(['pin-1']);
      const selWithTool = await symHarness.adapter.getProperties();
      expect(selWithTool.target).toBe('selection');
      expect(selWithTool.alternateTargets.map((a) => a.target)).toEqual(
        expect.arrayContaining(['document', 'selection', 'tool']),
      );
      expect((await symHarness.adapter.getProperties('tool')).target).toBe('tool');

      // Regression: deferred kicadWebSetToolParam pending overlay & onToolParamsState preserves 'tool' target despite selection
      let deferredTrackWidth = 0.25;
      const deferredHarness = await bootHostWithFakeModule('pcb', 'deferred.kicad_pcb', (mod) => {
        const origGet = mod.kicadWebGetToolParams!;
        mod.kicadWebGetToolParams = vi.fn((tid: string) => {
          const parsed = JSON.parse(origGet(tid) as string) as PropertyField[];
          return JSON.stringify(
            parsed.map((f) => (f.id === 'trackWidthMm' ? { ...f, value: deferredTrackWidth } : f)),
          );
        });
        // Deferred C++ coroutine: returns true without mutating deferredTrackWidth yet
        mod.kicadWebSetToolParam = vi.fn(() => true);
      });
      cleanups.push(() => deferredHarness.adapter.dispose());
      const deferredProps: PropertyContext[] = [];
      deferredHarness.adapter.on('propertiesChanged', ({ context }) => deferredProps.push(context));

      await deferredHarness.adapter.setTool('line');
      deferredHarness.setSelection(['fp-1']);
      await deferredHarness.adapter.setToolParam('trackWidthMm', 0.55);

      expect(deferredProps.at(-1)?.target).toBe('tool');
      expect(
        deferredProps.at(-1)?.groups[0]?.fields.find((f) => f.id === 'trackWidthMm')?.value,
      ).toBe(0.55);
      expect((await deferredHarness.adapter.getToolParams()).find((f) => f.id === 'trackWidthMm')?.value).toBe(0.55);

      // C++ coroutine completes and pushes onToolParamsState -> clears pending override & stays on 'tool'
      deferredTrackWidth = 0.6;
      deferredHarness.win.kicadCollab?.onToolParamsState?.(
        deferredHarness.mod.kicadWebGetToolParams!('line') as string,
      );
      expect(deferredProps.at(-1)?.target).toBe('tool');
      expect(
        deferredProps.at(-1)?.groups[0]?.fields.find((f) => f.id === 'trackWidthMm')?.value,
      ).toBe(0.6);

      // Footprint Editor outline via kicadWebGetOutline (pads + fields + texts)
      const fpHarness = await bootHostWithFakeModule('fp', 'soic8.kicad_mod');
      cleanups.push(() => fpHarness.adapter.dispose());
      expect(fpHarness.mod.kicadWebGetOutline).toHaveBeenCalled();
      expect(fpHarness.adapter.getOutline()).toEqual([
        { id: 'pad-1', ref: '1', value: 'SMD 1.5×0.8mm', kind: 'pad', selected: false },
        { id: 'fp-fld-ref', ref: 'Reference', value: 'REF**', kind: 'field', selected: false },
        { id: 'fp-txt-1', ref: 'Text', value: 'PIN1', kind: 'text', selected: false },
      ]);
    });

    it('falls back cleanly across all 4 editors when kicadWebGetToolParams / kicadWebSetToolParam are absent (older WASM)', async () => {
      for (const [kind, entry, sampleTool, fieldId, nextVal] of [
        ['pcb', 'legacy.kicad_pcb', 'line', 'routerMode', 'shove'],
        ['fp', 'legacy.kicad_mod', 'place', 'padType', 'thru_hole'],
        ['sch', 'legacy.kicad_sch', 'line', 'wireAngleMode', '45'],
        ['sym', 'legacy.kicad_sym', 'place', 'pinLengthMm', 5.08],
      ] as Array<[EditorKind, string, ToolId, string, unknown]>) {
        const harness = await bootHostWithFakeModule(kind, entry, (mod) => {
          delete mod.kicadWebGetToolParams;
          delete mod.kicadWebSetToolParam;
        });
        cleanups.push(() => harness.adapter.dispose());

        await harness.adapter.setTool(sampleTool);
        const params = await harness.adapter.getToolParams();
        expect(params.length).toBeGreaterThan(0);
        expect(params.some((f) => f.id === fieldId)).toBe(true);

        await harness.adapter.setToolParam(fieldId, nextVal);
        const updated = await harness.adapter.getToolParams();
        expect(updated.find((f) => f.id === fieldId)?.value).toBe(nextVal);
        harness.adapter.dispose();
      }
    });
  });

  // ==========================================================================
  // 3. MockEngineAdapter 4-Editor Toolsets, ToolParams & 14 FP Layers
  // ==========================================================================
  describe('3. MockEngineAdapter 4-Editor Toolsets, ToolParams & 14 FP Layers', () => {
    it('exposes all 14 footprint layers in createDefaultAppearance("fp") with F.Cu active', () => {
      const fpApp = createDefaultAppearance('fp');
      expect(fpApp.supportsLayers).toBe(true);
      expect(fpApp.supportsOpacity).toBe(true);
      expect(fpApp.activeLayerId).toBe('F.Cu');
      expect(fpApp.layers.map((l) => l.id)).toEqual([
        'F.Cu',
        'B.Cu',
        'F.SilkS',
        'B.SilkS',
        'F.Fab',
        'B.Fab',
        'F.CrtYd',
        'B.CrtYd',
        'F.Mask',
        'B.Mask',
        'F.Paste',
        'B.Paste',
        'Edge.Cuts',
        'Dwgs.User',
      ]);
      expect(fpApp.layers.find((l) => l.id === 'F.Cu')?.active).toBe(true);
    });

    it('provides tailored 4-editor toolsets, mutates all ToolParams cleanly, and auto-focuses tool properties', async () => {
      // PCB
      const pcb = new MockEngineAdapter({ kind: 'pcb' });
      await pcb.boot(new Map([['board.kicad_pcb', enc.encode('(kicad_pcb)')]]), 'board.kicad_pcb', 'pcb');
      expect(pcb.getAvailableTools().map((t) => t.id)).toEqual([
        'select', 'pan', 'line', 'via', 'zone', 'place', 'text', 'measure',
      ]);
      expect(await pcb.getToolParams()).toEqual([]);
      await pcb.setTool('line');
      expect((await pcb.getProperties()).target).toBe('tool');

      await pcb.setToolParam('trackWidthMm', 0.4);
      await pcb.setToolParam('viaDiameterMm', 0.8);
      await pcb.setToolParam('viaDrillMm', 0.4);
      await pcb.setToolParam('routerMode', 'shove');
      await pcb.setToolParam('lineWidthMm', 0.25);
      await pcb.setToolParam('gridStepMm', 1.0);
      await pcb.setToolParam('gridVisible', false);
      await pcb.setProperty('activeLayerId', 'B.Cu', 'tool');

      // Regression: measure tool auto-focuses 'tool' target consistently with getToolParams()
      await pcb.setTool('measure');
      expect((await pcb.getProperties()).target).toBe('tool');
      await pcb.setTool('line');

      const pcbParams = await pcb.getToolParams();
      expect(Object.fromEntries(pcbParams.map((f) => [f.id, f.value]))).toMatchObject({
        activeLayerId: 'B.Cu',
        trackWidthMm: 0.4,
        viaDiameterMm: 0.8,
        viaDrillMm: 0.4,
        routerMode: 'shove',
        lineWidthMm: 0.25,
        gridStepMm: 1.0,
        gridVisible: false,
      });
      pcb.dispose();

      // Footprint Editor
      const fp = new MockEngineAdapter({ kind: 'fp' });
      await fp.boot(new Map([['part.kicad_mod', enc.encode('(footprint "Test")')]]), 'part.kicad_mod', 'fp');
      expect(fp.getAvailableTools().map((t) => t.id)).toEqual([
        'select', 'pan', 'place', 'line', 'rect', 'circle', 'text', 'measure',
      ]);
      await fp.setTool('place');
      await fp.setToolParam('padType', 'thru_hole');
      await fp.setToolParam('padShape', 'oval');
      await fp.setToolParam('padSizeXMm', 2.0);
      await fp.setToolParam('padSizeYMm', 1.2);
      await fp.setToolParam('padDrillMm', 0.9);
      await fp.setToolParam('padRoundRectRatio', 30);

      const fpParams = await fp.getToolParams();
      expect(Object.fromEntries(fpParams.map((f) => [f.id, f.value]))).toMatchObject({
        padType: 'thru_hole',
        padShape: 'oval',
        padSizeXMm: 2.0,
        padSizeYMm: 1.2,
        padDrillMm: 0.9,
        padRoundRectRatio: 30,
      });

      // Switching back to SMD zeros pad drill
      await fp.setToolParam('padType', 'smd');
      expect((await fp.getToolParams()).find((f) => f.id === 'padDrillMm')?.value).toBe(0);
      fp.dispose();

      // Schematic Editor
      const sch = new MockEngineAdapter({ kind: 'sch' });
      await sch.boot(new Map([['main.kicad_sch', enc.encode('(kicad_sch)')]]), 'main.kicad_sch', 'sch');
      expect(sch.getAvailableTools().map((t) => t.id)).toEqual([
        'select', 'pan', 'line', 'via', 'label', 'place', 'text', 'measure',
      ]);
      await sch.setTool('label');
      await sch.setToolParam('wireAngleMode', 'free');
      await sch.setToolParam('defaultTextSizeMm', 2.0);
      await sch.setToolParam('lineWidthMm', 0.3);

      const schParams = await sch.getToolParams();
      expect(Object.fromEntries(schParams.map((f) => [f.id, f.value]))).toMatchObject({
        wireAngleMode: 'free',
        defaultTextSizeMm: 2.0,
        lineWidthMm: 0.3,
      });
      sch.dispose();

      // Symbol Editor
      const sym = new MockEngineAdapter({ kind: 'sym' });
      await sym.boot(new Map([['part.kicad_sym', enc.encode('(kicad_symbol_lib)')]]), 'part.kicad_sym', 'sym');
      expect(sym.getAvailableTools().map((t) => t.id)).toEqual([
        'select', 'pan', 'place', 'line', 'rect', 'circle', 'text', 'measure',
      ]);
      await sym.setTool('rect');
      await sym.setToolParam('pinLengthMm', 5.08);
      await sym.setToolParam('pinNameSizeMm', 1.5);
      await sym.setToolParam('pinNumberSizeMm', 1.4);
      await sym.setToolParam('lineWidthMm', 0.25);
      await sym.setToolParam('defaultTextSizeMm', 1.8);

      const symParams = await sym.getToolParams();
      expect(Object.fromEntries(symParams.map((f) => [f.id, f.value]))).toMatchObject({
        pinLengthMm: 5.08,
        pinNameSizeMm: 1.5,
        pinNumberSizeMm: 1.4,
        lineWidthMm: 0.25,
        defaultTextSizeMm: 1.8,
      });
      sym.dispose();
    });
  });

  // ==========================================================================
  // 4. UI & i18n Integration (PropertiesPanel, ToolDock, BreadcrumbBar, ExplorerPanel, WorkbenchShell, en/ru)
  // ==========================================================================
  describe('4. UI & i18n Integration', () => {
    it('maintains 100% EN/RU parity for all Stage 2D toolParam, toolChoice, commands, tools & explorer.kinds keys', () => {
      const enLeaves = flattenLeaves(dictionaries.en as unknown as Record<string, unknown>);
      const ruLeaves = flattenLeaves(dictionaries.ru as unknown as Record<string, unknown>);

      expect(Object.keys(enLeaves).sort()).toEqual(Object.keys(ruLeaves).sort());

      const requiredStage2dKeys = [
        'properties.toolParameters',
        'properties.toolParam.activeLayerId',
        'properties.toolParam.trackWidthMm',
        'properties.toolParam.viaDiameterMm',
        'properties.toolParam.viaDrillMm',
        'properties.toolParam.routerMode',
        'properties.toolParam.lineWidthMm',
        'properties.toolParam.gridStepMm',
        'properties.toolParam.gridVisible',
        'properties.toolParam.padType',
        'properties.toolParam.padShape',
        'properties.toolParam.padSizeXMm',
        'properties.toolParam.padSizeYMm',
        'properties.toolParam.padDrillMm',
        'properties.toolParam.padRoundRectRatio',
        'properties.toolParam.wireAngleMode',
        'properties.toolParam.defaultTextSizeMm',
        'properties.toolParam.pinLengthMm',
        'properties.toolParam.pinNameSizeMm',
        'properties.toolParam.pinNumberSizeMm',
        'properties.toolChoice.highlight',
        'properties.toolChoice.shove',
        'properties.toolChoice.walkaround',
        'properties.toolChoice.smd',
        'properties.toolChoice.thru_hole',
        'properties.toolChoice.np_thru_hole',
        'properties.toolChoice.rect',
        'properties.toolChoice.roundrect',
        'properties.toolChoice.circle',
        'properties.toolChoice.oval',
        'properties.toolChoice.90',
        'properties.toolChoice.45',
        'properties.toolChoice.free',
        'commands.drawRectangle',
        'commands.drawCircle',
        'commands.placeText',
        'commands.placeLabel',
        'commands.drawZone',
        'tools.rect',
        'tools.circle',
        'tools.text',
        'tools.label',
        'tools.zone',
        'explorer.kinds.pin',
        'explorer.kinds.pad',
        'explorer.kinds.field',
        'explorer.kinds.text',
      ];

      for (const key of requiredStage2dKeys) {
        expect(enLeaves[key]).toBeTruthy();
        expect(ruLeaves[key]).toBeTruthy();
        const enPh = [...enLeaves[key]!.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        const ruPh = [...ruLeaves[key]!.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        expect(enPh).toEqual(ruPh);
      }
    });

    it('renders live ToolParams in PropertiesPanel, commits changes via setToolParam, localizes EN/RU labels & switches targets', async () => {
      const eng = new MockEngineAdapter({ kind: 'pcb' });
      cleanups.push(() => eng.dispose());
      await eng.boot(new Map([['board.kicad_pcb', enc.encode('(kicad_pcb)')]]), 'board.kicad_pcb', 'pcb');
      await eng.setTool('line');

      let currentPreferred: PropertyTargetKind | undefined = 'tool';
      let currentContext = await eng.getProperties('tool');
      const appearance = await eng.getAppearance();
      const setToolParamSpy = vi.spyOn(eng, 'setToolParam');
      const setPreferredSpy = vi.fn((t: PropertyTargetKind | undefined) => {
        currentPreferred = t;
      });
      const refreshSpy = vi.fn(async (target?: PropertyTargetKind) => {
        currentContext = await eng.getProperties(target ?? currentPreferred);
      });

      const makeCtx = () =>
        createMockWorkbenchContext({
          activeTab: {
            id: 'tab-pcb',
            projectId: 'proj-1',
            path: 'board.kicad_pcb',
            name: 'board.kicad_pcb',
            kind: 'pcb',
          },
          activeEngine: eng,
          preferredPropertyTarget: currentPreferred,
          setPreferredPropertyTarget: setPreferredSpy,
          refreshEngineSnapshot: refreshSpy,
          engineState: {
            ready: true,
            busy: false,
            status: eng.getStatus(),
            outline: eng.getOutline(),
            sheetTree: [],
            activeInstancePath: '/',
            activeFile: 'board.kicad_pcb',
            selectedIds: [],
            propertyContext: currentContext,
            appearance,
            markers: [],
            canUndo: false,
            canRedo: false,
            dirty: false,
          },
        });

      const ctx1 = makeCtx();
      const container = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: ctx1 }, React.createElement(PropertiesPanel)),
      );

      expect(container.textContent).toContain('Tool Parameters');
      expect(container.textContent).toContain('Track Width');
      expect(container.textContent).toContain('Router Mode');
      expect(container.textContent).toContain('Walk around');

      // Commit numeric trackWidthMm change via Enter -> blur
      const trackInput = container.querySelector('input[aria-label="Track Width"]') as HTMLInputElement | null;
      expect(trackInput).not.toBeNull();
      act(() => {
        trackInput!.focus();
        setNativeInputValue(trackInput!, '0.45');
      });
      await act(async () => {
        trackInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await flushPromises();
      });
      expect(setToolParamSpy).toHaveBeenCalledWith('trackWidthMm', 0.45);
      expect((await eng.getToolParams()).find((f) => f.id === 'trackWidthMm')?.value).toBe(0.45);

      // Commit enum routerMode change
      const routerSelect = Array.from(container.querySelectorAll('label.prop-label')).find((el) =>
        el.textContent?.includes('Router Mode'),
      )?.querySelector('select') as HTMLSelectElement | null;
      expect(routerSelect).not.toBeNull();
      act(() => {
        routerSelect!.value = 'shove';
        routerSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {
        await flushPromises();
      });
      expect(setToolParamSpy).toHaveBeenCalledWith('routerMode', 'shove');

      // Switch context target from 'tool' to 'document' via #property-scope
      const scopeSelect = container.querySelector('#property-scope') as HTMLSelectElement | null;
      expect(scopeSelect).not.toBeNull();
      act(() => {
        scopeSelect!.value = 'document';
        scopeSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {
        await flushPromises();
      });
      expect(setPreferredSpy).toHaveBeenCalledWith('document');
      expect(refreshSpy).toHaveBeenCalledWith('document');

      // Verify Russian localization of ToolParams labels (switch back to 'tool' target first)
      await refreshSpy('tool');
      const ruCtx = makeCtx();
      act(() => {
        useLocaleStore.getState().setLocale('ru');
      });
      const ruContainer = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: ruCtx }, React.createElement(PropertiesPanel)),
      );
      expect(ruContainer.textContent).toContain('Параметры инструмента');
      expect(ruContainer.textContent).toContain('Ширина дорожки');
      expect(ruContainer.textContent).toContain('Режим трассировщика');
    });

    it('renders per-editor tools & distinct SVG icons in ToolDock across sch, pcb, sym, fp', async () => {
      const expectations: Array<{
        kind: EditorKind;
        entry: string;
        expectedTools: Array<{ id: ToolId; icon: string }>;
      }> = [
        {
          kind: 'sch',
          entry: 'main.kicad_sch',
          expectedTools: [
            { id: 'select', icon: 'cursor' },
            { id: 'pan', icon: 'hand' },
            { id: 'line', icon: 'route' },
            { id: 'via', icon: 'via' },
            { id: 'label', icon: 'label' },
            { id: 'place', icon: 'sym' },
            { id: 'text', icon: 'text' },
            { id: 'measure', icon: 'ruler' },
          ],
        },
        {
          kind: 'pcb',
          entry: 'board.kicad_pcb',
          expectedTools: [
            { id: 'select', icon: 'cursor' },
            { id: 'pan', icon: 'hand' },
            { id: 'line', icon: 'route' },
            { id: 'via', icon: 'via' },
            { id: 'zone', icon: 'zone' },
            { id: 'place', icon: 'fp' },
            { id: 'text', icon: 'text' },
            { id: 'measure', icon: 'ruler' },
          ],
        },
        {
          kind: 'sym',
          entry: 'part.kicad_sym',
          expectedTools: [
            { id: 'select', icon: 'cursor' },
            { id: 'pan', icon: 'hand' },
            { id: 'place', icon: 'pin' },
            { id: 'line', icon: 'route' },
            { id: 'rect', icon: 'rect' },
            { id: 'circle', icon: 'circle' },
            { id: 'text', icon: 'text' },
            { id: 'measure', icon: 'ruler' },
          ],
        },
        {
          kind: 'fp',
          entry: 'part.kicad_mod',
          expectedTools: [
            { id: 'select', icon: 'cursor' },
            { id: 'pan', icon: 'hand' },
            { id: 'place', icon: 'pad' },
            { id: 'line', icon: 'route' },
            { id: 'rect', icon: 'rect' },
            { id: 'circle', icon: 'circle' },
            { id: 'text', icon: 'text' },
            { id: 'measure', icon: 'ruler' },
          ],
        },
      ];

      for (const { kind, entry, expectedTools } of expectations) {
        const eng = new MockEngineAdapter({ kind });
        await eng.boot(new Map([[entry, enc.encode('(kicad_doc)')]]), entry, kind);
        const setToolSpy = vi.spyOn(eng, 'setTool');

        const ctx = createMockWorkbenchContext({
          activeTab: { id: `tab-${kind}`, projectId: 'p1', path: entry, name: entry, kind },
          activeEngine: eng,
          engineState: {
            ready: true,
            busy: false,
            status: eng.getStatus(),
            outline: [],
            sheetTree: [],
            activeInstancePath: '/',
            activeFile: entry,
            selectedIds: [],
            propertyContext: null,
            appearance: await eng.getAppearance(),
            markers: [],
            canUndo: false,
            canRedo: false,
            dirty: false,
          },
        });

        const container = mountComponent(
          React.createElement(WorkbenchContext.Provider, { value: ctx }, React.createElement(ToolDock)),
        );

        const buttons = Array.from(container.querySelectorAll('#canvas-tools button[data-tool]'));
        expect(buttons.map((b) => b.getAttribute('data-tool'))).toEqual(
          expectedTools.map((t) => t.id),
        );
        for (const { id, icon } of expectedTools) {
          const btn = container.querySelector(`button[data-tool="${id}"]`);
          expect(btn?.querySelector(`[data-icon="${icon}"]`)).not.toBeNull();
        }

        // Clicking a tool triggers setTool
        const placeBtn = container.querySelector('button[data-tool="place"]') as HTMLButtonElement;
        act(() => {
          placeBtn.click();
        });
        expect(setToolSpy).toHaveBeenCalledWith('place');
        eng.dispose();
      }
    });

    it('renders SCH/PCB/SYM/FP editor badges and all 14 footprint layers in BreadcrumbBar dropdown', async () => {
      const badgeExpectations: Array<{ kind: EditorKind; badge: string; entry: string }> = [
        { kind: 'sch', badge: 'SCH', entry: 'main.kicad_sch' },
        { kind: 'pcb', badge: 'PCB', entry: 'board.kicad_pcb' },
        { kind: 'sym', badge: 'SYM', entry: 'part.kicad_sym' },
        { kind: 'fp', badge: 'FP', entry: 'part.kicad_mod' },
      ];

      for (const { kind, badge, entry } of badgeExpectations) {
        const eng = new MockEngineAdapter({ kind });
        await eng.boot(new Map([[entry, enc.encode('(kicad_doc)')]]), entry, kind);
        const appearance = await eng.getAppearance();
        const setActiveLayerSpy = vi.spyOn(eng, 'setActiveLayer');

        const ctx = createMockWorkbenchContext({
          activeTab: { id: `tab-${kind}`, projectId: 'p1', path: entry, name: entry, kind },
          activeEngine: eng,
          engineState: {
            ready: true,
            busy: false,
            status: eng.getStatus(),
            outline: [],
            sheetTree: [],
            activeInstancePath: '/',
            activeFile: entry,
            selectedIds: [],
            propertyContext: null,
            appearance,
            markers: [],
            canUndo: false,
            canRedo: false,
            dirty: false,
          },
        });

        const container = mountComponent(
          React.createElement(WorkbenchContext.Provider, { value: ctx }, React.createElement(BreadcrumbBar)),
        );

        const badgeEl = container.querySelector('.editor-kind-badge') as HTMLElement | null;
        expect(badgeEl).not.toBeNull();
        expect(badgeEl!.getAttribute('data-editor-kind')).toBe(kind);
        expect(badgeEl!.textContent).toBe(badge);

        if (kind === 'fp') {
          const layerPick = container.querySelector('#layer-pick') as HTMLButtonElement | null;
          expect(layerPick).not.toBeNull();
          act(() => {
            layerPick!.click();
          });
          const menuItems = Array.from(container.querySelectorAll('.popup[role="menu"] button[role="menuitem"]'));
          expect(menuItems).toHaveLength(14);
          const menuText = menuItems.map((m) => m.textContent ?? '').join('\n');
          for (const expectedLayer of ['F.Cu', 'B.Cu', 'F.Fab', 'B.Fab', 'F.Mask', 'B.Mask', 'F.Paste', 'Edge.Cuts', 'Dwgs.User']) {
            expect(menuText).toContain(expectedLayer);
          }

          const fFabBtn = menuItems.find((m) => m.textContent?.includes('F.Fab')) as HTMLButtonElement;
          act(() => {
            fFabBtn.click();
          });
          expect(setActiveLayerSpy).toHaveBeenCalledWith('F.Fab');
        }
        eng.dispose();
      }
    });

    it('renders pin/pad/field/text outline items in ExplorerPanel and preserves KeyR + editor-aware shortcuts in WorkbenchShell', async () => {
      // ExplorerPanel outline icons for sym/fp items
      const fpOutline: EngineOutlineItem[] = [
        { id: 'pad-1', ref: '1', value: 'SMD 1.5×0.8mm', kind: 'pad', selected: false },
        { id: 'pin-1', ref: '2', value: 'IN+', kind: 'pin', selected: false },
        { id: 'fld-1', ref: 'Reference', value: 'U1', kind: 'field', selected: false },
        { id: 'txt-1', ref: 'Text', value: 'PIN1', kind: 'text', selected: false },
      ];
      const fpEng = new MockEngineAdapter({ kind: 'fp' });
      await fpEng.boot(new Map([['part.kicad_mod', enc.encode('(footprint "Test")')]]), 'part.kicad_mod', 'fp');
      const explorerCtx = createMockWorkbenchContext({
        activeTab: { id: 'tab-fp', projectId: 'p1', path: 'part.kicad_mod', name: 'part.kicad_mod', kind: 'fp' },
        activeEngine: fpEng,
        engineState: {
          ready: true,
          busy: false,
          status: fpEng.getStatus(),
          outline: fpOutline,
          sheetTree: [],
          activeInstancePath: '/',
          activeFile: 'part.kicad_mod',
          selectedIds: [],
          propertyContext: null,
          appearance: await fpEng.getAppearance(),
          markers: [],
          canUndo: false,
          canRedo: false,
          dirty: false,
        },
      });
      const expContainer = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: explorerCtx }, React.createElement(ExplorerPanel)),
      );
      expect(expContainer.querySelector('[data-object="pad-1"] [data-icon="pad"]')).not.toBeNull();
      expect(expContainer.querySelector('[data-object="pin-1"] [data-icon="pin"]')).not.toBeNull();
      expect(expContainer.querySelector('[data-object="fld-1"] [data-icon="text"]')).not.toBeNull();
      expect(expContainer.querySelector('[data-object="txt-1"] [data-icon="text"]')).not.toBeNull();
      fpEng.dispose();

      // WorkbenchShell end-to-end: toolChanged syncs PropertiesPanel to ToolParams, KeyR rotates, editor-aware shortcuts work
      const createdEngines: MockEngineAdapter[] = [];
      cleanups.push(() => {
        for (const e of createdEngines) e.dispose();
      });
      const services: WorkspaceServices = {
        engineFactory: (kind) => {
          const adapter = createEngineAdapter('mock', { kind }) as MockEngineAdapter;
          createdEngines.push(adapter);
          return adapter;
        },
        workspaceProviders: [],
        libraryProviders: [],
      };
      useWorkspaceStore.getState().registerServices(services);
      const proj = await useWorkspaceStore.getState().openProject({
        ref: { providerId: 'memory', id: 'p-2d', name: 'Stage2DProj', manifestPath: 'board.kicad_pro' },
        files: new Map([
          ['board.kicad_pro', enc.encode('{}')],
          ['board.kicad_pcb', enc.encode('(kicad_pcb (version 20240108))')],
          ['main.kicad_sch', enc.encode('(kicad_sch (version 20231120))')],
          ['sym.kicad_sym', enc.encode('(kicad_symbol_lib (symbol "OpAmp"))')],
        ]),
      });

      const cmdReg = new CommandRegistry();
      const shellContainer = mountComponent(React.createElement(WorkbenchShell, { commandRegistry: cmdReg }));
      await act(async () => {
        await flushPromises(10);
      });

      const pcbDoc = proj.documents.find((d) => d.kind === 'pcb')!;
      await act(async () => {
        await useWorkspaceStore.getState().openDocument(pcbDoc);
        await flushPromises(10);
      });

      const pcbEngine = useWorkspaceStore.getState().engines.get(pcbDoc.id)!;
      const rotateSpy = vi.spyOn(cmdReg, 'execute');
      const pcbSetToolSpy = vi.spyOn(pcbEngine, 'setTool');

      // KeyR still triggers edit.rotate (NOT rect)
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyR', bubbles: true }));
      });
      expect(rotateSpy).toHaveBeenCalledWith('edit.rotate');

      // Ctrl+Shift+Z activates zone on PCB
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', ctrlKey: true, shiftKey: true, bubbles: true }));
      });
      expect(pcbSetToolSpy).toHaveBeenCalledWith('zone');

      // Ctrl+Shift+M activates measure
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyM', ctrlKey: true, shiftKey: true, bubbles: true }));
      });
      expect(pcbSetToolSpy).toHaveBeenCalledWith('measure');

      // Input focus suppresses tool shortcuts
      const inputEl = document.createElement('input');
      document.body.appendChild(inputEl);
      pcbSetToolSpy.mockClear();
      act(() => {
        inputEl.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyM', bubbles: true }));
      });
      expect(pcbSetToolSpy).not.toHaveBeenCalled();
      inputEl.remove();

      // Switch to sym document -> KeyP activates place (Add Pin) and syncs PropertiesPanel to ToolParams
      const symDoc = proj.documents.find((d) => d.kind === 'sym')!;
      await act(async () => {
        await useWorkspaceStore.getState().openDocument(symDoc);
        await flushPromises(10);
      });
      const symEngine = useWorkspaceStore.getState().engines.get(symDoc.id)!;
      const symSetToolSpy = vi.spyOn(symEngine, 'setTool');
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyP', bubbles: true }));
        await flushPromises(10);
      });
      expect(symSetToolSpy).toHaveBeenCalledWith('place');
      expect(shellContainer.textContent).toContain('Pin Length');
      expect(shellContainer.textContent).toContain('Pin Name Size');
    });
  });
});
