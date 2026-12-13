// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EditorKind,
  EngineStatus,
  ProfileProvider,
  UserProfileV1,
} from '@kicad-web-gui/protocol';
import {
  HostConfigError,
  USER_PROFILE_SCHEMA_VERSION,
  buildKiCadConfigFilesFromProfile,
  computeProjectLocalStateKey,
  createDefaultUserProfile,
  importKiCadDesktopProfile,
  mergeUserProfile,
  normalizeUserProfile,
  parseKiCadDimensionToMm,
  useLocaleStore,
  useProfileStore,
  useWorkspaceStore,
  validateHostConfig,
} from '@kicad-web-gui/core';
import {
  WasmEngineAdapter,
  createEngineAdapter,
  type WasmBridgeModule,
} from '@kicad-web-gui/engine-wasm';
import {
  HttpProfileProvider,
  IndexedDbProfileProvider,
  MemoryProfileProvider,
  ProfileAuthError,
  ProfileHttpError,
  type FetchLike,
} from '@kicad-web-gui/providers';

const ENGINE_HOST_HTML_PATH = path.resolve(__dirname, '../apps/web/public/engine-host.html');
const CONFIG_DIR = '/home/kicad/.config/kicad/kicad/10.0';
const WORK_ROOT = '/home/kicad/documents/kicad/10.0/projects/work/';
const enc = new TextEncoder();
const dec = new TextDecoder();

interface FakeEmbindModule {
  kicadOpenFile: ReturnType<typeof vi.fn>;
  kicadOpenFileBusy: ReturnType<typeof vi.fn>;
  kicadSetChrome: ReturnType<typeof vi.fn>;
  kicadSetDarkChrome: ReturnType<typeof vi.fn>;
  kicadCollabPresenceStart: ReturnType<typeof vi.fn>;
  kicadCollabGetSelection: ReturnType<typeof vi.fn>;
  kicadBoardStatus: ReturnType<typeof vi.fn>;
  kicadSheetSymbols: ReturnType<typeof vi.fn>;
  kicadSheetsGetTree: ReturnType<typeof vi.fn>;
  kicadLayersGetState: ReturnType<typeof vi.fn>;
  kicadWebGetGrid: ReturnType<typeof vi.fn>;
  kicadWebSetGrid: ReturnType<typeof vi.fn>;
  kicadTestRunAction: ReturnType<typeof vi.fn>;
  kicadWebGetAppearance?: ReturnType<typeof vi.fn>;
  kicadWebApplyProfile?: ReturnType<typeof vi.fn>;
  kicadWebFlushProjectLocalState?: ReturnType<typeof vi.fn>;
  kicadSaveBoard?: ReturnType<typeof vi.fn>;
  kicadSaveSchematic?: ReturnType<typeof vi.fn>;
}

interface HostWindow extends Window {
  KiCadWebHost?: {
    load(
      wasmScriptUrl: string,
      kind: EditorKind,
      profileInit?: { profileJson?: string; configFilesJson?: string },
    ): Promise<WasmBridgeModule>;
    dispose?(): void;
  };
  Module?: Record<string, unknown>;
  FS?: ReturnType<typeof createFakeDisk>;
  wxElementRegistry?: {
    findAll(opts: { visible?: boolean }): Array<{ typeName: string; name: string }>;
  };
  kicadCollab?: {
    onGridState(jsonStr: string): void;
    onAppearanceState(jsonStr: string): void;
  };
}

