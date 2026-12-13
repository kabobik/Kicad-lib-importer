// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  LibrarySourceConfig,
  WorkspaceServices,
} from '@kicad-web-gui/protocol';
import {
  CommandRegistry,
  createDefaultUserProfile,
  mergeUserProfile,
  normalizeUserProfile,
  parseKiCadLibTable,
  parseKiCadMod,
  parseKiCadSymLibrary,
  renderFootprintSvgPreview,
  renderSymbolSvgPreview,
  useLayoutStore,
  useLocaleStore,
  useProfileStore,
  useWorkspaceStore,
} from '@kicad-web-gui/core';
import { createEngineAdapter } from '@kicad-web-gui/engine-wasm';
import {
  BaseLibraryProvider,
  BaseLibraryRegistry,
  IndexedDbLibraryCache,
  MemoryProfileProvider,
  StandardLibraryProvider,
  type FsLibDirectoryHandleLike,
  type FsLibFileHandleLike,
  type FsLibFileLike,
} from '@kicad-web-gui/providers';
import {
  ActivityRail,
  LibraryManagerDialog,
  LibraryPanel,
  MenuBar,
  PreferencesDialog,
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

const enc = new TextEncoder();

const SAMPLE_MULTI_SYM_KICAD10 = `(kicad_symbol_lib
  (version 20241209)
  (generator "kicad_symbol_editor")
  (symbol "BaseOpAmp"
    (pin_numbers hide)
    (pin_names (offset 0.508))
    (property "Reference" "U" (at 0 5.08 0))
    (property "Value" "BaseOpAmp" (at 0 -5.08 0))
    (property "Footprint" "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" (at 0 0 0))
    (property "Datasheet" "https://example.com/opamp.pdf" (at 0 0 0))
    (property "ki_description" "Generic operational amplifier" (at 0 0 0))
    (property "Manufacturer" "GenericSemi" (at 0 0 0))
    (symbol "BaseOpAmp_0_1"
      (polyline
        (pts (xy -2.54 2.54) (xy 2.54 0) (xy -2.54 -2.54) (xy -2.54 2.54))
        (stroke (width 0.254) (type default))
        (fill (type background))
      )
      (rectangle (start -3.81 3.81) (end 3.81 -3.81)
        (stroke (width 0.2) (type default))
        (fill (type none))
      )
      (circle (center 0 0) (radius 1.27)
        (stroke (width 0.15) (type default))
        (fill (type none))
      )
      (arc (start 0 2.54) (mid 1.27 1.27) (end 0 0)
        (stroke (width 0.2) (type default))
        (fill (type none))
      )
    )
    (symbol "BaseOpAmp_1_1"
      (pin input line (at -5.08 1.27 0) (length 2.54)
        (name "IN+" (effects (font (size 1.27 1.27))))
        (number "3" (effects (font (size 1.27 1.27))))
      )
      (pin output line (at 5.08 0 180) (length 2.54)
        (name "OUT" (effects (font (size 1.27 1.27))))
        (number "1" (effects (font (size 1.27 1.27))))
      )
      (pin passive line (at 0 -5.08 90) (length 2.54) hide
        (name "NC" (effects (font (size 1.27 1.27))))
        (number "5" (effects (font (size 1.27 1.27))))
      )
    )
    (symbol "BaseOpAmp_1_2"
      (rectangle (start -99 99) (end 99 -99))
    )
  )
  (symbol "PrecisionOpAmp"
    (extends "BaseOpAmp")
    (property "Value" "PrecisionOpAmp" (at 0 -5.08 0))
    (property "Manufacturer" "AnalogCorp" (at 0 0 0))
    (property "MPN" "OPA2277" (at 0 0 0))
    (property "Tolerance" "0.05%" (at 0 0 0))
  )
)`;

const SAMPLE_KICAD6_SYM = `(kicad_symbol_lib
  (version 20211014)
  (generator kicad_symbol_editor)
  (symbol "R_Small"
    (pin_numbers hide)
    (pin_names (offset 0) hide)
    (property "Reference" "R" (id 0) (at 0 0 0))
    (property "Value" "R_Small" (id 1) (at 0 0 0))
    (symbol "R_Small_0_1"
      (rectangle (start -0.762 1.778) (end 0.762 -1.778)
        (stroke (width 0.254) (type default))
        (fill (type none))
      )
    )
    (symbol "R_Small_1_1"
      (pin passive line (at 0 2.54 270) (length 0.762)
        (name "~" (effects (font (size 1.27 1.27))))
        (number "1" (effects (font (size 1.27 1.27))))
      )
      (pin passive line (at 0 -2.54 90) (length 0.762)
        (name "~" (effects (font (size 1.27 1.27))))
        (number "2" (effects (font (size 1.27 1.27))))
      )
    )
  )
)`;

const SAMPLE_KICAD_MOD_SMD = `(footprint "R_0603_1608Metric"
  (version 20240108)
  (generator "pcbnew")
  (layer "F.Cu")
  (descr "Resistor SMD 0603 (1608 Metric), square (rectangular) end terminal")
  (tags "resistor 0603 smd")
  (property "Reference" "REF**" (at 0 -1.43 0) (layer "F.SilkS"))
  (property "Value" "R_0603_1608Metric" (at 0 1.43 0) (layer "F.Fab"))
  (property "Supplier" "DigiKey" (at 0 0 0) (layer "F.Fab"))
  (attr smd)
  (fp_line (start -0.9 -0.5) (end 0.9 -0.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
  (fp_rect (start -1.48 -0.73) (end 1.48 0.73) (stroke (width 0.05) (type solid)) (layer "F.CrtYd"))
  (fp_circle (center 0 0) (end 0.3 0) (stroke (width 0.1) (type solid)) (layer "F.Fab"))
  (fp_arc (start -0.4 0.3) (mid 0 0.5) (end 0.4 0.3) (stroke (width 0.1) (type solid)) (layer "F.SilkS"))
  (fp_poly (pts (xy -0.5 -0.2) (xy 0.5 -0.2) (xy 0 0.2)) (stroke (width 0.1) (type solid)) (layer "F.Fab"))
  (pad "1" smd roundrect (at -0.825 0 45) (size 0.8 0.95) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  (pad "2" smd rect (at 0.825 0) (size 0.8 0.95) (layers "B.Cu" "B.Mask"))
)`;

const SAMPLE_KICAD_MOD_THT = `(module "PinHeader_1x02_P2.54mm_Vertical" (layer F.Cu)
  (descr "Through hole straight pin header, 1x02")
  (tags "Through hole pin header THT 1x02")
  (fp_text reference "J**" (at 0 -2.33) (layer F.SilkS))
  (fp_text value "PinHeader_1x02" (at 0 3.8) (layer F.Fab))
  (attr through_hole)
  (pad 1 thru_hole rect (at 0 0) (size 1.7 1.7) (drill 1.0) (layers *.Cu *.Mask))
  (pad 2 thru_hole oval (at 0 2.54 90) (size 1.7 2.2) (drill oval 0.9 1.3) (layers *.Cu *.Mask))
  (pad "" np_thru_hole circle (at 2.54 0) (size 1.2 1.2) (drill 1.0) (layers *.Cu *.Mask))
)`;

async function flushPromises(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function makeFakeFile(
  name: string,
  content: string,
  webkitRelativePath?: string,
): FsLibFileLike {
  const bytes = enc.encode(content);
  return {
    name,
    size: bytes.byteLength,
    ...(webkitRelativePath ? { webkitRelativePath } : {}),
    text: async () => content,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function makeFileHandle(
  name: string,
  getContent: () => string,
  permState: () => 'granted' | 'denied' | 'prompt' = () => 'granted',
): FsLibFileHandleLike {
  return {
    kind: 'file',
    name,
    getFile: async () => makeFakeFile(name, getContent()),
    queryPermission: async () => permState(),
    requestPermission: async () => permState(),
  };
}

interface MockDirSpec {
  [entryName: string]: string | (() => string) | MockDirSpec;
}

function makeDirectoryHandle(
  name: string,
  spec: MockDirSpec,
  permState: () => 'granted' | 'denied' | 'prompt' = () => 'granted',
): FsLibDirectoryHandleLike {
  return {
    kind: 'directory',
    name,
    queryPermission: async () => permState(),
    requestPermission: async () => permState(),
    entries: async function* () {
      for (const [key, val] of Object.entries(spec)) {
        if (typeof val === 'string' || typeof val === 'function') {
          const getter = typeof val === 'function' ? val : () => val;
          yield [key, makeFileHandle(key, getter, permState)];
        } else {
          yield [key, makeDirectoryHandle(key, val, permState)];
        }
      }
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

describe('Stage 2C: Compact UX, S-expr Preview, Base Libraries & Strict UI Separation', () => {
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

  afterEach(async () => {
    while (roots.length > 0) {
      const r = roots.pop()!;
      act(() => {
        r.unmount();
      });
    }
    while (containers.length > 0) {
      containers.pop()!.remove();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    const win = window as unknown as {
      showDirectoryPicker?: unknown;
      showOpenFilePicker?: unknown;
    };
    delete win.showDirectoryPicker;
    delete win.showOpenFilePicker;
    localStorage.clear();
    useWorkspaceStore.getState().resetWorkspace();
    useLayoutStore.getState().resetLayout();
    useLocaleStore.getState().setLocale('en');
    await useProfileStore.getState().flushProfileSave().catch(() => {});
  });

  // ==========================================================================
  // 1. UserProfileV1 defaults, normalization, merging & persistence
  // ==========================================================================
  describe('1. UserProfileV1 defaults, normalization, and persistence', () => {
    it('defaults ui.menuBarMode to "compact" and libraries to []', () => {
      const def = createDefaultUserProfile('2026-12-13T12:00:00.000Z');
      expect(def.ui.menuBarMode).toBe('compact');
      expect(def.ui.library).toBeUndefined();
      expect(def.libraries).toEqual([]);
    });

    it('normalizes ui.menuBarMode, ui.library (preserving explicit []), and libraries with deduplication', () => {
      const normalized = normalizeUserProfile({
        schemaVersion: 1,
        ui: {
          menuBarMode: 'classic',
          library: {
            visibleFields: ['Description', 'Value', 'Description', '', '__proto__'],
            columnOrder: ['Value', 'Description', 'MPN'],
            groupBy: [], // Explicit empty array MUST be preserved
            scopeFilter: 'project',
          },
        },
        libraries: [
          {
            id: 'src-1',
            name: 'CompanyParts',
            kind: 'kicad_sym',
            scope: 'global',
            enabled: true,
            itemCount: 12.9,
            status: 'ready',
            location: 'CompanyParts.kicad_sym',
          },
          {
            id: 'src-1', // duplicate id -> ignored
            name: 'Duplicate',
            kind: 'kicad_sym',
          },
          {
            id: 'src-2',
            // missing name -> falls back to id; missing scope -> 'global'; missing enabled -> true
            kind: 'folder',
          },
          {
            id: 'bad-kind',
            kind: 'unknown_kind',
          },
          {
            id: '__proto__',
            kind: 'kicad_sym',
          },
        ],
      });

      expect(normalized.ui.menuBarMode).toBe('classic');
      expect(normalized.ui.library).toEqual({
        visibleFields: ['Description', 'Value'],
        columnOrder: ['Value', 'Description', 'MPN'],
        groupBy: [],
        scopeFilter: 'project',
      });
      expect(normalized.libraries).toEqual([
        {
          id: 'src-1',
          name: 'CompanyParts',
          kind: 'kicad_sym',
          scope: 'global',
          enabled: true,
          itemCount: 12,
          status: 'ready',
          location: 'CompanyParts.kicad_sym',
        },
        {
          id: 'src-2',
          name: 'src-2',
          kind: 'folder',
          scope: 'global',
          enabled: true,
        },
      ]);

      // Invalid menuBarMode / scopeFilter fall back cleanly; explicit empty visibleFields [] is kept
      const fallbackNorm = normalizeUserProfile({
        schemaVersion: 1,
        ui: {
          menuBarMode: 'ribbon',
          library: {
            visibleFields: [],
            scopeFilter: 'invalid_scope',
          },
        },
      });
      expect(fallbackNorm.ui.menuBarMode).toBe('compact');
      expect(fallbackNorm.ui.library).toEqual({ visibleFields: [] });
    });

    it('deep-merges ui.library sibling keys and handles libraries replacement in mergeUserProfile()', () => {
      const base = mergeUserProfile(createDefaultUserProfile('2026-12-13T12:00:00.000Z'), {
        ui: {
          menuBarMode: 'compact',
          library: {
            visibleFields: ['Description', 'Value'],
            columnOrder: ['Description', 'Value', 'MPN'],
            groupBy: ['Library'],
            scopeFilter: 'all',
          },
        },
        libraries: [
          {
            id: 'lib-a',
            name: 'LibA',
            kind: 'kicad_sym',
            scope: 'global',
            enabled: true,
          },
        ],
      });

      const patchedLibraryUi = mergeUserProfile(base, {
        ui: {
          menuBarMode: 'classic',
          library: {
            visibleFields: ['Description', 'MPN'],
          },
        },
      });

      expect(patchedLibraryUi.ui.menuBarMode).toBe('classic');
      expect(patchedLibraryUi.ui.library).toEqual({
        visibleFields: ['Description', 'MPN'],
        columnOrder: ['Description', 'Value', 'MPN'],
        groupBy: ['Library'],
        scopeFilter: 'all',
      });
      // Omitted libraries preserves base.libraries
      expect(patchedLibraryUi.libraries).toHaveLength(1);
      expect(patchedLibraryUi.libraries[0]!.id).toBe('lib-a');

      const replacedLibraries = mergeUserProfile(patchedLibraryUi, {
        libraries: [
          {
            id: 'lib-b',
            name: 'LibB',
            kind: 'kicad_pretty',
            scope: 'global',
            enabled: false,
            status: 'disabled',
          },
        ],
      });
      expect(replacedLibraries.libraries).toHaveLength(1);
      expect(replacedLibraries.libraries[0]!.id).toBe('lib-b');
      expect(replacedLibraries.libraries[0]!.enabled).toBe(false);
    });

    it('persists ui.menuBarMode, ui.library, and libraries roundtrip through useProfileStore', async () => {
      const provider = new MemoryProfileProvider();
      await useProfileStore.getState().initProfile(provider);

      const sources: LibrarySourceConfig[] = [
        {
          id: 'global:kicad_sym:MyLib:1',
          name: 'MyLib.kicad_sym',
          kind: 'kicad_sym',
          scope: 'global',
          enabled: true,
          itemCount: 4,
          status: 'ready',
        },
      ];

      useProfileStore.getState().updateProfile({
        ui: {
          menuBarMode: 'classic',
          library: {
            visibleFields: ['Value', 'Manufacturer'],
            columnOrder: ['Value', 'Manufacturer', 'Library'],
            groupBy: ['Scope'],
            scopeFilter: 'global',
          },
        },
        libraries: sources,
      });

      await useProfileStore.getState().flushProfileSave();

      // Re-initialize store from the same persisted provider
      useProfileStore.setState({
        profile: createDefaultUserProfile(),
        provider: null,
        loaded: false,
      });
      const reloaded = await useProfileStore.getState().initProfile(provider);

      expect(reloaded.ui.menuBarMode).toBe('classic');
      expect(reloaded.ui.library).toEqual({
        visibleFields: ['Value', 'Manufacturer'],
        columnOrder: ['Value', 'Manufacturer', 'Library'],
        groupBy: ['Scope'],
        scopeFilter: 'global',
      });
      expect(reloaded.libraries).toEqual(sources);
    });
  });

  // ==========================================================================
  // 2. MenuBar compact vs classic rendering & switching
  // ==========================================================================
  describe('2. MenuBar compact (☰ dropdown + Ctrl+K) vs classic rendering & switching', () => {
    it('renders compact top bar by default, opens grouped dropdown with submenu Back & manageLibraries, and switches to classic', async () => {
      const container = mountComponent(
        React.createElement(WorkbenchShell, {
          commandRegistry: new CommandRegistry(),
        }),
      );
      await act(async () => {
        await flushPromises();
      });

      const header = container.querySelector('header.menu-bar') as HTMLElement | null;
      expect(header).not.toBeNull();
      expect(header!.getAttribute('data-menu-bar-mode')).toBe('compact');
      expect(container.querySelector('#menu-compact-trigger')).not.toBeNull();
      expect(container.querySelector('.brand-mark')).not.toBeNull();
      expect(container.querySelector('.command-button')?.textContent).toContain('Ctrl K');
      expect(container.querySelector('#main-menu')).toBeNull();

      // Open compact dropdown
      act(() => {
        (container.querySelector('#menu-compact-trigger') as HTMLButtonElement).click();
      });

      const popup = container.querySelector('#popup') as HTMLElement | null;
      expect(popup).not.toBeNull();
      const groupIds = Array.from(popup!.querySelectorAll('[data-compact-group]')).map((el) =>
        el.getAttribute('data-compact-group'),
      );
      expect(groupIds).toEqual(
        expect.arrayContaining(['file', 'edit', 'view', 'place', 'inspect', 'tools', 'settings', 'help']),
      );

      // Drill into Settings submenu -> shows Back button + Manage Libraries…
      act(() => {
        (popup!.querySelector('[data-compact-group="settings"]') as HTMLButtonElement).click();
      });
      const backBtn = container.querySelector('#popup [data-action="menu-back"]') as HTMLButtonElement | null;
      expect(backBtn).not.toBeNull();

      const settingsLabels = Array.from(container.querySelectorAll('#popup .pop-entry')).map((el) =>
        el.textContent?.trim(),
      );
      expect(settingsLabels.some((lbl) => lbl?.includes('Manage Libraries'))).toBe(true);

      // Click Back -> returns to top-level grouped menu
      act(() => {
        backBtn!.click();
      });
      expect(container.querySelector('#popup [data-compact-group="file"]')).not.toBeNull();
      expect(container.querySelector('#popup [data-action="menu-back"]')).toBeNull();

      // Drill back into Settings and invoke Manage Libraries… -> opens standalone LibraryManagerDialog
      act(() => {
        (container.querySelector('#popup [data-compact-group="settings"]') as HTMLButtonElement).click();
      });
      const manageLibsBtn = Array.from(container.querySelectorAll('#popup .pop-entry')).find((el) =>
        el.textContent?.includes('Manage Libraries'),
      ) as HTMLButtonElement | undefined;
      expect(manageLibsBtn).toBeDefined();
      expect(manageLibsBtn!.disabled).toBe(false);

      act(() => {
        manageLibsBtn!.click();
      });

      const libMgrDialog = container.querySelector('[data-dialog="library-manager"]') as HTMLElement | null;
      expect(libMgrDialog).not.toBeNull();
      expect(container.querySelector('[data-pref-tab="libraries"]')).toBeNull();

      // Close Library Manager and open Preferences via ActivityRail gear -> switch Menu Bar Mode to 'classic'
      act(() => {
        const closeBtn = libMgrDialog!.querySelector('.dialog-head button.icon-button') as HTMLButtonElement;
        closeBtn.click();
      });
      expect(container.querySelector('[data-dialog="library-manager"]')).toBeNull();

      act(() => {
        (container.querySelector('nav.rail button[data-action="preferences"]') as HTMLButtonElement).click();
      });

      const prefTabs = Array.from(container.querySelectorAll('[data-pref-tab]')).map((el) =>
        el.getAttribute('data-pref-tab'),
      );
      expect(prefTabs).toEqual(['grid', 'editor', 'routing', 'profile']);

      // Switch to Editor & Input tab and switch Menu Bar Mode to 'classic'
      act(() => {
        (container.querySelector('[data-pref-tab="editor"]') as HTMLButtonElement).click();
      });
      const modeSelect = container.querySelector(
        'select[data-pref-control="menu-bar-mode"]',
      ) as HTMLSelectElement | null;
      expect(modeSelect).not.toBeNull();
      expect(modeSelect!.value).toBe('compact');

      act(() => {
        modeSelect!.value = 'classic';
        modeSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      });

      expect(useProfileStore.getState().profile.ui.menuBarMode).toBe('classic');
      expect(container.querySelector('header.menu-bar')!.getAttribute('data-menu-bar-mode')).toBe('classic');
      expect(container.querySelector('#main-menu')).not.toBeNull();
      expect(container.querySelector('#menu-compact-trigger')).toBeNull();

      // Switch back via store directly
      act(() => {
        useProfileStore.getState().updateProfile({ ui: { menuBarMode: 'compact' } });
      });
      expect(container.querySelector('#menu-compact-trigger')).not.toBeNull();
      expect(container.querySelector('#main-menu')).toBeNull();
    });

    it('renders standalone MenuBar cleanly in classic mode when store sets classic', () => {
      useProfileStore.getState().updateProfile({ ui: { menuBarMode: 'classic' } });
      const ctx = createMockWorkbenchContext();
      const container = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: ctx }, React.createElement(MenuBar)),
      );

      expect(container.querySelector('#main-menu')).not.toBeNull();
      expect(container.querySelector('#main-menu [data-menu="settings"]')).not.toBeNull();
      expect(container.querySelector('#menu-compact-trigger')).toBeNull();
    });
  });

  // ==========================================================================
  // 3. ActivityRail persistent bottom ⚙ Preferences trigger
  // ==========================================================================
  describe('3. ActivityRail persistent bottom ⚙ Preferences trigger', () => {
    it('renders button[data-action="preferences"] after .rail-spacer and opens Preferences on click', () => {
      const setDialog = vi.fn();
      const ctx = createMockWorkbenchContext({
        setDialog: setDialog as unknown as React.Dispatch<React.SetStateAction<DialogState>>,
      });

      const container = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: ctx }, React.createElement(ActivityRail)),
      );

      const rail = container.querySelector('nav.rail') as HTMLElement | null;
      expect(rail).not.toBeNull();
      const children = Array.from(rail!.children);
      const spacerIdx = children.findIndex((el) => el.classList.contains('rail-spacer'));
      expect(spacerIdx).toBeGreaterThan(0);

      const bottomBtns = children.slice(spacerIdx + 1);
      expect(bottomBtns.length).toBeGreaterThanOrEqual(3);
      const prefBtn = rail!.querySelector('button[data-action="preferences"]') as HTMLButtonElement | null;
      expect(prefBtn).not.toBeNull();
      expect(bottomBtns).toContain(prefBtn);
      expect(prefBtn!.querySelector('svg')).not.toBeNull();

      act(() => {
        prefBtn!.click();
      });

      expect(setDialog).toHaveBeenCalledWith({ kind: 'preferences' });
    });
  });

  // ==========================================================================
  // 4. kicad-sexpr-preview.ts
  // ==========================================================================
  describe('4. kicad-sexpr-preview.ts parsing & SVG rendering', () => {
    it('parses multi-symbol .kicad_sym with (extends ...) inheritance, dynamic properties & wrappedLibSexpr', () => {
      const symbols = parseKiCadSymLibrary(SAMPLE_MULTI_SYM_KICAD10);
      expect(symbols).toHaveLength(2);

      const base = symbols[0]!;
      expect(base.name).toBe('BaseOpAmp');
      expect(base.extendsName).toBeUndefined();
      expect(base.refPrefix).toBe('U');
      expect(base.properties.Manufacturer).toBe('GenericSemi');
      expect(base.properties.ki_description).toBe('Generic operational amplifier');

      const child = symbols[1]!;
      expect(child.name).toBe('PrecisionOpAmp');
      expect(child.extendsName).toBe('BaseOpAmp');
      expect(child.refPrefix).toBe('U');
      // Child overrides Value & Manufacturer, inherits Footprint/Datasheet/ki_description, adds MPN & Tolerance
      expect(child.properties).toMatchObject({
        Reference: 'U',
        Value: 'PrecisionOpAmp',
        Footprint: 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm',
        Datasheet: 'https://example.com/opamp.pdf',
        ki_description: 'Generic operational amplifier',
        Manufacturer: 'AnalogCorp',
        MPN: 'OPA2277',
        Tolerance: '0.05%',
      });
      // wrappedLibSexpr includes ancestor block before child block
      expect(child.wrappedLibSexpr).toContain('(kicad_symbol_lib');
      expect(child.wrappedLibSexpr.indexOf('(symbol "BaseOpAmp"')).toBeLessThan(
        child.wrappedLibSexpr.indexOf('(symbol "PrecisionOpAmp"'),
      );
    });

    it('renders symbol SVG with Y-up to Y-down flip, primitives, pins, extends inheritance, KiCad 6-7 hide flags, and null on empty', () => {
      const parsed = parseKiCadSymLibrary(SAMPLE_MULTI_SYM_KICAD10);
      const childSvg = renderSymbolSvgPreview(parsed[1]!.wrappedLibSexpr);
      expect(childSvg).not.toBeNull();
      expect(childSvg!).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
      expect(childSvg!).toContain('fill="#0d1318"');
      // Primitives from BaseOpAmp inherited via wrappedLibSexpr (excluding convert===2 _1_2)
      expect(childSvg!).toContain('<polygon');
      expect(childSvg!).toContain('<rect');
      expect(childSvg!).toContain('<circle');
      expect(childSvg!).toContain('<path');
      expect(childSvg!).not.toContain('-99');
      // Y-flip check: BaseOpAmp rectangle (start -3.81 3.81) (end 3.81 -3.81) -> y="-3.81"
      expect(childSvg!).toContain('y="-3.81"');
      // Visible pins rendered; hidden pin 5 ("NC") omitted
      expect(childSvg!).toContain('#81e1bf');
      expect(childSvg!).toContain('>IN+<');
      expect(childSvg!).toContain('>OUT<');
      expect(childSvg!).not.toContain('>NC<');
      // Symbol-level (pin_numbers hide) hides pin numbers
      expect(childSvg!).not.toContain('>3<');

      // Explicit parentSexpr argument also resolves extends when child rawBlock is passed alone
      const fromParentArg = renderSymbolSvgPreview(parsed[1]!.rawBlock, parsed[0]!.rawBlock);
      expect(fromParentArg).not.toBeNull();
      expect(fromParentArg!).toContain('>IN+<');

      // KiCad 6-7 bare (pin_numbers hide) & (pin_names (offset 0) hide)
      const kicad6Svg = renderSymbolSvgPreview(SAMPLE_KICAD6_SYM);
      expect(kicad6Svg).not.toBeNull();
      expect(kicad6Svg!).toContain('<line');
      expect(kicad6Svg!).not.toContain('>1<');
      expect(kicad6Svg!).not.toContain('>2<');

      // Empty / no-geometry symbols return null
      expect(renderSymbolSvgPreview('(kicad_symbol_lib (symbol "Empty" (property "Reference" "U")))')).toBeNull();
      expect(renderSymbolSvgPreview('')).toBeNull();
    });

    it('parses .kicad_mod (SMD & legacy THT) and renders footprint SVG with pads, rotation, drill holes & layer colors', () => {
      const smd = parseKiCadMod(SAMPLE_KICAD_MOD_SMD, 'Resistor_SMD');
      expect(smd).not.toBeNull();
      expect(smd!.name).toBe('R_0603_1608Metric');
      expect(smd!.mount).toBe('smd');
      expect(smd!.padCount).toBe(2);
      expect(smd!.tags).toBe('resistor 0603 smd');
      expect(smd!.bounds).not.toBeNull();
      expect(smd!.properties).toMatchObject({
        Description: 'Resistor SMD 0603 (1608 Metric), square (rectangular) end terminal',
        Tags: 'resistor 0603 smd',
        Mount: 'smd',
        Pads: '2',
        Library: 'Resistor_SMD',
        Reference: 'REF**',
        Value: 'R_0603_1608Metric',
        Supplier: 'DigiKey',
      });

      const smdSvg = renderFootprintSvgPreview(SAMPLE_KICAD_MOD_SMD);
      expect(smdSvg).not.toBeNull();
      expect(smdSvg!).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
      // Rotated pad (angle 45 -> SVG rotate(-45 ...))
      expect(smdSvg!).toContain('rotate(-45 -0.825 0)');
      // F.Cu, B.Cu, F.SilkS, F.Fab, F.CrtYd colors
      expect(smdSvg!).toContain('#e06c75');
      expect(smdSvg!).toContain('#5c9ce6');
      expect(smdSvg!).toContain('#f5d76e');
      expect(smdSvg!).toContain('#7f91a5');
      expect(smdSvg!).toContain('#b589d6');

      // Legacy (module ...) + fp_text + thru_hole + np_thru_hole + oval drill
      const tht = parseKiCadMod(SAMPLE_KICAD_MOD_THT, 'Connector_PinHeader');
      expect(tht).not.toBeNull();
      expect(tht!.mount).toBe('through_hole');
      expect(tht!.padCount).toBe(3);
      expect(tht!.properties.Reference).toBe('J**');
      expect(tht!.properties.Value).toBe('PinHeader_1x02');

      const thtSvg = renderFootprintSvgPreview(SAMPLE_KICAD_MOD_THT);
      expect(thtSvg).not.toBeNull();
      expect(thtSvg!).toContain('rotate(-90 0 2.54)');
      expect(thtSvg!).toContain('fill="#0d1318"');

      // Empty / geometry-less footprint returns null
      expect(renderFootprintSvgPreview('(footprint "Empty" (layer "F.Cu"))')).toBeNull();
      expect(renderFootprintSvgPreview('not sexpr')).toBeNull();
    });

    it('parses sym-lib-table and fp-lib-table safely including (disabled) and malformed input', () => {
      const symTable = parseKiCadLibTable(`(sym_lib_table
        (version 7)
        (lib (name "ProjectParts") (type "KiCad") (uri "\${KIPRJMOD}/libs/parts.kicad_sym") (descr "Local parts"))
        (lib (name "DisabledLib") (type "KiCad") (uri "libs/off.kicad_sym") (options "opt=1") (descr "") (disabled))
      )`);
      expect(symTable).toEqual([
        {
          name: 'ProjectParts',
          type: 'KiCad',
          uri: '${KIPRJMOD}/libs/parts.kicad_sym',
          descr: 'Local parts',
        },
        {
          name: 'DisabledLib',
          type: 'KiCad',
          uri: 'libs/off.kicad_sym',
          descr: '',
          options: 'opt=1',
          disabled: true,
        },
      ]);

      const fpTable = parseKiCadLibTable(
        '(fp_lib_table (version 7) (lib (name "BoardFP") (type "KiCad") (uri "${KIPRJMOD}/fp/Board.pretty") (descr "")))',
      );
      expect(fpTable).toHaveLength(1);
      expect(fpTable[0]!.name).toBe('BoardFP');

      expect(parseKiCadLibTable('')).toEqual([]);
      expect(parseKiCadLibTable('(((broken')).toEqual([]);
      expect(parseKiCadLibTable('(kicad_pcb (version 2024))')).toEqual([]);
    });
  });

  // ==========================================================================
  // 5. BaseLibraryRegistry, IndexedDbLibraryCache & BaseLibraryProvider
  // ==========================================================================
  describe('5. BaseLibraryRegistry, IndexedDbLibraryCache & BaseLibraryProvider', () => {
    it('indexes project & global libraries (sym, pretty/mod, lib-table, .kicad_dbl) and enforces strict priority Project > Global > Standard', async () => {
      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });

      const projectSym = `(kicad_symbol_lib
        (symbol "R"
          (property "Reference" "R")
          (property "Value" "R_Project")
          (property "Manufacturer" "Vishay")
          (symbol "R_1_1" (rectangle (start -1 2) (end 1 -2)))
        )
        (symbol "ProjectOnlySym"
          (property "Reference" "U")
          (property "Value" "ProjectOnlySym")
          (symbol "ProjectOnlySym_1_1" (circle (center 0 0) (radius 2)))
        )
      )`;
      const disabledSym = `(kicad_symbol_lib (symbol "HiddenSym" (property "Reference" "U")))`;
      const projectMod = `(footprint "R_0603" (layer "F.Cu") (attr smd) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu")))`;

      registry.syncProjectFiles(
        new Map<string, Uint8Array>([
          ['board.kicad_pro', enc.encode('{}')],
          [
            'sym-lib-table',
            enc.encode(
              '(sym_lib_table (version 7)' +
                '(lib (name "Device") (type "KiCad") (uri "${KIPRJMOD}/libs/proj_device.kicad_sym"))' +
                '(lib (name "DisabledProj") (type "KiCad") (uri "${KIPRJMOD}/libs/disabled.kicad_sym") (disabled)))',
            ),
          ],
          [
            'fp-lib-table',
            enc.encode(
              '(fp_lib_table (version 7)' +
                '(lib (name "Resistor_SMD") (type "KiCad") (uri "${KIPRJMOD}/fp/Custom.pretty")))',
            ),
          ],
          ['libs/proj_device.kicad_sym', enc.encode(projectSym)],
          ['libs/disabled.kicad_sym', enc.encode(disabledSym)],
          ['fp/Custom.pretty/R_0603.kicad_mod', enc.encode(projectMod)],
        ]),
      );

      // Add Global folder containing .kicad_sym, .pretty/*.kicad_mod, and .kicad_dbl
      const globalSym = `(kicad_symbol_lib
        (symbol "R"
          (property "Reference" "R")
          (property "Value" "R_Global")
          (symbol "R_1_1" (rectangle (start -2 2) (end 2 -2)))
        )
        (symbol "GlobalOnlySym"
          (property "Reference" "U")
          (property "Value" "GlobalOnlySym")
          (property "MPN" "GLB-42")
          (symbol "GlobalOnlySym_1_1" (circle (center 0 0) (radius 3)))
        )
      )`;
      const globalMod = `(footprint "R_0603" (layer "F.Cu") (attr smd) (pad "1" smd circle (at 0 0) (size 2 2) (layers "F.Cu")))`;
      const globalOnlyMod = `(footprint "QFN-16" (layer "F.Cu") (attr smd) (pad "1" smd rect (at 0 0) (size 0.5 0.5) (layers "F.Cu")))`;
      const dblJson = JSON.stringify({
        name: 'PartsSQL',
        description: 'Company SQLite DBL',
        libraries: [{ name: 'Passives' }, { name: 'ICs' }],
      });

      const dirHandle = makeDirectoryHandle('GlobalCollection', {
        'Device.kicad_sym': globalSym,
        'Resistor_SMD.pretty': {
          'R_0603.kicad_mod': globalMod,
        },
        'Packages.pretty': {
          'QFN-16.kicad_mod': globalOnlyMod,
        },
        'company.kicad_dbl': dblJson,
      });

      const win = window as unknown as { showDirectoryPicker?: unknown };
      win.showDirectoryPicker = vi.fn(async () => dirHandle);
      const added = await registry.addFolderFromPicker();
      // Folder expands into individual per-library sources (NOT one opaque 'folder' row)
      expect(added).toHaveLength(4);
      expect(added.map((s) => s.kind)).toEqual(
        expect.arrayContaining(['kicad_sym', 'kicad_pretty', 'sqlite_dbl']),
      );
      expect(added.some((s) => s.kind === 'folder')).toBe(false);

      const symSrc = added.find((s) => s.name === 'Device')!;
      expect(symSrc.kind).toBe('kicad_sym');
      expect(symSrc.status).toBe('ready');

      const fpSrc1 = added.find((s) => s.name === 'Resistor_SMD')!;
      expect(fpSrc1.kind).toBe('kicad_pretty');
      expect(fpSrc1.status).toBe('ready');

      const dblSrc = added.find((s) => s.kind === 'sqlite_dbl')!;
      expect(dblSrc.name).toBe('PartsSQL');
      expect(dblSrc.status).toBe('needs_db');

      const entries = registry.getIndexedEntries();
      // Disabled project library must not be indexed
      expect(entries.some((e) => e.name === 'HiddenSym')).toBe(false);
      // .kicad_dbl without paired .sqlite waits in needs_db without fake Stage 2D entries
      expect(entries.some((e) => e.sourceId === dblSrc.id)).toBe(false);

      // Empty folder throws an actionable error listing supported formats
      const emptyDir = makeDirectoryHandle('EmptyFolder', { 'README.md': 'hello' });
      await expect(registry.addDirectoryHandle(emptyDir)).rejects.toThrow(/No supported library files/i);

      // Priority resolution: Project overrides Global for exact "Device:R" and unambiguous bare "R"
      const projSymRes = await registry.resolveSymbolSexprWithTier('Device:R');
      expect(projSymRes?.tier).toBe('project');
      expect(projSymRes?.sexpr).toContain('R_Project');

      const bareSymRes = await registry.resolveSymbolSexprWithTier('R');
      expect(bareSymRes?.tier).toBe('project');
      expect(bareSymRes?.sexpr).toContain('R_Project');

      const globalSymRes = await registry.resolveSymbolSexprWithTier('GlobalOnlySym');
      expect(globalSymRes?.tier).toBe('global');
      expect(globalSymRes?.sexpr).toContain('GLB-42');

      // Standard fallback when absent from Project and Global
      const stdSymRes = await registry.resolveSymbolSexprWithTier('Device:C');
      expect(stdSymRes?.tier).toBe('standard');
      expect(stdSymRes?.sexpr).toContain('(symbol');

      // Footprint priority: Project overrides Global for exact "Resistor_SMD:R_0603" and bare "R_0603"
      const projFpRes = await registry.resolveFootprintSexprWithTier('Resistor_SMD:R_0603');
      expect(projFpRes?.tier).toBe('project');
      expect(projFpRes?.sexpr).toContain('smd rect');

      const bareFpRes = await registry.resolveFootprintSexprWithTier('R_0603');
      expect(bareFpRes?.tier).toBe('project');

      const globalFpRes = await registry.resolveFootprintSexprWithTier('QFN-16');
      expect(globalFpRes?.tier).toBe('global');
      expect(globalFpRes?.sexpr).toContain('QFN-16');
    });

    it('hydrates cache across fresh BaseLibraryRegistry instances, and handles enable/disable, reindex, and remove', async () => {
      const cache = new IndexedDbLibraryCache();
      const registry1 = new BaseLibraryRegistry({ cache });

      let symVersion = 1;
      let perm: 'granted' | 'denied' = 'granted';
      const fileHandle = makeFileHandle(
        'CustomOps.kicad_sym',
        () =>
          `(kicad_symbol_lib (symbol "OpAmpV${symVersion}" (property "Reference" "U") (symbol "OpAmpV${symVersion}_1_1" (rectangle (start -1 1) (end 1 -1)))))`,
        () => perm,
      );

      const pickerMock = vi.fn(async (_opts?: { multiple?: boolean }) => [fileHandle]);
      const win = window as unknown as { showOpenFilePicker?: unknown };
      win.showOpenFilePicker = pickerMock;

      const [added] = await registry1.addFilesFromPicker();
      // Chromium-safe regression check: showOpenFilePicker MUST be called without `types`
      expect(pickerMock).toHaveBeenCalledTimes(1);
      expect(pickerMock).toHaveBeenCalledWith({ multiple: true });
      const firstPickerArg = pickerMock.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
      expect(firstPickerArg).toBeDefined();
      expect('types' in firstPickerArg!).toBe(false);

      expect(added).toBeDefined();
      expect(added!.kind).toBe('kicad_sym');
      expect(added!.itemCount).toBe(1);

      // Fresh registry instance sharing the same cache simulates page reload
      const registry2 = new BaseLibraryRegistry({ cache });
      const profileLibs: LibrarySourceConfig[] = [
        { ...added!, enabled: true },
        {
          id: 'global:kicad_sym:MissingUncached:99',
          name: 'MissingUncached.kicad_sym',
          kind: 'kicad_sym',
          scope: 'global',
          enabled: true,
          status: 'ready',
        },
      ];
      const hydrated = await registry2.hydrate(profileLibs);
      const cachedSrc = hydrated.find((s) => s.id === added!.id)!;
      const missingSrc = hydrated.find((s) => s.id === 'global:kicad_sym:MissingUncached:99')!;
      expect(cachedSrc.status).toBe('ready');
      expect(missingSrc.status).toBe('needs_reconnect');
      expect(await registry2.resolveSymbolSexpr('CustomOps:OpAmpV1')).toContain('OpAmpV1');

      // Disable -> excluded from queries and resolution
      await registry2.setSourceEnabled(added!.id, false);
      expect(registry2.getSources().find((s) => s.id === added!.id)?.status).toBe('disabled');
      expect(await registry2.resolveSymbolSexpr('CustomOps:OpAmpV1')).toBeNull();

      // Re-enable -> restored
      await registry2.setSourceEnabled(added!.id, true);
      expect(await registry2.resolveSymbolSexpr('CustomOps:OpAmpV1')).toContain('OpAmpV1');

      // Re-index with updated file content while permission is granted
      symVersion = 2;
      await registry2.reindexSource(added!.id);
      expect(await registry2.resolveSymbolSexpr('CustomOps:OpAmpV2')).toContain('OpAmpV2');
      expect(await registry2.resolveSymbolSexpr('CustomOps:OpAmpV1')).toBeNull();

      // Re-index when permission is denied -> marks needs_reconnect
      perm = 'denied';
      await registry2.reindexSource(added!.id);
      expect(registry2.getSources().find((s) => s.id === added!.id)?.status).toBe('needs_reconnect');

      // Remove source -> purges entries and sexprs
      await registry2.removeSource(added!.id);
      expect(registry2.getSources().some((s) => s.id === added!.id)).toBe(false);
      expect(await registry2.resolveSymbolSexpr('CustomOps:OpAmpV2')).toBeNull();
    });

    it('exposes dynamic fields, query, real SVG getPreview, and resolvePayload on BaseLibraryProvider', async () => {
      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });
      await registry.addFilesFromInput([
        makeFakeFile('CustomLib.kicad_sym', SAMPLE_MULTI_SYM_KICAD10),
        makeFakeFile('R_0603_1608Metric.kicad_mod', SAMPLE_KICAD_MOD_SMD, 'Resistor_SMD.pretty/R_0603_1608Metric.kicad_mod'),
      ]);

      const provider = new BaseLibraryProvider(registry, new StandardLibraryProvider());
      const fields = await provider.listFields();
      const fieldIds = fields.map((f) => f.id);
      expect(fieldIds).toEqual(
        expect.arrayContaining(['Description', 'Value', 'Library', 'Scope', 'Manufacturer', 'MPN', 'Tolerance', 'Supplier']),
      );

      const mpnResults = await provider.query({ search: 'OPA2277' });
      expect(mpnResults).toHaveLength(1);
      expect(mpnResults[0]!.name).toBe('PrecisionOpAmp');
      expect(mpnResults[0]!.scope).toBe('global');
      expect(mpnResults[0]!.fields.MPN).toBe('OPA2277');

      const preview = await provider.getPreview(mpnResults[0]!.id);
      expect(preview.symbolSvg).toContain('<svg');
      expect(preview.symbolSvg).toContain('#81e1bf');

      const fpResults = await provider.query({ filters: { Supplier: 'DigiKey' } });
      expect(fpResults).toHaveLength(1);
      const fpPreview = await provider.getPreview(fpResults[0]!.id);
      expect(fpPreview.footprintSvg).toContain('<svg');
      expect(fpPreview.footprintSvg).toContain('#e06c75');

      const payload = await provider.resolvePayload(mpnResults[0]!.id);
      expect(payload.symbolData).toContain('(symbol "BaseOpAmp"');
      expect(payload.symbolData).toContain('(symbol "PrecisionOpAmp"');
    });

    it('expands webkitRelativePath folder inputs into individual libraries and renames sources cleanly while preserving part external IDs', async () => {
      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });

      const legacyLib = [
        'EESchema-LIBRARY Version 2.4',
        '#encoding utf-8',
        'DEF LegacyAmp U 0 40 Y Y 1 F N',
        'F0 "U" 0 0 50 H V C CNN',
        'F1 "LegacyAmp" 0 0 50 H V C CNN',
        'DRAW',
        'S -100 100 100 -100 0 1 10 N',
        'ENDDRAW',
        'ENDDEF',
      ].join('\n');

      const addedFromFolder = await registry.addFilesFromInput([
        makeFakeFile('Analog.kicad_sym', SAMPLE_MULTI_SYM_KICAD10, 'MyPack/sym/Analog.kicad_sym'),
        makeFakeFile('Legacy.lib', legacyLib, 'MyPack/legacy/Legacy.lib'),
        makeFakeFile('R_0603_1608Metric.kicad_mod', SAMPLE_KICAD_MOD_SMD, 'MyPack/fp/SMD.pretty/R_0603_1608Metric.kicad_mod'),
      ]);

      expect(addedFromFolder).toHaveLength(3);
      expect(addedFromFolder.map((s) => s.kind)).toEqual(
        expect.arrayContaining(['kicad_sym', 'kicad_lib', 'kicad_pretty']),
      );

      // Rename symbol source -> updates libId, symbolLibId & resolution
      const analogSrc = addedFromFolder.find((s) => s.kind === 'kicad_sym')!;
      await registry.renameSource(analogSrc.id, 'CompanyAnalog');
      expect(registry.getSources().find((s) => s.id === analogSrc.id)?.name).toBe('CompanyAnalog');
      expect(await registry.resolveSymbolSexpr('CompanyAnalog:PrecisionOpAmp')).toContain('OPA2277');
      expect(await registry.resolveSymbolSexpr('Analog:PrecisionOpAmp')).toBeNull();

      // Rename HTTP part source -> updates nickname & libId, preserves external symbolLibId/footprintLibId
      const origFetch = globalThis.fetch;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/v1/')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  parts: [
                    {
                      id: 'p1',
                      name: 'RC0603FR-0710KL',
                      symbolIdStr: 'Device:R',
                      footprint: 'Resistor_SMD:R_0603_1608Metric',
                      fields: { Value: { value: '10k', visible: true } },
                    },
                  ],
                }),
            } as Response;
          }
          return { ok: false, status: 404, text: async () => '' } as Response;
        }),
      );
      try {
        const httpSrc = await registry.addHttpSource({
          name: 'OrigHttp',
          url: 'https://parts.example.test',
        });
        await registry.renameSource(httpSrc.id, 'RenamedHttp');
        const partEntry = registry
          .getIndexedEntries()
          .find((e) => e.sourceId === httpSrc.id)!;
        expect(partEntry.sourceName).toBe('RenamedHttp');
        expect(partEntry.libId).toBe('RenamedHttp:RC0603FR-0710KL');
        expect(partEntry.symbolLibId).toBe('Device:R');
        expect(partEntry.footprintLibId).toBe('Resistor_SMD:R_0603_1608Metric');
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('registers a single kicad_pretty source when a Foo.pretty folder is selected directly via addDirectoryHandle or webkitRelativePath', async () => {
      const modA = `(footprint "PinHeader_1x02" (layer "F.Cu") (attr through_hole) (pad "1" thru_hole rect (at 0 0) (size 1.7 1.7) (drill 1.0) (layers *.Cu *.Mask)))`;
      const modB = `(footprint "PinHeader_1x04" (layer "F.Cu") (attr through_hole) (pad "1" thru_hole rect (at 0 0) (size 1.7 1.7) (drill 1.0) (layers *.Cu *.Mask)))`;

      const regDir = new BaseLibraryRegistry({ cache: new IndexedDbLibraryCache() });
      const prettyDirHandle = makeDirectoryHandle('Connectors.pretty', {
        'PinHeader_1x02.kicad_mod': modA,
        'PinHeader_1x04.kicad_mod': modB,
      });
      const dirAdded = await regDir.addDirectoryHandle(prettyDirHandle);
      expect(dirAdded).toHaveLength(1);
      expect(dirAdded[0]).toMatchObject({
        name: 'Connectors',
        kind: 'kicad_pretty',
        format: 'kicad_pretty',
        location: 'Connectors.pretty',
        itemCount: 2,
      });
      expect(await regDir.resolveFootprintSexpr('Connectors:PinHeader_1x02')).toContain('PinHeader_1x02');
      expect(await regDir.resolveFootprintSexpr('Connectors:PinHeader_1x04')).toContain('PinHeader_1x04');

      const regInput = new BaseLibraryRegistry({ cache: new IndexedDbLibraryCache() });
      const inputAdded = await regInput.addFilesFromInput([
        makeFakeFile('PinHeader_1x02.kicad_mod', modA, 'Connectors.pretty/PinHeader_1x02.kicad_mod'),
        makeFakeFile('PinHeader_1x04.kicad_mod', modB, 'Connectors.pretty/PinHeader_1x04.kicad_mod'),
      ]);
      expect(inputAdded).toHaveLength(1);
      expect(inputAdded[0]).toMatchObject({
        name: 'Connectors',
        kind: 'kicad_pretty',
        format: 'kicad_pretty',
        location: 'Connectors.pretty',
        itemCount: 2,
      });
    });
  });

  // ==========================================================================
  // 6. Strict UI Separation: LibraryPanel vs PreferencesDialog vs LibraryManagerDialog
  // ==========================================================================
  describe('6. Strict UI Separation (LibraryPanel, PreferencesDialog & LibraryManagerDialog)', () => {
    it('keeps LibraryPanel strictly focused on browsing/previewing/persisting UI settings with ⚙ trigger and zero source-management UI', async () => {
      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });
      registry.syncProjectFiles(
        new Map([
          [
            'proj.kicad_sym',
            enc.encode(
              `(kicad_symbol_lib
                (symbol "ProjSensor"
                  (property "Reference" "U")
                  (property "Value" "ProjSensor")
                  (property "Vendor" "Bosch")
                  (symbol "ProjSensor_1_1" (rectangle (start -2 2) (end 2 -2)))
                )
              )`,
            ),
          ],
        ]),
      );
      await registry.addFilesFromInput([
        makeFakeFile('GlobalLib.kicad_sym', SAMPLE_MULTI_SYM_KICAD10),
      ]);

      const baseProvider = new BaseLibraryProvider(registry, new StandardLibraryProvider());
      const services: WorkspaceServices = {
        engineFactory: (kind) => createEngineAdapter('mock', { kind }),
        workspaceProviders: [],
        libraryProviders: [baseProvider],
        baseLibraryResolver: registry,
        libraryManager: registry,
      };
      useWorkspaceStore.getState().registerServices(services);
      useProfileStore.setState({
        profile: mergeUserProfile(createDefaultUserProfile(), {
          ui: {
            library: {
              visibleFields: ['Description', 'Value', 'Library', 'Scope'],
              columnOrder: ['Description', 'Value', 'Library', 'Scope'],
              groupBy: ['Library'],
              scopeFilter: 'all',
            },
          },
        }),
        loaded: true,
      });

      const onOpenLibraryManager = vi.fn();
      const container = mountComponent(
        React.createElement(LibraryPanel, { onOpenLibraryManager }),
      );
      await act(async () => {
        await flushPromises(8);
      });

      // Header has ⚙ manage-libraries button and triggers onOpenLibraryManager
      const manageBtn = container.querySelector(
        'button[data-action="manage-libraries"]',
      ) as HTMLButtonElement | null;
      expect(manageBtn).not.toBeNull();
      act(() => {
        manageBtn!.click();
      });
      expect(onOpenLibraryManager).toHaveBeenCalledTimes(1);

      // Strict separation: NO source-management controls inside #library-body
      const libBody = container.querySelector('#library-body') as HTMLElement | null;
      expect(libBody).not.toBeNull();
      expect(libBody!.querySelector('[data-action="add-lib-folder"]')).toBeNull();
      expect(libBody!.querySelector('[data-action="add-lib-files"]')).toBeNull();
      expect(libBody!.querySelector('[data-action="reindex-lib-source"]')).toBeNull();
      expect(libBody!.querySelector('[data-action="remove-lib-source"]')).toBeNull();
      expect(libBody!.querySelector('[data-lib-section="project"]')).toBeNull();
      expect(libBody!.querySelector('[data-lib-section="global"]')).toBeNull();
      expect(libBody!.querySelector('input[role="switch"]')).toBeNull();

      // Scope filter pills work (All -> Project -> Global) and persist scopeFilter
      const allPill = libBody!.querySelector('[data-scope-filter="all"]') as HTMLButtonElement;
      const projPill = libBody!.querySelector('[data-scope-filter="project"]') as HTMLButtonElement;
      const globPill = libBody!.querySelector('[data-scope-filter="global"]') as HTMLButtonElement;
      expect(allPill).not.toBeNull();
      expect(projPill).not.toBeNull();
      expect(globPill).not.toBeNull();

      expect(libBody!.querySelector('tr[data-part*="ProjSensor"]')).not.toBeNull();
      expect(libBody!.querySelector('tr[data-part*="PrecisionOpAmp"]')).not.toBeNull();

      act(() => {
        projPill.click();
      });
      expect(useProfileStore.getState().profile.ui.library?.scopeFilter).toBe('project');
      expect(libBody!.querySelector('tr[data-part*="ProjSensor"]')).not.toBeNull();
      expect(libBody!.querySelector('tr[data-part*="PrecisionOpAmp"]')).toBeNull();

      act(() => {
        globPill.click();
      });
      expect(useProfileStore.getState().profile.ui.library?.scopeFilter).toBe('global');
      expect(libBody!.querySelector('tr[data-part*="PrecisionOpAmp"]')).not.toBeNull();
      expect(libBody!.querySelector('tr[data-part*="ProjSensor"]')).toBeNull();

      // Real S-expr SVG preview renders in .lib-preview-box
      const previewRow = libBody!.querySelector('tr[data-part*="PrecisionOpAmp"]') as HTMLElement;
      act(() => {
        previewRow.click();
      });
      const previewToggle = Array.from(libBody!.querySelectorAll('.lib-detail-footer button')).find(
        (btn) => btn.hasAttribute('aria-expanded'),
      ) as HTMLButtonElement;
      act(() => {
        previewToggle.click();
      });
      await act(async () => {
        await flushPromises(6);
      });
      const previewImg = libBody!.querySelector('.lib-preview-box img') as HTMLImageElement | null;
      expect(previewImg).not.toBeNull();
      expect(decodeURIComponent(previewImg!.src)).toContain('<svg');
      expect(decodeURIComponent(previewImg!.src)).toContain('#81e1bf');

      // Dynamic columns discovery + visibleFields / columnOrder / groupBy persistence
      const colsBtn = container.querySelector('button.lib-tools-btn') as HTMLButtonElement;
      act(() => {
        colsBtn.click();
      });
      const settingsDialog = libBody!.querySelector('.lib-settings') as HTMLElement | null;
      expect(settingsDialog).not.toBeNull();

      const mpnRow = settingsDialog!.querySelector('.lib-field-row[data-field="MPN"]') as HTMLElement | null;
      const vendorRow = settingsDialog!.querySelector('.lib-field-row[data-field="Vendor"]') as HTMLElement | null;
      expect(mpnRow).not.toBeNull();
      expect(vendorRow).not.toBeNull();

      const mpnCheckbox = mpnRow!.querySelector('input[type="checkbox"]') as HTMLInputElement;
      act(() => {
        mpnCheckbox.click();
      });
      expect(useProfileStore.getState().profile.ui.library?.visibleFields).toContain('MPN');

      // Reorder columnOrder via drop on Description row
      const descRow = settingsDialog!.querySelector('.lib-field-row[data-field="Description"]') as HTMLElement;
      act(() => {
        const dropEv = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(dropEv, 'dataTransfer', {
          value: {
            types: ['application/x-kicad-column'],
            getData: (mime: string) => (mime === 'application/x-kicad-column' ? 'MPN' : ''),
          },
        });
        descRow.dispatchEvent(dropEv);
      });
      const savedOrder = useProfileStore.getState().profile.ui.library?.columnOrder ?? [];
      expect(savedOrder.indexOf('MPN')).toBe(0);

      // Update groupBy via Add Field select
      const addGroupSelect = settingsDialog!.querySelector('select') as HTMLSelectElement;
      act(() => {
        addGroupSelect.value = 'MPN';
        addGroupSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(useProfileStore.getState().profile.ui.library?.groupBy).toEqual(['Library', 'MPN']);
    });

    it('keeps PreferencesDialog strictly to 4 tabs (no libraries tab) and opens LibraryManagerDialog from LibraryPanel ⚙ and settings.manageLibraries', async () => {
      const prefContainer = mountComponent(
        React.createElement(PreferencesDialog, {
          initialTab: 'libraries' as unknown as 'grid',
          onClose: vi.fn(),
        }),
      );
      const tabIds = Array.from(prefContainer.querySelectorAll('[data-pref-tab]')).map((el) =>
        el.getAttribute('data-pref-tab'),
      );
      expect(tabIds).toEqual(['grid', 'editor', 'routing', 'profile']);
      expect(prefContainer.querySelector('[data-pref-tab="libraries"]')).toBeNull();
      expect(
        prefContainer.querySelector('[data-pref-tab="grid"]')?.getAttribute('aria-selected'),
      ).toBe('true');

      const cmds = new CommandRegistry();
      const shellContainer = mountComponent(
        React.createElement(WorkbenchShell, { commandRegistry: cmds }),
      );
      await act(async () => {
        await flushPromises();
      });

      await act(async () => {
        await cmds.execute('settings.manageLibraries');
        await flushPromises();
      });
      expect(shellContainer.querySelector('[data-dialog="library-manager"]')).not.toBeNull();

      // Also verify LibraryPanel default handleManageLibraries opens { kind: 'library-manager' }
      const setDialogSpy = vi.fn();
      const mockCtx = createMockWorkbenchContext({
        setDialog: setDialogSpy as unknown as React.Dispatch<React.SetStateAction<DialogState>>,
      });
      const libPanelContainer = mountComponent(
        React.createElement(WorkbenchContext.Provider, { value: mockCtx }, React.createElement(LibraryPanel)),
      );
      await act(async () => {
        await flushPromises();
      });
      act(() => {
        (libPanelContainer.querySelector('button[data-action="manage-libraries"]') as HTMLButtonElement).click();
      });
      expect(setDialogSpy).toHaveBeenCalledWith({ kind: 'library-manager' });
    });

    it('renders standalone LibraryManagerDialog with scope tabs, filters, search, drawers, rename, drag & drop, summary banner, and empty state', async () => {
      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });
      registry.syncProjectFiles(
        new Map([
          [
            'proj_parts.kicad_sym',
            enc.encode('(kicad_symbol_lib (symbol "ProjPart" (property "Reference" "U")))'),
          ],
        ]),
      );

      let folderVersion = 1;
      const folderHandle = makeDirectoryHandle('TeamLibs', {
        'Team.kicad_sym': () =>
          `(kicad_symbol_lib (symbol "TeamChipV${folderVersion}" (property "Reference" "U")))`,
      });
      const singleFileHandle = makeFileHandle(
        'Extra.kicad_sym',
        () => '(kicad_symbol_lib (symbol "ExtraPart" (property "Reference" "U")))',
      );

      const win = window as unknown as {
        showDirectoryPicker?: unknown;
        showOpenFilePicker?: unknown;
      };
      win.showDirectoryPicker = vi.fn(async () => folderHandle);
      win.showOpenFilePicker = vi.fn(async () => [singleFileHandle]);

      useWorkspaceStore.getState().registerServices({
        engineFactory: (kind) => createEngineAdapter('mock', { kind }),
        workspaceProviders: [],
        libraryProviders: [new BaseLibraryProvider(registry)],
        baseLibraryResolver: registry,
        libraryManager: registry,
      });

      const onClose = vi.fn();
      const container = mountComponent(
        React.createElement(LibraryManagerDialog, {
          initialScope: 'global',
          onClose,
        }),
      );
      await act(async () => {
        await flushPromises();
      });

      const dialogEl = container.querySelector('[data-dialog="library-manager"]') as HTMLElement | null;
      expect(dialogEl).not.toBeNull();

      // Empty state rendered initially for Global tab
      expect(dialogEl!.querySelector('.lib-mgr-empty')).not.toBeNull();

      // Project Libraries tab shows auto-detected project source
      act(() => {
        (dialogEl!.querySelector('[data-lib-scope-tab="project"]') as HTMLButtonElement).click();
      });
      expect(dialogEl!.textContent).toContain('proj_parts');
      expect(dialogEl!.textContent).toContain('SYM');

      // Switch back to Global tab -> add folder & add files
      act(() => {
        (dialogEl!.querySelector('[data-lib-scope-tab="global"]') as HTMLButtonElement).click();
      });

      await act(async () => {
        (dialogEl!.querySelector('button[data-action="add-lib-folder"]') as HTMLButtonElement).click();
        await flushPromises(6);
      });
      expect(dialogEl!.textContent).toContain('Team');
      expect(useProfileStore.getState().profile.libraries).toHaveLength(1);

      // Import summary banner is visible and dismissible
      const summaryBanner = dialogEl!.querySelector('.lib-mgr-summary') as HTMLElement | null;
      expect(summaryBanner).not.toBeNull();
      act(() => {
        (summaryBanner!.querySelector('button[data-action="dismiss-summary"]') as HTMLButtonElement).click();
      });
      expect(dialogEl!.querySelector('.lib-mgr-summary')).toBeNull();

      await act(async () => {
        (dialogEl!.querySelector('button[data-action="add-lib-files"]') as HTMLButtonElement).click();
        await flushPromises(6);
      });
      expect(dialogEl!.textContent).toContain('Extra');
      expect(useProfileStore.getState().profile.libraries).toHaveLength(2);

      // Inline + SQLite DB drawer opens & imports .kicad_dbl -> shows Attach .sqlite action
      act(() => {
        (dialogEl!.querySelector('button[data-action="add-lib-sqlite"]') as HTMLButtonElement).click();
      });
      const sqliteDrawer = dialogEl!.querySelector('[data-lib-drawer="sqlite"]') as HTMLFormElement | null;
      expect(sqliteDrawer).not.toBeNull();

      const sqliteInput = sqliteDrawer!.querySelector('input[data-lib-input="sqlite"]') as HTMLInputElement;
      const dblOnlyFile = makeFakeFile(
        'Parts.kicad_dbl',
        JSON.stringify({
          name: 'PartsSQL',
          source: { connection_string: 'Driver=SQLite3;Database=parts.sqlite' },
          libraries: [{ name: 'Resistors', table: 'resistors', key: 'id' }],
        }),
      );
      await act(async () => {
        Object.defineProperty(sqliteInput, 'files', { value: [dblOnlyFile], configurable: true });
        sqliteInput.dispatchEvent(new Event('change', { bubbles: true }));
        await flushPromises(4);
      });
      await act(async () => {
        sqliteDrawer!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await flushPromises(6);
      });
      expect(dialogEl!.textContent).toContain('PartsSQL');
      const attachBtn = dialogEl!.querySelector('button[data-action="attach-sqlite-db"]') as HTMLButtonElement | null;
      expect(attachBtn).not.toBeNull();

      // Clicking Attach .sqlite opens the SQLite drawer targeting PartsSQL
      act(() => {
        attachBtn!.click();
      });
      expect(dialogEl!.querySelector('[data-lib-drawer="sqlite"]')?.textContent).toContain('PartsSQL');

      // Inline + HTTP drawer opens, loads .kicad_httplib & connects via mocked fetch
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/v1/')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  parts: [
                    {
                      id: 'h1',
                      name: 'HTTP_RES_1K',
                      symbolIdStr: 'Device:R',
                      footprint: 'Resistor_SMD:R_0603_1608Metric',
                    },
                  ],
                }),
            } as Response;
          }
          return { ok: false, status: 404, text: async () => '' } as Response;
        }),
      );

      act(() => {
        (dialogEl!.querySelector('button[data-action="add-lib-http"]') as HTMLButtonElement).click();
      });
      const httpDrawer = dialogEl!.querySelector('[data-lib-drawer="http"]') as HTMLFormElement | null;
      expect(httpDrawer).not.toBeNull();

      const httplibInput = httpDrawer!.querySelector('input[data-lib-input="httplib"]') as HTMLInputElement;
      const httplibFile = makeFakeFile(
        'CloudLib.kicad_httplib',
        JSON.stringify({
          name: 'CloudParts',
          source: { root_url: 'https://parts.example.org', token: 'secret-tok' },
        }),
      );
      await act(async () => {
        Object.defineProperty(httplibInput, 'files', { value: [httplibFile], configurable: true });
        httplibInput.dispatchEvent(new Event('change', { bubbles: true }));
        await flushPromises(4);
      });
      expect((httpDrawer!.querySelector('[data-http-field="nickname"]') as HTMLInputElement).value).toBe(
        'CloudParts',
      );

      await act(async () => {
        httpDrawer!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await flushPromises(6);
      });
      expect(dialogEl!.textContent).toContain('CloudParts');
      expect(dialogEl!.textContent).toContain('Token saved');

      // Format filter pills & search input
      act(() => {
        (dialogEl!.querySelector('[data-lib-format-filter="http"]') as HTMLButtonElement).click();
      });
      expect(dialogEl!.querySelectorAll('tbody tr[data-lib-source-id]')).toHaveLength(1);
      expect(dialogEl!.textContent).toContain('CloudParts');

      act(() => {
        (dialogEl!.querySelector('[data-lib-format-filter="sqlite"]') as HTMLButtonElement).click();
      });
      expect(dialogEl!.querySelectorAll('tbody tr[data-lib-source-id]')).toHaveLength(1);
      expect(dialogEl!.textContent).toContain('PartsSQL');

      act(() => {
        (dialogEl!.querySelector('[data-lib-format-filter="all"]') as HTMLButtonElement).click();
      });
      const searchInput = dialogEl!.querySelector('[data-lib-search="true"]') as HTMLInputElement;
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(searchInput, 'Extra');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        searchInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(dialogEl!.querySelectorAll('tbody tr[data-lib-source-id]')).toHaveLength(1);
      expect(dialogEl!.textContent).toContain('Extra');

      // Non-matching search shows emptyNoFilterMatches
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(searchInput, 'NonExistentQueryXYZ');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        searchInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(dialogEl!.querySelector('.lib-mgr-empty')).not.toBeNull();

      // Clear search
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(searchInput, '');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        searchInput.dispatchEvent(new Event('change', { bubbles: true }));
      });

      // Drag & Drop onto .lib-mgr-root shows overlay & imports dropped file
      const mgrRoot = dialogEl!.querySelector('.lib-mgr-root') as HTMLElement;
      act(() => {
        mgrRoot.dispatchEvent(new Event('dragenter', { bubbles: true, cancelable: true }));
      });
      expect(dialogEl!.querySelector('[data-lib-drop-overlay="true"]')).not.toBeNull();

      const droppedSym = makeFakeFile(
        'Dropped.kicad_sym',
        '(kicad_symbol_lib (symbol "DropPart" (property "Reference" "U")))',
      );
      await act(async () => {
        const dropEv = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(dropEv, 'dataTransfer', {
          value: { files: [droppedSym], items: [], dropEffect: 'copy' },
        });
        mgrRoot.dispatchEvent(dropEv);
        await flushPromises(6);
      });
      expect(dialogEl!.querySelector('[data-lib-drop-overlay="true"]')).toBeNull();
      expect(dialogEl!.textContent).toContain('Dropped');

      // Inline rename Escape cancels editing WITHOUT closing LibraryManagerDialog
      const teamRow = Array.from(dialogEl!.querySelectorAll('tbody tr')).find((el) =>
        el.textContent?.includes('Team'),
      ) as HTMLElement;
      act(() => {
        (teamRow.querySelector('button[data-action="rename-lib-source"]') as HTMLButtonElement).click();
      });
      const cancelRenameInput = teamRow.querySelector('.lib-mgr-rename-inline input') as HTMLInputElement | null;
      expect(cancelRenameInput).not.toBeNull();
      act(() => {
        cancelRenameInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(teamRow.querySelector('.lib-mgr-rename-inline')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // Inline rename on Team row -> Enter commits rename
      act(() => {
        (teamRow.querySelector('button[data-action="rename-lib-source"]') as HTMLButtonElement).click();
      });
      const renameInput = teamRow.querySelector('.lib-mgr-rename-inline input') as HTMLInputElement;
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(renameInput, 'TeamRenamed');
        renameInput.dispatchEvent(new Event('input', { bubbles: true }));
        renameInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {
        renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await flushPromises(6);
      });
      expect(teamRow.textContent).toContain('TeamRenamed');

      // Enable/disable switch on TeamRenamed updates registry & profile
      const toggleSwitch = teamRow.querySelector('input[role="switch"]') as HTMLInputElement;
      expect(toggleSwitch.checked).toBe(true);
      await act(async () => {
        toggleSwitch.click();
        await flushPromises(6);
      });
      expect(
        useProfileStore
          .getState()
          .profile.libraries.find((s) => s.name === 'TeamRenamed')?.enabled,
      ).toBe(false);
      expect(await registry.resolveSymbolSexpr('TeamRenamed:TeamChipV1')).toBeNull();

      // Re-enable and Re-index with updated handle content
      await act(async () => {
        (teamRow.querySelector('input[role="switch"]') as HTMLInputElement).click();
        await flushPromises(6);
      });
      folderVersion = 2;
      await act(async () => {
        (teamRow.querySelector('button[data-action="reindex-lib-source"]') as HTMLButtonElement).click();
        await flushPromises(6);
      });
      expect(await registry.resolveSymbolSexpr('TeamRenamed:TeamChipV2')).toContain('TeamChipV2');

      // Remove TeamRenamed source
      await act(async () => {
        (teamRow.querySelector('button[data-action="remove-lib-source"]') as HTMLButtonElement).click();
        await flushPromises(6);
      });
      expect(
        useProfileStore.getState().profile.libraries.some((s) => s.name === 'TeamRenamed'),
      ).toBe(false);
      expect(await registry.resolveSymbolSexpr('TeamRenamed:TeamChipV2')).toBeNull();

      // Close button triggers onClose
      act(() => {
        (dialogEl!.querySelector('.lib-mgr-footer button') as HTMLButtonElement).click();
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('automatically groups imported folders by type and folder with alphabetical sorting and bulk group actions', async () => {
      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });
      const baseProvider = new BaseLibraryProvider(registry);

      const makeSimpleSym = (symName: string) =>
        `(kicad_symbol_lib (version 20251024) (symbol "${symName}" (property "Reference" "U" (at 0 0 0)) (property "Value" "${symName}" (at 0 0 0))))`;

      await registry.addFilesFromInput([
        makeFakeFile('Zeta.kicad_sym', makeSimpleSym('ZetaPart'), 'CompanyLibs/symbols/Zeta.kicad_sym'),
        makeFakeFile('Alpha.kicad_sym', makeSimpleSym('AlphaPart'), 'CompanyLibs/symbols/Alpha.kicad_sym'),
        makeFakeFile('R_0603.kicad_mod', SAMPLE_KICAD_MOD_SMD, 'CompanyLibs/footprints/SMD.pretty/R_0603.kicad_mod'),
      ]);

      // BaseLibraryProvider tags records with Kind & Folder and sorts alphabetically
      const queried = await baseProvider.query({});
      const globalRecords = queried.filter((r) => r.scope === 'global');
      expect(globalRecords.find((r) => r.name === 'AlphaPart')?.fields.Kind).toBe('Symbols');
      expect(globalRecords.find((r) => r.name === 'AlphaPart')?.fields.Folder).toBe('CompanyLibs/symbols');
      expect(globalRecords.find((r) => r.name === 'R_0603_1608Metric')?.fields.Kind).toBe('Footprints');

      useWorkspaceStore.getState().registerServices({
        workspaceProviders: [],
        libraryProviders: [baseProvider],
        libraryManager: registry,
        baseLibraryResolver: registry,
      });

      const container = mountComponent(
        React.createElement(LibraryManagerDialog, { initialScope: 'global', onClose: vi.fn() }),
      );
      await act(async () => {
        await flushPromises();
      });

      // Default mode groups automatically by type: Symbols first, Footprints second
      const groupRows = Array.from(container.querySelectorAll('tr.lib-mgr-group-row'));
      expect(groupRows.map((tr) => tr.getAttribute('data-lib-group'))).toEqual([
        'type:sym',
        'type:fp',
      ]);

      // Inside Symbols group, Alpha comes before Zeta alphabetically
      const sourceRows = Array.from(container.querySelectorAll('tr[data-lib-source-id]'));
      const names = sourceRows.map((tr) => tr.querySelector('.col-nickname strong')?.textContent);
      expect(names).toEqual(['Alpha', 'Zeta', 'SMD']);

      // Group toggle checkbox disables all libraries in the Symbols group at once
      const symGroupCheckbox = groupRows[0].querySelector('input[type="checkbox"]') as HTMLInputElement;
      expect(symGroupCheckbox.checked).toBe(true);
      await act(async () => {
        symGroupCheckbox.click();
        await flushPromises(6);
      });
      expect(
        registry
          .getSources()
          .filter((s) => s.kind === 'kicad_sym')
          .every((s) => !s.enabled),
      ).toBe(true);

      // Switch grouping mode to "By Folder"
      const folderModeBtn = container.querySelector(
        'button[data-lib-group-mode="folder"]',
      ) as HTMLButtonElement;
      act(() => {
        folderModeBtn.click();
      });
      const folderGroups = Array.from(container.querySelectorAll('tr.lib-mgr-group-row')).map((tr) =>
        tr.getAttribute('data-lib-group'),
      );
      expect(folderGroups).toEqual([
        'folder:CompanyLibs/footprints',
        'folder:CompanyLibs/symbols',
      ]);

      // Remove entire folder group in one click
      const removeGroupBtns = Array.from(
        container.querySelectorAll('button[data-action="remove-lib-group"]'),
      ) as HTMLButtonElement[];
      await act(async () => {
        removeGroupBtns[1].click();
        await flushPromises(6);
      });
      expect(registry.getSources().filter((s) => s.kind === 'kicad_sym')).toHaveLength(0);
      expect(registry.getSources().filter((s) => s.kind === 'kicad_pretty')).toHaveLength(1);
    });
  });
});