function createFakeDisk() {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/']);

  const normalizePath = (p: string): string => {
    const clean = p.replace(/\/+/g, '/');
    return clean.length > 1 && clean.endsWith('/') ? clean.slice(0, -1) : clean;
  };

  const ensureDir = (dir: string) => {
    const normalized = normalizePath(dir);
    const parts = normalized.split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur += '/' + p;
      dirs.add(cur);
    }
  };

  const MODE_DIR = 0o040755;
  const MODE_FILE = 0o100644;

  return {
    files,
    dirs,
    mkdirTree: vi.fn((dir: string) => ensureDir(dir)),
    writeFile: vi.fn((filePath: string, bytes: Uint8Array | string) => {
      const norm = normalizePath(filePath);
      const idx = norm.lastIndexOf('/');
      if (idx > 0) ensureDir(norm.slice(0, idx));
      const encoded = typeof bytes === 'string' ? enc.encode(bytes) : new Uint8Array(bytes);
      files.set(norm, encoded);
    }),
    readFile: vi.fn((filePath: string) => files.get(normalizePath(filePath)) ?? new Uint8Array()),
    unlink: vi.fn((filePath: string) => {
      files.delete(normalizePath(filePath));
    }),
    symlink: vi.fn((target: string, linkPath: string) => {
      const data = files.get(normalizePath(target)) ?? new Uint8Array();
      files.set(normalizePath(linkPath), new Uint8Array(data));
    }),
    analyzePath: vi.fn((filePath: string) => {
      const norm = normalizePath(filePath);
      return { exists: files.has(norm) || dirs.has(norm) };
    }),
    readdir: vi.fn((dirPath: string) => {
      const norm = normalizePath(dirPath);
      const prefix = norm === '/' ? '/' : norm + '/';
      const children = new Set<string>(['.', '..']);
      for (const d of dirs) {
        if (d.startsWith(prefix)) {
          const rest = d.slice(prefix.length);
          if (rest && !rest.includes('/')) {
            children.add(rest);
          }
        }
      }
      for (const f of files.keys()) {
        if (f.startsWith(prefix)) {
          const rest = f.slice(prefix.length);
          if (rest && !rest.includes('/')) {
            children.add(rest);
          }
        }
      }
      return [...children];
    }),
    lstat: vi.fn((targetPath: string) => {
      const norm = normalizePath(targetPath);
      if (dirs.has(norm)) return { mode: MODE_DIR };
      return { mode: MODE_FILE };
    }),
    isDir: vi.fn((mode: number) => (mode & 0o170000) === 0o040000),
    isFile: vi.fn((mode: number) => (mode & 0o170000) === 0o100000),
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

function makeJsonResponse(
  body: unknown,
  init: { status?: number; redirected?: boolean; rawText?: string } = {},
): Response {
  const status = init.status ?? 200;
  const textBody = init.rawText ?? (body === undefined ? '' : JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    type: 'basic',
    redirected: Boolean(init.redirected),
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: async () => body,
    text: async () => textBody,
    arrayBuffer: async () => enc.encode(textBody).buffer,
  } as unknown as Response;
}

interface HostHarness {
  adapter: WasmEngineAdapter;
  bridge: WasmBridgeModule;
  mod: FakeEmbindModule;
  disk: ReturnType<typeof createFakeDisk>;
  win: HostWindow;
  getLoadCount: () => number;
  getConfigSnapshotAtPreRun: () => Map<string, string>;
}

async function bootHostWithProfile(options: {
  kind: EditorKind;
  entryPath: string;
  files?: Map<string, Uint8Array>;
  manifestPath?: string;
  transientPaths?: string[];
  initialProfile?: UserProfileV1;
  getInitialProfile?: () => UserProfileV1 | null;
  buildProfileConfigFiles?: (profile: UserProfileV1) => ReadonlyMap<string, string> | Record<string, string>;
  onGridChanged?: (kind: EditorKind, visible: boolean, stepMm: number) => void;
  customizeModule?: (
    mod: FakeEmbindModule,
    ctx: { disk: ReturnType<typeof createFakeDisk>; win: HostWindow },
  ) => void;
}): Promise<HostHarness> {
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
    kicadBoardStatus: vi.fn(() => JSON.stringify({ footprints: [] })),
    kicadSheetSymbols: vi.fn(() => '[]'),
    kicadSheetsGetTree: vi.fn(() => JSON.stringify({ current: '/root/', sheets: [] })),
    kicadLayersGetState: vi.fn(() => JSON.stringify({ active: 0, layers: [] })),
    kicadWebGetGrid: vi.fn(() => JSON.stringify({ visible: true, stepMm: 0.5 })),
    kicadWebSetGrid: vi.fn(() => true),
    kicadTestRunAction: vi.fn(() => true),
    kicadWebGetAppearance: vi.fn(() =>
      JSON.stringify({
        editorKind: options.kind,
        supportsLayers: options.kind === 'pcb' || options.kind === 'fp',
        supportsOpacity: options.kind === 'pcb' || options.kind === 'fp',
        supportsNetsTab: options.kind === 'pcb' || options.kind === 'sch',
        layers: [],
        objects: [{ id: 'grid', label: 'Grid', visible: true }],
        nets: [],
      }),
    ),
    kicadWebApplyProfile: vi.fn(() => true),
    kicadWebFlushProjectLocalState: vi.fn(() => true),
    kicadSaveBoard: vi.fn(),
    kicadSaveSchematic: vi.fn(),
  };

  if (options.customizeModule) {
    options.customizeModule(mod, { disk, win });
  }

  const configSnapshotAtPreRun = new Map<string, string>();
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
          // Snapshot CONFIG_DIR immediately after preRun executes, before kicadOpenFile
          for (const [filePath, bytes] of disk.files.entries()) {
            if (filePath.startsWith(CONFIG_DIR + '/')) {
              configSnapshotAtPreRun.set(
                filePath.slice(CONFIG_DIR.length + 1),
                dec.decode(bytes),
              );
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
  let loadCount = 0;
  const adapter = createEngineAdapter('wasm', {
    kind: options.kind,
    wasmUrl: 'http://localhost/engine/kicad_engine.js',
    hostPageUrl: 'http://localhost/engine-host.html',
    initialProfile: options.initialProfile,
    getInitialProfile: options.getInitialProfile,
    buildProfileConfigFiles: options.buildProfileConfigFiles,
    onGridChanged: options.onGridChanged,
    bridgeLoader: async (req) => {
      loadCount += 1;
      const bridge = await win.KiCadWebHost!.load(req.wasmUrl, req.kind, req.profileInit);
      capturedBridge = bridge;
      return {
        bridge,
        canvasId: 'canvas',
        dispose: () => win.KiCadWebHost?.dispose?.(),
      };
    },
  }) as WasmEngineAdapter;

  if (options.transientPaths?.length) {
    adapter.setTransientProjectPaths(options.transientPaths);
  }

  const files =
    options.files ??
    new Map<string, Uint8Array>([[options.entryPath, enc.encode('(kicad_doc)')]]);
  await adapter.boot(files, options.entryPath, options.kind, options.manifestPath);

  return {
    adapter,
    bridge: capturedBridge!,
    mod: (win.Module as unknown as FakeEmbindModule) ?? mod,
    disk,
    win,
    getLoadCount: () => loadCount,
    getConfigSnapshotAtPreRun: () => configSnapshotAtPreRun,
  };
}

describe('Stage 2B UserProfile, ProfileProvider, KiCad Importer/Mapper & Bridge', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    useWorkspaceStore.getState().resetWorkspace();
    useLocaleStore.getState().setLocale('en');
    useProfileStore.setState({
      profile: createDefaultUserProfile('2026-01-01T00:00:00.000Z'),
      provider: null,
      loaded: false,
      saving: false,
      lastError: null,
    });
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useWorkspaceStore.getState().resetWorkspace();
    useLocaleStore.getState().setLocale('en');
    await useProfileStore.getState().flushProfileSave().catch(() => {});
    const win = window as unknown as HostWindow;
    win.KiCadWebHost?.dispose?.();
    delete win.KiCadWebHost;
    delete win.FS;
    delete win.wxElementRegistry;
  });

  describe('1. Profile Lifecycle (profile.ts & profile-store.ts)', () => {
    it('creates valid UserProfileV1 defaults across all 4 editors, input, routing, and appearance', () => {
      const profile = createDefaultUserProfile('2026-12-13T09:00:00.000Z');
      expect(profile.schemaVersion).toBe(USER_PROFILE_SCHEMA_VERSION);
      expect(profile.updatedAt).toBe('2026-12-13T09:00:00.000Z');

      for (const kind of ['sch', 'sym'] as const) {
        expect(profile.editors[kind].grid).toEqual({
          visible: true,
          stepMm: 1.27,
          presetsMm: [0.254, 0.508, 1.27, 2.54, 5.08],
          style: 'dots',
          minSpacingPx: 10,
          overridesEnabled: true,
        });
        expect(profile.editors[kind].units).toBe('mm');
        expect(profile.editors[kind].cursorStyle).toBe('small_cross');
        expect(profile.editors[kind].showHiddenPins).toBe(false);
        expect(profile.editors[kind].showHiddenFields).toBe(false);
        expect(profile.editors[kind].showDirectiveLabels).toBe(true);
        expect(profile.editors[kind].showErcErrors).toBe(true);
        expect(profile.editors[kind].showErcWarnings).toBe(true);
        expect(profile.editors[kind].showErcExclusions).toBe(false);
        expect(profile.editors[kind].showPinElectricalType).toBe(true);
      }

      for (const kind of ['pcb', 'fp'] as const) {
        expect(profile.editors[kind].grid).toEqual({
          visible: true,
          stepMm: 0.5,
          presetsMm: [0.05, 0.1, 0.25, 0.5, 1.0, 1.27, 2.54],
          style: 'dots',
          minSpacingPx: 10,
          overridesEnabled: true,
        });
        expect(profile.editors[kind].units).toBe('mm');
        expect(profile.editors[kind].cursorStyle).toBe('small_cross');
        expect(profile.editors[kind].trackFill).toBe(true);
        expect(profile.editors[kind].viaFill).toBe(true);
        expect(profile.editors[kind].padFill).toBe(true);
        expect(profile.editors[kind].padNumbers).toBe(true);
        expect(profile.editors[kind].padClearance).toBe(true);
        expect(profile.editors[kind].ratsnestGlobal).toBe(true);
        expect(profile.editors[kind].ratsnestFootprint).toBe(true);
        expect(profile.editors[kind].showPageBorders).toBe(true);
      }

      expect(profile.input).toEqual({
        centerOnZoom: true,
        zoomAcceleration: false,
        reverseScrollZoom: false,
        autoPan: false,
        horizontalPan: true,
        reverseScrollPanH: false,
      });
      expect(profile.routing).toEqual({
        mode: 'walkaround',
        magneticPads: 'routing',
        magneticTracks: 'routing',
        showClearance: 'routing',
      });
      expect(profile.appearance).toEqual({
        colorTheme: '_builtin_default',
        hicontrastDimmingFactor: 0.45,
      });
    });

    it('normalizes invalid schemaVersion, clamps numeric bounds, sorts presetsMm, and recovers corrupted enums', () => {
      expect(normalizeUserProfile(null).schemaVersion).toBe(1);
      expect(normalizeUserProfile('corrupted').editors.pcb.grid.stepMm).toBe(0.5);
      expect(normalizeUserProfile({ schemaVersion: 99, editors: { pcb: { units: 'mil' } } }).editors.pcb.units).toBe('mm');

      const normalized = normalizeUserProfile({
        schemaVersion: 1,
        updatedAt: 'not-a-date',
        editors: {
          pcb: {
            grid: {
              visible: false,
              stepMm: 999,
              minSpacingPx: 1,
              style: 'invalid_style',
              presetsMm: [2.54, 0.1, -5, Number.NaN, 0.1, 1.27],
              overridesEnabled: false,
            },
            units: 'km',
            cursorStyle: 'giant_cross',
          },
          sch: {
            grid: {
              stepMm: 0.00001,
              minSpacingPx: 999,
              style: 'lines',
            },
          },
          sym: {
            grid: {
              stepMm: -2,
              minSpacingPx: Number.POSITIVE_INFINITY,
            },
          },
        },
        routing: {
          mode: 'teleport',
          magneticPads: 'invalid',
          magneticTracks: 'always',
          showClearance: 'bogus',
        },
        appearance: {
          colorTheme: '   ',
          hicontrastDimmingFactor: 2.0,
        },
      });

      expect(normalized.editors.pcb.grid.visible).toBe(false);
      expect(normalized.editors.pcb.grid.stepMm).toBe(254);
      expect(normalized.editors.pcb.grid.minSpacingPx).toBe(2);
      expect(normalized.editors.pcb.grid.style).toBe('dots');
      expect(normalized.editors.pcb.grid.presetsMm).toEqual([0.1, 1.27, 2.54]);
      expect(normalized.editors.pcb.grid.overridesEnabled).toBe(false);
      expect(normalized.editors.pcb.units).toBe('mm');
      expect(normalized.editors.pcb.cursorStyle).toBe('small_cross');

      expect(normalized.editors.sch.grid.stepMm).toBe(0.001);
      expect(normalized.editors.sch.grid.minSpacingPx).toBe(200);
      expect(normalized.editors.sch.grid.style).toBe('lines');
      expect(normalized.editors.sym.grid.stepMm).toBe(1.27);
      expect(normalized.editors.sym.grid.minSpacingPx).toBe(10);

      expect(normalized.routing).toEqual({
        mode: 'walkaround',
        magneticPads: 'routing',
        magneticTracks: 'always',
        showClearance: 'routing',
      });
      expect(normalized.appearance.colorTheme).toBe('_builtin_default');
      expect(normalized.appearance.hicontrastDimmingFactor).toBe(0.95);

      const lowDim = normalizeUserProfile({
        schemaVersion: 1,
        appearance: { hicontrastDimmingFactor: 0.001 },
      });
      expect(lowDim.appearance.hicontrastDimmingFactor).toBe(0.05);
    });

    it('merges deep partial patches while preserving sibling editors and updating updatedAt', () => {
      const base = createDefaultUserProfile('2026-01-01T00:00:00.000Z');
      const merged = mergeUserProfile(
        base,
        {
          editors: {
            pcb: {
              units: 'mil',
              grid: { stepMm: 1.27, style: 'small_crosses' },
            },
          },
          input: { autoPan: true },
        },
        '2026-12-13T10:00:00.000Z',
      );

      expect(merged.updatedAt).toBe('2026-12-13T10:00:00.000Z');
      expect(merged.editors.pcb.units).toBe('mil');
      expect(merged.editors.pcb.grid.stepMm).toBe(1.27);
      expect(merged.editors.pcb.grid.style).toBe('small_crosses');
      expect(merged.editors.pcb.grid.presetsMm).toEqual(base.editors.pcb.grid.presetsMm);
      expect(merged.editors.sch).toEqual(base.editors.sch);
      expect(merged.editors.sym).toEqual(base.editors.sym);
      expect(merged.editors.fp).toEqual(base.editors.fp);
      expect(merged.input.autoPan).toBe(true);
      expect(merged.input.centerOnZoom).toBe(true);
    });

    it('computes deterministic, traversal-free project local state keys', () => {
      const k1 = computeProjectLocalStateKey('boards\\..\\rev2/Power Supply.kicad_pro', 'Power', 'id1');
      const k2 = computeProjectLocalStateKey('boards\\..\\rev2/Power Supply.kicad_pro', 'Power', 'id1');
      expect(k1).toBe(k2);
      expect(k1).toMatch(/^[A-Za-z0-9._-]+$/);
      expect(k1).not.toContain('..');
      expect(k1).not.toContain('/');
      expect(k1).not.toContain('\\');
      expect(k1.length).toBeLessThanOrEqual(120);

      expect(computeProjectLocalStateKey('../..', '  ', '')).toBe('default-project');
      expect(computeProjectLocalStateKey('a/'.repeat(100) + 'proj.kicad_pro').length).toBeLessThanOrEqual(120);
    });

    it('manages initProfile, debounced save + flushProfileSave, updateEditorGrid no-op guard, replaceProfile, and resetProfile', async () => {
      vi.useFakeTimers();
      const seeded = mergeUserProfile(createDefaultUserProfile(), {
        editors: { pcb: { grid: { stepMm: 2.54 } } },
        ui: { locale: 'ru' },
      });
      const provider = new MemoryProfileProvider(seeded);
      const saveSpy = vi.spyOn(provider, 'saveProfile');
      const resetSpy = vi.spyOn(provider, 'resetProfile');

      const store = useProfileStore.getState();
      const loaded = await store.initProfile(provider);
      expect(loaded.editors.pcb.grid.stepMm).toBe(2.54);
      expect(useProfileStore.getState().loaded).toBe(true);
      expect(useLocaleStore.getState().locale).toBe('ru');

      // updateEditorGrid ignores no-op updates (matching visible & stepMm)
      const beforeNoOp = useProfileStore.getState().profile;
      const afterNoOp = useProfileStore.getState().updateEditorGrid('pcb', {
        visible: true,
        stepMm: 2.54,
      });
      expect(afterNoOp).toBe(beforeNoOp);
      await vi.advanceTimersByTimeAsync(300);
      expect(saveSpy).not.toHaveBeenCalled();

      // Real grid update debounces, then flushes on flushProfileSave
      useProfileStore.getState().updateEditorGrid('pcb', { visible: false, stepMm: 1.0 });
      expect(useProfileStore.getState().profile.editors.pcb.grid.visible).toBe(false);
      expect(saveSpy).not.toHaveBeenCalled();
      await useProfileStore.getState().flushProfileSave();
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect((await provider.loadProfile())?.editors.pcb.grid.stepMm).toBe(1.0);

      // Debounced save fires automatically after 250ms
      useProfileStore.getState().updateProfile({ input: { reverseScrollZoom: true } });
      expect(saveSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(260);
      expect(saveSpy).toHaveBeenCalledTimes(2);
      expect((await provider.loadProfile())?.input.reverseScrollZoom).toBe(true);

      // replaceProfile cancels pending debounce and writes immediately
      useProfileStore.getState().updateProfile({ input: { autoPan: true } });
      const replacement = mergeUserProfile(createDefaultUserProfile(), {
        routing: { mode: 'shove' },
      });
      await useProfileStore.getState().replaceProfile(replacement);
      expect(saveSpy).toHaveBeenCalledTimes(3);
      expect(useProfileStore.getState().profile.routing.mode).toBe('shove');
      expect(useProfileStore.getState().profile.input.autoPan).toBe(false);

      // resetProfile clears pending debounce and calls provider.resetProfile
      useProfileStore.getState().updateProfile({ routing: { mode: 'highlight' } });
      const reset = await useProfileStore.getState().resetProfile();
      await vi.advanceTimersByTimeAsync(300);
      expect(resetSpy).toHaveBeenCalledTimes(1);
      expect(saveSpy).toHaveBeenCalledTimes(3);
      expect(reset.routing.mode).toBe('walkaround');
      expect(useProfileStore.getState().loaded).toBe(true);
      expect(await provider.loadProfile()).toBeNull();
    });
  });

  describe('2. KiCad Desktop Importer (kicad-profile-importer.ts)', () => {
    it('parses KiCad dimension strings to mm (including locale commas and Cyrillic units)', () => {
      expect(parseKiCadDimensionToMm('50 mil')).toBe(1.27);
      expect(parseKiCadDimensionToMm('50mils')).toBe(1.27);
      expect(parseKiCadDimensionToMm('50 мил')).toBe(1.27);
      expect(parseKiCadDimensionToMm('0.5 mm')).toBe(0.5);
      expect(parseKiCadDimensionToMm('2,5')).toBe(2.5);
      expect(parseKiCadDimensionToMm('2,50 мм')).toBe(2.5);
      expect(parseKiCadDimensionToMm('0,625')).toBe(0.625);
      expect(parseKiCadDimensionToMm('0.1 in')).toBe(2.54);
      expect(parseKiCadDimensionToMm('0.1 inch')).toBe(2.54);
      expect(parseKiCadDimensionToMm(1.25)).toBe(1.25);
      expect(parseKiCadDimensionToMm('-5 mm')).toBeNull();
      expect(parseKiCadDimensionToMm('invalid')).toBeNull();
    });

    it('imports Russian-locale eeschema.json with comma decimals and unitless grid sizes (e.g. 2,5 mm)', () => {
      const files = new Map<string, Uint8Array | string>([
        [
          'eeschema.json',
          JSON.stringify({
            meta: { version: 3 },
            system: { units: 1 },
            window: {
              grid: {
                show: true,
                style: 1,
                last_size: 1,
                sizes: [
                  { name: '', x: '5', y: '5' },
                  { name: '', x: '2,5', y: '2,5' },
                  { name: '', x: '1,25', y: '1,25' },
                  { name: '', x: '0,625', y: '0,625' },
                ],
              },
            },
          }),
        ],
      ]);

      const { merged } = importKiCadDesktopProfile(files);
      expect(merged.editors.sch.units).toBe('mm');
      expect(merged.editors.sch.grid.style).toBe('lines');
      expect(merged.editors.sch.grid.stepMm).toBe(2.5);
      expect(merged.editors.sch.grid.presetsMm).toEqual([0.625, 1.25, 2.5, 5]);
    });

    it('imports KiCad 10 config fragments, strips wx geometry & OS paths, and warns on unknown meta.version', () => {
      const files = new Map<string, Uint8Array | string>([
        [
          '/home/user/.config/kicad/10.0/kicad_common.json',
          JSON.stringify({
            meta: { version: 6 },
            aui_panels: [{ name: 'main', dock: 'left' }],
            do_not_show_again: { update_check_prompt: true },
            window: { pos_x: 120, pos_y: 80, size_x: 1440, size_y: 900 },
            system: {
              working_dir: '/home/user/secret-projects',
              last_footprint_lib_dir: '/home/user/libs',
            },
            input: {
              center_on_zoom: false,
              zoom_acceleration: true,
              reverse_scroll_zoom: true,
              auto_pan: true,
              horizontal_pan: false,
              reverse_scroll_pan_h: true,
            },
            appearance: {
              hicontrast_dimming_factor: 0.35,
            },
          }),
        ],
        [
          '10.0/eeschema.json',
          JSON.stringify({
            meta: { version: 3 },
            system: { units: 5, last_schematic_dir: '/tmp/sch' },
            window: {
              pos_x: 10,
              cursor: { cross_hair_mode: 1 },
              grid: {
                show: true,
                style: 1,
                min_spacing: 14,
                overrides_enabled: false,
                sizes: [
                  { name: '25 mil', x: '25 mil', y: '25 mil' },
                  { name: '50 mil', x: '50 mil', y: '50 mil' },
                  { name: '0.1 in', x: '0.1 in', y: '0.1 in' },
                ],
                last_size: 1,
              },
            },
            appearance: {
              color_theme: 'nord_dark',
              show_hidden_pins: true,
              show_hidden_fields: true,
              show_directive_labels: false,
              show_erc_errors: true,
              show_erc_warnings: false,
              show_erc_exclusions: true,
            },
          }),
        ],
        [
          'pcbnew.json',
          JSON.stringify({
            meta: { version: 99 }, // Unknown future version -> warning + non-fatal import
            aui_panels: ['layers', 'properties'],
            system: {
              units: 1,
              last_footprint_lib_dir: '/Users/alice/kicad/footprints',
              working_dir: '/Users/alice/boards',
            },
            window: {
              pos_x: 42,
              cursor: { cross_hair_mode: 2 },
              grid: {
                show: false,
                style: 2,
                min_spacing: 18,
                overrides_enabled: false,
                sizes: [
                  { name: '0.5 mm', x: '0.5 mm', y: '0.5 mm' },
                  { name: '0.1 in', x: '0.1 in', y: '0.1 in' },
                ],
                last_size: 0,
              },
            },
            pcb_display: {
              track_fill: false,
              via_fill: true,
              pad_fill: false,
              pad_numbers: false,
              pad_clearance: false,
              ratsnest_global: false,
              ratsnest_footprint: false,
              show_page_borders: false,
              track_clearance_mode: 4,
            },
            editing: {
              magnetic_pads: 2,
              magnetic_tracks: 0,
            },
            tools: {
              pns: { mode: 1 },
            },
          }),
        ],
        [
          'symbol_editor.json',
          JSON.stringify({
            meta: { version: 1 },
            window: {
              grid: {
                show: true,
                style: 0,
                sizes: [{ x: '0.1 in', y: '0.1 in' }],
                last_size: 0,
              },
            },
            show_pin_electrical_type: false,
            show_hidden_lib_pins: true,
            show_hidden_lib_fields: true,
          }),
        ],
        [
          'fpedit.json',
          JSON.stringify({
            meta: { version: 5 },
            system: { units: 0 },
            window: {
              grid: {
                style: 1,
                sizes: [{ x: '0.5 mm', y: '0.5 mm' }, { x: '0.1 in', y: '0.1 in' }],
                last_size: 1,
              },
            },
          }),
        ],
        [
          'colors/nord_dark.json',
          enc.encode(
            JSON.stringify({
              name: 'nord_dark',
              board: { f_cu: '#bf616a', background: '#2e3440' },
              invalid_entry: 'not-a-color',
            }),
          ),
        ],
      ]);

      const { merged, report } = importKiCadDesktopProfile(files);

      expect(report.importedFiles).toEqual([
        'kicad_common.json',
        'eeschema.json',
        'pcbnew.json',
        'symbol_editor.json',
        'fpedit.json',
        'colors/nord_dark.json',
      ]);
      expect(report.warnings.some((w) => w.includes('pcbnew.json') && w.includes('99'))).toBe(true);

      // Skipped items logged cleanly
      expect(report.skippedItems).toEqual(
        expect.arrayContaining([
          'kicad_common.json:aui_panels',
          'kicad_common.json:window.pos_x',
          'kicad_common.json:system.working_dir',
          'pcbnew.json:aui_panels',
          'pcbnew.json:window.pos_x',
          'pcbnew.json:system.last_footprint_lib_dir',
          'pcbnew.json:system.working_dir',
          'colors/nord_dark.json:invalid_entry',
        ]),
      );

      // No OS paths or window geometry leaked into serialized profile
      const serialized = JSON.stringify(merged);
      expect(serialized).not.toContain('secret-projects');
      expect(serialized).not.toContain('/Users/alice');
      expect(serialized).not.toContain('aui_panels');

      // Schematic (eeschema.json)
      expect(merged.editors.sch.units).toBe('mil');
      expect(merged.editors.sch.cursorStyle).toBe('full_cross');
      expect(merged.editors.sch.grid.stepMm).toBe(1.27);
      expect(merged.editors.sch.grid.presetsMm).toEqual([0.635, 1.27, 2.54]);
      expect(merged.editors.sch.grid.style).toBe('lines');
      expect(merged.editors.sch.grid.minSpacingPx).toBe(14);
      expect(merged.editors.sch.grid.overridesEnabled).toBe(false);
      expect(merged.editors.sch.showHiddenPins).toBe(true);
      expect(merged.editors.sch.showHiddenFields).toBe(true);
      expect(merged.editors.sch.showDirectiveLabels).toBe(false);
      expect(merged.editors.sch.showErcWarnings).toBe(false);
      expect(merged.editors.sch.showErcExclusions).toBe(true);

      // PCB (pcbnew.json)
      expect(merged.editors.pcb.units).toBe('mm');
      expect(merged.editors.pcb.cursorStyle).toBe('full_cross');
      expect(merged.editors.pcb.grid.visible).toBe(false);
      expect(merged.editors.pcb.grid.stepMm).toBe(0.5);
      expect(merged.editors.pcb.grid.presetsMm).toEqual([0.5, 2.54]);
      expect(merged.editors.pcb.grid.style).toBe('small_crosses');
      expect(merged.editors.pcb.grid.minSpacingPx).toBe(18);
      expect(merged.editors.pcb.grid.overridesEnabled).toBe(false);
      expect(merged.editors.pcb.trackFill).toBe(false);
      expect(merged.editors.pcb.padFill).toBe(false);
      expect(merged.editors.pcb.padNumbers).toBe(false);
      expect(merged.editors.pcb.ratsnestGlobal).toBe(false);
      expect(merged.editors.pcb.showPageBorders).toBe(false);
      expect(merged.routing).toEqual({
        mode: 'shove',
        magneticPads: 'always',
        magneticTracks: 'off',
        showClearance: 'always',
      });

      // Symbol editor & Footprint editor
      expect(merged.editors.sym.grid.stepMm).toBe(2.54);
      expect(merged.editors.sym.grid.style).toBe('dots');
      expect(merged.editors.sym.showPinElectricalType).toBe(false);
      expect(merged.editors.sym.showHiddenPins).toBe(true);
      expect(merged.editors.sym.showHiddenFields).toBe(true);
      expect(merged.editors.fp.units).toBe('in');
      expect(merged.editors.fp.grid.stepMm).toBe(2.54);
      expect(merged.editors.fp.grid.style).toBe('lines');

      // Common input & appearance + colors/*.json
      expect(merged.input).toEqual({
        centerOnZoom: false,
        zoomAcceleration: true,
        reverseScrollZoom: true,
        autoPan: true,
        horizontalPan: false,
        reverseScrollPanH: true,
      });
      expect(merged.appearance).toEqual({
        colorTheme: 'nord_dark',
        hicontrastDimmingFactor: 0.35,
        customColors: {
          'board.f_cu': '#bf616a',
          'board.background': '#2e3440',
        },
      });
    });
  });

  describe('3. KiCad Config Mapper (kicad-config-mapper.ts)', () => {
    it('builds valid KiCad 10 JSON config files for all 5 config targets', () => {
      const profile = mergeUserProfile(createDefaultUserProfile(), {
        editors: {
          sch: {
            units: 'mil',
            cursorStyle: 'full_cross',
            grid: { visible: true, stepMm: 1.27, style: 'lines', minSpacingPx: 12, overridesEnabled: false },
            showHiddenPins: true,
          },
          pcb: {
            units: 'mm',
            grid: { visible: false, stepMm: 0.25, style: 'small_crosses', minSpacingPx: 15 },
            trackFill: false,
          },
          sym: {
            showPinElectricalType: false,
            showHiddenPins: true,
            showHiddenFields: true,
          },
          fp: {
            units: 'in',
            grid: { stepMm: 2.54 },
          },
        },
        input: { autoPan: true, reverseScrollZoom: true },
        routing: { mode: 'shove', magneticPads: 'always', magneticTracks: 'off', showClearance: 'always' },
        appearance: { colorTheme: 'custom_theme', hicontrastDimmingFactor: 0.3 },
      });

      const files = buildKiCadConfigFilesFromProfile(profile);
      expect([...files.keys()].sort()).toEqual([
        'eeschema.json',
        'fpedit.json',
        'kicad_common.json',
        'pcbnew.json',
        'symbol_editor.json',
      ]);

      const common = JSON.parse(files.get('kicad_common.json')!);
      expect(common.meta.version).toBe(6);
      expect(common.do_not_show_again).toEqual({
        update_check_prompt: true,
        data_collection_prompt: true,
      });
      expect(common.input.auto_pan).toBe(true);
      expect(common.input.reverse_scroll_zoom).toBe(true);
      expect(common.appearance.hicontrast_dimming_factor).toBe(0.3);

      const eeschema = JSON.parse(files.get('eeschema.json')!);
      expect(eeschema.meta.version).toBe(3);
      expect(eeschema.system.units).toBe(5);
      expect(eeschema.window.cursor.cross_hair_mode).toBe(1);
      expect(eeschema.window.grid.style).toBe(1);
      expect(eeschema.window.grid.overrides_enabled).toBe(false);
      expect(eeschema.window.grid.sizes[eeschema.window.grid.last_size].x).toBe('1.27 mm');
      expect(eeschema.appearance.color_theme).toBe('custom_theme');
      expect(eeschema.appearance.show_hidden_pins).toBe(true);

      const pcbnew = JSON.parse(files.get('pcbnew.json')!);
      expect(pcbnew.meta.version).toBe(5);
      expect(pcbnew.system.units).toBe(1);
      expect(pcbnew.window.grid.show).toBe(false);
      expect(pcbnew.window.grid.style).toBe(2);
      expect(pcbnew.window.grid.sizes[pcbnew.window.grid.last_size].x).toBe('0.25 mm');
      expect(pcbnew.pcb_display.track_fill).toBe(false);
      expect(pcbnew.pcb_display.track_clearance_mode).toBe(4);
      expect(pcbnew.editing.magnetic_pads).toBe(2);
      expect(pcbnew.editing.magnetic_tracks).toBe(0);
      expect(pcbnew.tools.pns.mode).toBe(1);

      const sym = JSON.parse(files.get('symbol_editor.json')!);
      expect(sym.meta.version).toBe(1);
      expect(sym.show_pin_electrical_type).toBe(false);
      expect(sym.show_hidden_lib_pins).toBe(true);
      expect(sym.show_hidden_lib_fields).toBe(true);

      const fp = JSON.parse(files.get('fpedit.json')!);
      expect(fp.meta.version).toBe(5);
      expect(fp.system.units).toBe(0);
      expect(fp.window.grid.sizes[fp.window.grid.last_size].x).toBe('2.54 mm');
      expect(fp.editing.magnetic_pads).toBe(2);
    });
  });

  describe('4. Providers & HostConfig (providers/src/profile.ts & host-config.ts)', () => {
    it('falls back cleanly to in-memory storage in IndexedDbProfileProvider when indexedDB is absent', async () => {
      vi.stubGlobal('indexedDB', undefined);
      const provider = new IndexedDbProfileProvider();
      expect(await provider.loadProfile()).toBeNull();

      const custom = mergeUserProfile(createDefaultUserProfile(), {
        editors: { sch: { grid: { stepMm: 2.54 } } },
      });
      await provider.saveProfile(custom);
      const loaded = await provider.loadProfile();
      expect(loaded?.editors.sch.grid.stepMm).toBe(2.54);

      const prl = '{"board":{"visible_layers":"7fffffff"}}';
      await provider.saveProjectLocalState('proj/board.kicad_pro', prl);
      expect(await provider.loadProjectLocalState('proj/board.kicad_pro')).toBe(prl);

      await provider.resetProfile();
      expect(await provider.loadProfile()).toBeNull();
    });

    it('supports HttpProfileProvider GET/PUT/DELETE /profile and /projects/{projectKey}/local-state with 200, 404, and 401', async () => {
      const requests: Array<{ url: string; method: string; body?: string; headers?: HeadersInit }> = [];
      let remoteProfile: UserProfileV1 | null = mergeUserProfile(createDefaultUserProfile(), {
        routing: { mode: 'highlight' },
      });
      const remotePrl = new Map<string, string>();
      let forceStatus: number | null = null;

      const fetchImpl: FetchLike = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        requests.push({
          url,
          method,
          body: typeof init?.body === 'string' ? init.body : undefined,
          headers: init?.headers,
        });
        if (forceStatus !== null) {
          return makeJsonResponse({ error: 'forced' }, { status: forceStatus });
        }
        if (url === 'https://host.example/api/profile') {
          if (method === 'GET') {
            return remoteProfile ? makeJsonResponse(remoteProfile, { status: 200 }) : makeJsonResponse(undefined, { status: 404 });
          }
          if (method === 'PUT') {
            remoteProfile = JSON.parse(String(init?.body)) as UserProfileV1;
            return makeJsonResponse(undefined, { status: 204 });
          }
          if (method === 'DELETE') {
            remoteProfile = null;
            return makeJsonResponse(undefined, { status: 204 });
          }
        }
        if (url === 'https://host.example/api/projects/demo_proj/local-state') {
          if (method === 'GET') {
            const val = remotePrl.get('demo_proj');
            return val ? makeJsonResponse({ prlJson: val }, { status: 200 }) : makeJsonResponse(undefined, { status: 404 });
          }
          if (method === 'PUT') {
            const parsed = JSON.parse(String(init?.body)) as { prlJson: string };
            remotePrl.set('demo_proj', parsed.prlJson);
            return makeJsonResponse(undefined, { status: 200 });
          }
        }
        return makeJsonResponse({}, { status: 500 });
      };

      const provider = new HttpProfileProvider({
        endpoint: 'https://host.example/api/',
        headers: { Authorization: 'Bearer tok' },
        withCredentials: true,
        fetchImpl,
      });

      const loaded = await provider.loadProfile();
      expect(loaded?.routing.mode).toBe('highlight');
      expect(requests[0]!.url).toBe('https://host.example/api/profile');

      const updated = mergeUserProfile(loaded!, { routing: { mode: 'shove' } });
      await provider.saveProfile(updated);
      expect((await provider.loadProfile())?.routing.mode).toBe('shove');

      await provider.resetProfile();
      expect(await provider.loadProfile()).toBeNull();

      // Project local state round-trip + 404
      expect(await provider.loadProjectLocalState('demo/proj')).toBeNull();
      await provider.saveProjectLocalState('demo/proj', '{"meta":{"version":1}}');
      expect(await provider.loadProjectLocalState('demo/proj')).toBe('{"meta":{"version":1}}');

      // 401 -> ProfileAuthError
      forceStatus = 401;
      await expect(provider.loadProfile()).rejects.toBeInstanceOf(ProfileAuthError);
      await expect(provider.saveProfile(updated)).rejects.toBeInstanceOf(ProfileAuthError);

      // 500 -> ProfileHttpError
      forceStatus = 500;
      await expect(provider.loadProfile()).rejects.toBeInstanceOf(ProfileHttpError);
    });

    it('validates HostConfig.profile endpoints and headers, rejecting //evil, javascript:..., and CRLF headers', () => {
      const validRel = validateHostConfig(
        {
          profile: {
            endpoint: '/api/profile-service/',
            headers: { 'X-Client': 'kicad-web' },
            withCredentials: true,
          },
        },
        'http://localhost',
      );
      expect(validRel.profile).toEqual({
        endpoint: '/api/profile-service',
        headers: { 'X-Client': 'kicad-web' },
        withCredentials: true,
      });

      const validHttps = validateHostConfig({
        profile: { endpoint: 'https://settings.example.com/v1/' },
      });
      expect(validHttps.profile?.endpoint).toBe('https://settings.example.com/v1');

      for (const bad of [
        { profile: { endpoint: '//evil.example/profile' } },
        { profile: { endpoint: 'javascript:alert(1)' } },
        { profile: { endpoint: 'data:text/plain,bad' } },
        { profile: { endpoint: '' } },
        { profile: { endpoint: '/api', headers: { 'X-Test\r\nInject': '1' } } },
        { profile: { endpoint: '/api', headers: { 'X-Test': 'ok\nInject: 1' } } },
        { profile: { endpoint: '/api', withCredentials: 'yes' } },
      ]) {
        expect(() => validateHostConfig(bad, 'http://localhost')).toThrow(HostConfigError);
      }
    });
  });

  describe('5. engine-host.html + WasmEngineAdapter & MockEngineAdapter Integration', () => {
    it('injects CONFIG_DIR JSON files inside preRun before kicad_editor.js and applies profile after kicadOpenFile', async () => {
      const customProfile = mergeUserProfile(createDefaultUserProfile(), {
        editors: {
          pcb: {
            units: 'mil',
            cursorStyle: 'full_cross',
            grid: { visible: false, stepMm: 1.27, style: 'lines', minSpacingPx: 14 },
          },
        },
      });

      const harness = await bootHostWithProfile({
        kind: 'pcb',
        entryPath: 'board.kicad_pcb',
        getInitialProfile: () => customProfile,
        buildProfileConfigFiles: (profile) => buildKiCadConfigFilesFromProfile(profile),
      });
      cleanups.push(() => harness.adapter.dispose());

      const preRunConfigs = harness.getConfigSnapshotAtPreRun();
      expect(preRunConfigs.has('kicad_common.json')).toBe(true);
      expect(preRunConfigs.has('eeschema.json')).toBe(true);
      expect(preRunConfigs.has('pcbnew.json')).toBe(true);
      expect(preRunConfigs.has('symbol_editor.json')).toBe(true);
      expect(preRunConfigs.has('fpedit.json')).toBe(true);

      const pcbnewCfg = JSON.parse(preRunConfigs.get('pcbnew.json')!);
      expect(pcbnewCfg.system.units).toBe(5);
      expect(pcbnewCfg.window.grid.show).toBe(false);
      expect(pcbnewCfg.window.grid.sizes[pcbnewCfg.window.grid.last_size].x).toBe('1.27 mm');

      // Post-open kicadWebApplyProfile ran and updated statusChanged/pendingGrid
      expect(harness.mod.kicadWebApplyProfile).toHaveBeenCalledTimes(1);
      expect(harness.mod.kicadWebApplyProfile).toHaveBeenCalledWith(JSON.stringify(customProfile));
      expect(harness.adapter.getStatus().gridVisible).toBe(false);
      expect(harness.adapter.getStatus().gridStepMm).toBe(1.27);
    });

    it('applies live profile updates without rebooting WASM, updates statusChanged/pendingGrid, and no-ops when not ready', async () => {
      // Unbooted adapter safely no-ops
      const unbooted = new WasmEngineAdapter({ kind: 'pcb' });
      await expect(unbooted.applyUserProfile(createDefaultUserProfile())).resolves.toBeUndefined();

      const harness = await bootHostWithProfile({
        kind: 'pcb',
        entryPath: 'board.kicad_pcb',
        initialProfile: createDefaultUserProfile(),
        buildProfileConfigFiles: (p) => buildKiCadConfigFilesFromProfile(p),
      });
      cleanups.push(() => harness.adapter.dispose());

      const statusEvents: EngineStatus[] = [];
      harness.adapter.on('statusChanged', (st) => statusEvents.push(st));

      const nextProfile = mergeUserProfile(createDefaultUserProfile(), {
        editors: {
          pcb: {
            grid: { visible: false, stepMm: 2.54, style: 'small_crosses' },
          },
        },
      });

      await harness.adapter.applyUserProfile(nextProfile);

      expect(harness.getLoadCount()).toBe(1);
      expect(harness.mod.kicadOpenFile).toHaveBeenCalledTimes(1);
      expect(harness.mod.kicadWebApplyProfile).toHaveBeenLastCalledWith(JSON.stringify(nextProfile));
      // pendingGrid preserves new values even while kicadWebGetGrid returns stale { visible: true, stepMm: 0.5 }
      expect(harness.adapter.getStatus().gridVisible).toBe(false);
      expect(harness.adapter.getStatus().gridStepMm).toBe(2.54);
      expect(statusEvents.some((s) => s.gridVisible === false && s.gridStepMm === 2.54)).toBe(true);

      // Disposed adapter safely no-ops without calling kicadWebApplyProfile again
      const callsBeforeDispose = harness.mod.kicadWebApplyProfile!.mock.calls.length;
      harness.adapter.dispose();
      await expect(harness.adapter.applyUserProfile(nextProfile)).resolves.toBeUndefined();
      expect(harness.mod.kicadWebApplyProfile).toHaveBeenCalledTimes(callsBeforeDispose);
    });

    it('forwards getInitialProfile, buildProfileConfigFiles, and onGridChanged in createEngineAdapter(wasm | mock)', async () => {
      const profile = mergeUserProfile(createDefaultUserProfile(), {
        editors: {
          pcb: { grid: { visible: true, stepMm: 1.0 } },
          sch: { grid: { visible: false, stepMm: 2.54 } },
        },
      });

      const wasmGridChanges: Array<[EditorKind, boolean, number]> = [];
      const wasmHarness = await bootHostWithProfile({
        kind: 'pcb',
        entryPath: 'board.kicad_pcb',
        getInitialProfile: () => profile,
        buildProfileConfigFiles: (p) => buildKiCadConfigFilesFromProfile(p),
        onGridChanged: (k, v, s) => wasmGridChanges.push([k, v, s]),
      });
      cleanups.push(() => wasmHarness.adapter.dispose());

      expect(wasmHarness.getConfigSnapshotAtPreRun().has('pcbnew.json')).toBe(true);
      wasmHarness.adapter.setGrid(false, 0.25);
      expect(wasmGridChanges).toEqual([['pcb', false, 0.25]]);

      const mockGridChanges: Array<[EditorKind, boolean, number]> = [];
      const mockBuildSpy = vi.fn((p: UserProfileV1) => buildKiCadConfigFilesFromProfile(p));
      const mockAdapter = createEngineAdapter('mock', {
        kind: 'sch',
        getInitialProfile: () => profile,
        buildProfileConfigFiles: mockBuildSpy,
        onGridChanged: (k, v, s) => mockGridChanges.push([k, v, s]),
      });
      cleanups.push(() => mockAdapter.dispose());

      await mockAdapter.boot(
        new Map([['main.kicad_sch', enc.encode('(kicad_sch (version 20260306) (uuid "1"))')]]),
        'main.kicad_sch',
        'sch',
      );
      expect(mockBuildSpy).toHaveBeenCalledTimes(1);
      expect(mockAdapter.getStatus().gridVisible).toBe(false);
      expect(mockAdapter.getStatus().gridStepMm).toBe(2.54);

      mockAdapter.setGrid(true, 1.27);
      expect(mockGridChanges).toEqual([['sch', true, 1.27]]);
    });

    it('reads nested .kicad_prl recursively, omits transient cache-restored .kicad_prl from save(), and preserves original .kicad_prl', async () => {
      // 1) Nested .kicad_prl in WORK_ROOT read recursively via getProjectLocalStateSync / getProjectLocalState
      const nestedPrlJson = '{"board":{"visible_layers":"0000ffff"}}';
      const nestedHarness = await bootHostWithProfile({
        kind: 'pcb',
        entryPath: 'rev2/board.kicad_pcb',
        manifestPath: 'rev2/board.kicad_pro',
        files: new Map([
          ['rev2/board.kicad_pro', enc.encode('{}')],
          ['rev2/board.kicad_pcb', enc.encode('(kicad_pcb)')],
          ['rev2/sub/board.kicad_prl', enc.encode(nestedPrlJson)],
        ]),
      });
      cleanups.push(() => nestedHarness.adapter.dispose());

      const syncLocal = nestedHarness.adapter.getProjectLocalStateSync();
      expect(syncLocal).toEqual({ path: 'rev2/sub/board.kicad_prl', json: nestedPrlJson });
      expect(nestedHarness.mod.kicadWebFlushProjectLocalState).toHaveBeenCalled();
      const asyncLocal = await nestedHarness.adapter.getProjectLocalState();
      expect(asyncLocal).toEqual(syncLocal);

      // 2) Cache-restored .kicad_prl written via writeTransientFile is omitted from save() deltas
      const cachedPrl = '{"board":{"cached":true}}';
      const updatedCachedPrl = '{"board":{"cached":true,"zoom":2}}';
      const transientHarness = await bootHostWithProfile({
        kind: 'pcb',
        entryPath: 'board.kicad_pcb',
        manifestPath: 'board.kicad_pro',
        transientPaths: ['board.kicad_prl'],
        files: new Map([
          ['board.kicad_pro', enc.encode('{}')],
          ['board.kicad_pcb', enc.encode('(kicad_pcb)')],
          ['board.kicad_prl', enc.encode(cachedPrl)],
        ]),
        customizeModule: (mod, ctx) => {
          mod.kicadSaveBoard = vi.fn(() => {
            ctx.disk.writeFile(WORK_ROOT + 'board.kicad_pcb', '(kicad_pcb saved)');
            ctx.disk.writeFile(WORK_ROOT + 'board.kicad_prl', updatedCachedPrl);
          });
        },
      });
      cleanups.push(() => transientHarness.adapter.dispose());

      const transientDeltas = await transientHarness.adapter.save();
      expect(transientDeltas.map((d) => d.path)).toEqual(['board.kicad_pcb']);
      expect(transientHarness.adapter.getProjectLocalStateSync()).toEqual({
        path: 'board.kicad_prl',
        json: updatedCachedPrl,
      });

      // 3) Originally-present .kicad_prl (not transient) remains preserved in save() deltas
      const origPrl = '{"board":{"orig":true}}';
      const updatedOrigPrl = '{"board":{"orig":true,"zoom":3}}';
      const preservedHarness = await bootHostWithProfile({
        kind: 'pcb',
        entryPath: 'board.kicad_pcb',
        manifestPath: 'board.kicad_pro',
        files: new Map([
          ['board.kicad_pro', enc.encode('{}')],
          ['board.kicad_pcb', enc.encode('(kicad_pcb)')],
          ['board.kicad_prl', enc.encode(origPrl)],
        ]),
        customizeModule: (mod, ctx) => {
          mod.kicadSaveBoard = vi.fn(() => {
            ctx.disk.writeFile(WORK_ROOT + 'board.kicad_prl', updatedOrigPrl);
          });
        },
      });
      cleanups.push(() => preservedHarness.adapter.dispose());

      const preservedDeltas = await preservedHarness.adapter.save();
      expect(preservedDeltas.map((d) => d.path)).toEqual(['board.kicad_prl']);
      expect(dec.decode(preservedDeltas[0]!.bytes!)).toBe(updatedOrigPrl);
    });

    it('restores cached .kicad_prl as transient in useWorkspaceStore without dirtying ProjectVFS and caches it on closeProject', async () => {
      const profileProvider: ProfileProvider = new MemoryProfileProvider();
      const projectKey = computeProjectLocalStateKey('demo.kicad_pro', 'Demo', 'proj-1');
      const cachedPrl = '{"meta":{"version":1},"board":{"layer":"F.Cu"}}';
      await profileProvider.saveProjectLocalState(projectKey, cachedPrl);

      useWorkspaceStore.getState().registerServices({
        engineFactory: (kind) => createEngineAdapter('mock', { kind }),
        workspaceProviders: [],
        libraryProviders: [],
        profileProvider,
      });

      const entry = await useWorkspaceStore.getState().openProject({
        ref: { providerId: 'test', id: 'proj-1', name: 'Demo', manifestPath: 'demo.kicad_pro' },
        files: new Map([
          ['demo.kicad_pro', enc.encode('{"meta":{"version":3}}')],
          ['demo.kicad_pcb', enc.encode('(kicad_pcb (version 20260206))')],
        ]),
      });

      // VFS does not absorb transient restored .kicad_prl or mark dirty
      expect(entry.vfs.getFile('demo.kicad_prl')).toBeUndefined();
      expect(entry.vfs.isDirty()).toBe(false);

      const pcbTab = useWorkspaceStore.getState().tabs.find((t) => t.kind === 'pcb');
      expect(pcbTab).toBeDefined();
      const engine = useWorkspaceStore.getState().engines.get(pcbTab!.id)!;
      const localState = engine.getProjectLocalStateSync?.();
      expect(localState).toEqual({ path: 'demo.kicad_prl', json: cachedPrl });

      // Save does not write transient .kicad_prl into VFS
      await engine.save();
      expect(entry.vfs.getFile('demo.kicad_prl')).toBeUndefined();

      // closeProject persists .kicad_prl synchronously before disposing engine
      const saveLocalSpy = vi.spyOn(profileProvider, 'saveProjectLocalState');
      useWorkspaceStore.getState().closeProject('proj-1');
      expect(saveLocalSpy).toHaveBeenCalledWith(projectKey, cachedPrl);
    });
  });
});
