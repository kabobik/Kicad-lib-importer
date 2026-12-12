import { afterEach, describe, expect, it } from 'vitest';
import type { EditorKind, ProjectSnapshot, WorkspaceServices } from '@kicad-web-gui/protocol';
import {
  ProjectVFSImpl,
  VfsMergeConflictError,
  VfsValidationError,
  useWorkspaceStore,
} from '@kicad-web-gui/core';
import { MockEngineAdapter } from '@kicad-web-gui/engine-wasm';

const enc = new TextEncoder();
const dec = new TextDecoder();

function jsonBytes(obj: Record<string, unknown>): Uint8Array {
  return enc.encode(`${JSON.stringify(obj, null, 2)}\n`);
}

function readJson(bytes: Uint8Array | undefined): Record<string, unknown> {
  expect(bytes).toBeDefined();
  return JSON.parse(dec.decode(bytes)) as Record<string, unknown>;
}

const BASE_PRO = {
  meta: { filename: 'atlas.kicad_pro', version: 3 },
  schematic: {
    annotate_start_num: 0,
    page_layout_descr_file: '',
    top_level_sheets: [{ filename: 'atlas.kicad_sch', name: 'Root', uuid: 'root-uuid' }],
  },
  board: {
    design_settings: {
      defaults: { copper_line_width: 0.25 },
      rules: { min_clearance: 0.2 },
    },
  },
  pcbnew: {
    page_layout_descr_file: '',
  },
  net_settings: {
    classes: [{ name: 'Default', clearance: 0.2 }],
  },
  libraries: {
    pinned_symbol_libs: ['Device'],
    pinned_footprint_libs: ['Resistor_SMD'],
  },
  sheets: [['root-uuid', 'Root']],
  text_variables: { REV: '1.0' },
};

describe('ProjectVFSImpl and .kicad_pro structural 3-way merge', () => {
  afterEach(() => {
    useWorkspaceStore.getState().resetWorkspace();
  });

  it('merges disjoint .kicad_pro sections from distinct sourceIds cleanly', () => {
    const vfs = new ProjectVFSImpl(
      'proj-1',
      new Map([['atlas.kicad_pro', jsonBytes(BASE_PRO)]]),
    );

    const schEdit = structuredClone(BASE_PRO);
    schEdit.schematic.annotate_start_num = 100;
    schEdit.schematic.page_layout_descr_file = 'frames/sch.kicad_wks';
    schEdit.text_variables.REV = '1.1';

    const pcbEdit = structuredClone(BASE_PRO);
    pcbEdit.board.design_settings.rules.min_clearance = 0.15;
    pcbEdit.pcbnew.page_layout_descr_file = 'frames/pcb.kicad_wks';

    vfs.applyChanges('engine-sch', [{ path: 'atlas.kicad_pro', bytes: jsonBytes(schEdit) }]);
    vfs.applyChanges('engine-pcb', [{ path: 'atlas.kicad_pro', bytes: jsonBytes(pcbEdit) }]);

    const merged = readJson(vfs.getFile('atlas.kicad_pro'));
    expect((merged.schematic as Record<string, unknown>).annotate_start_num).toBe(100);
    expect((merged.schematic as Record<string, unknown>).page_layout_descr_file).toBe(
      'frames/sch.kicad_wks',
    );
    expect(
      (
        (merged.board as Record<string, Record<string, Record<string, unknown>>>).design_settings
          .rules
      ).min_clearance,
    ).toBe(0.15);
    expect((merged.pcbnew as Record<string, unknown>).page_layout_descr_file).toBe(
      'frames/pcb.kicad_wks',
    );
    expect((merged.text_variables as Record<string, unknown>).REV).toBe('1.1');
    expect(vfs.isDirty('atlas.kicad_pro')).toBe(true);
  });

  it('allows sequential re-saves by the same sourceId without self-conflict', () => {
    const vfs = new ProjectVFSImpl(
      'proj-seq',
      new Map([['atlas.kicad_pro', jsonBytes(BASE_PRO)]]),
    );

    const first = structuredClone(BASE_PRO);
    first.schematic.annotate_start_num = 10;
    vfs.applyChanges('engine-sch', [{ path: 'atlas.kicad_pro', bytes: jsonBytes(first) }]);

    const second = structuredClone(BASE_PRO);
    second.schematic.annotate_start_num = 25;
    expect(() =>
      vfs.applyChanges('engine-sch', [{ path: 'atlas.kicad_pro', bytes: jsonBytes(second) }]),
    ).not.toThrow();

    const merged = readJson(vfs.getFile('atlas.kicad_pro'));
    expect((merged.schematic as Record<string, unknown>).annotate_start_num).toBe(25);
  });

  it('throws VfsMergeConflictError when distinct sourceIds modify the same leaf key differently', () => {
    const vfs = new ProjectVFSImpl(
      'proj-conflict',
      new Map([['atlas.kicad_pro', jsonBytes(BASE_PRO)]]),
    );

    const editA = structuredClone(BASE_PRO);
    editA.text_variables.REV = '2.0';
    vfs.applyChanges('engine-sch', [{ path: 'atlas.kicad_pro', bytes: jsonBytes(editA) }]);

    const editB = structuredClone(BASE_PRO);
    editB.text_variables.REV = '3.0';

    let caught: unknown;
    try {
      vfs.applyChanges('engine-pcb', [{ path: 'atlas.kicad_pro', bytes: jsonBytes(editB) }]);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(VfsMergeConflictError);
    const conflict = caught as VfsMergeConflictError;
    expect(conflict.path).toBe('atlas.kicad_pro');
    expect(conflict.conflictingKeys).toContain('text_variables.REV');

    // Original staged change from engine-sch remains intact after atomic rollback
    const current = readJson(vfs.getFile('atlas.kicad_pro'));
    expect((current.text_variables as Record<string, unknown>).REV).toBe('2.0');
  });

  it('merges dotted .kicad_pro keys (text_variables["v1.0"] vs ["v1"], "a.b" vs {"a":{"b":1}}) without false-positive conflict', () => {
    const dottedBase = {
      ...BASE_PRO,
      text_variables: { 'v1.0': 'alpha', v1: 'beta', 'a.b': 'flat' },
    };
    const vfs = new ProjectVFSImpl(
      'proj-dotted',
      new Map([['atlas.kicad_pro', jsonBytes(dottedBase)]]),
    );

    const editA = structuredClone(dottedBase) as Record<string, unknown>;
    (editA.text_variables as Record<string, unknown>)['v1.0'] = 'alpha-2';
    (editA.text_variables as Record<string, unknown>)['a.b'] = 'flat-2';

    const editB = structuredClone(dottedBase) as Record<string, unknown>;
    (editB.text_variables as Record<string, unknown>)['v1'] = 'beta-2';
    (editB.text_variables as Record<string, unknown>)['a'] = { b: 1 };

    vfs.applyChanges('engine-sch', [{ path: 'atlas.kicad_pro', bytes: jsonBytes(editA) }]);
    expect(() =>
      vfs.applyChanges('engine-pcb', [{ path: 'atlas.kicad_pro', bytes: jsonBytes(editB) }]),
    ).not.toThrow();

    const merged = readJson(vfs.getFile('atlas.kicad_pro'));
    const tv = merged.text_variables as Record<string, unknown>;
    expect(tv['v1.0']).toBe('alpha-2');
    expect(tv['v1']).toBe('beta-2');
    expect(tv['a.b']).toBe('flat-2');
    expect(tv['a']).toEqual({ b: 1 });
  });

  it('merges identical leaf edits from distinct sourceIds idempotently', () => {
    const vfs = new ProjectVFSImpl(
      'proj-idempotent',
      new Map([['atlas.kicad_pro', jsonBytes(BASE_PRO)]]),
    );

    const editA = structuredClone(BASE_PRO);
    editA.text_variables.REV = '4.2';
    const editB = structuredClone(BASE_PRO);
    editB.text_variables.REV = '4.2';

    vfs.applyChanges('engine-sch', [{ path: 'atlas.kicad_pro', bytes: jsonBytes(editA) }]);
    expect(() =>
      vfs.applyChanges('engine-pcb', [{ path: 'atlas.kicad_pro', bytes: jsonBytes(editB) }]),
    ).not.toThrow();
    const merged = readJson(vfs.getFile('atlas.kicad_pro'));
    expect((merged.text_variables as Record<string, unknown>).REV).toBe('4.2');
  });

  it('rejects malformed JSON, non-object JSON, invalid UTF-8, and prototype pollution keys with VfsValidationError', () => {
    const vfs = new ProjectVFSImpl(
      'proj-invalid',
      new Map([['atlas.kicad_pro', jsonBytes(BASE_PRO)]]),
    );

    expect(() =>
      vfs.applyChanges('engine-sch', [{ path: 'atlas.kicad_pro', bytes: enc.encode('{invalid') }]),
    ).toThrow(VfsValidationError);

    expect(() =>
      vfs.applyChanges('engine-sch', [{ path: 'atlas.kicad_pro', bytes: enc.encode('[1, 2, 3]') }]),
    ).toThrow(VfsValidationError);

    expect(() =>
      vfs.applyChanges('engine-sch', [
        { path: 'atlas.kicad_pro', bytes: new Uint8Array([0xff, 0xfe, 0xfd]) },
      ]),
    ).toThrow(VfsValidationError);

    expect(() =>
      vfs.applyChanges('engine-sch', [
        { path: 'atlas.kicad_pro', bytes: enc.encode('{"__proto__": {"polluted": true}}') },
      ]),
    ).toThrow(VfsValidationError);

    expect(vfs.isDirty()).toBe(false);
    expect(readJson(vfs.getFile('atlas.kicad_pro'))).toEqual(BASE_PRO);
  });

  it('enforces conflict detection on non-.kicad_pro files and tracks dirty/markSaved/dispose lifecycle', () => {
    const vfs = new ProjectVFSImpl(
      'proj-nonpro',
      new Map([
        ['main.kicad_sch', enc.encode('(kicad_sch (version 20260306) (uuid "a"))')],
        ['atlas.kicad_pro', jsonBytes(BASE_PRO)],
      ]),
    );

    const events: string[][] = [];
    const unsubscribe = vfs.subscribe((paths) => events.push(paths));

    const nextSch = enc.encode('(kicad_sch (version 20260306) (uuid "a") (paper "A3"))');
    vfs.applyChanges('engine-1', [{ path: 'main.kicad_sch', bytes: nextSch }]);
    expect(vfs.isDirty()).toBe(true);
    expect(vfs.isDirty('main.kicad_sch')).toBe(true);
    expect(vfs.isDirty('atlas.kicad_pro')).toBe(false);
    expect(events).toEqual([['main.kicad_sch']]);
    expect(vfs.getPendingDeltas().map((d) => d.path)).toEqual(['main.kicad_sch']);

    // Identical bytes from another sourceId succeed idempotently
    expect(() =>
      vfs.applyChanges('engine-2', [{ path: 'main.kicad_sch', bytes: nextSch }]),
    ).not.toThrow();

    // Differing bytes from another sourceId in the same unsaved cycle throw VfsMergeConflictError
    expect(() =>
      vfs.applyChanges('engine-2', [
        { path: 'main.kicad_sch', bytes: enc.encode('(kicad_sch (version 20260306) (uuid "b"))') },
      ]),
    ).toThrow(VfsMergeConflictError);

    vfs.markSaved(['main.kicad_sch']);
    expect(vfs.isDirty()).toBe(false);
    expect(vfs.getPendingDeltas()).toEqual([]);

    // After markSaved, a different sourceId can edit the file cleanly
    expect(() =>
      vfs.applyChanges('engine-2', [
        { path: 'main.kicad_sch', bytes: enc.encode('(kicad_sch (version 20260306) (uuid "c"))') },
      ]),
    ).not.toThrow();

    unsubscribe();
    vfs.dispose();
    expect(vfs.listFiles()).toEqual([]);
    expect(() =>
      vfs.applyChanges('engine-2', [{ path: 'main.kicad_sch', bytes: nextSch }]),
    ).toThrow();
  });

  it('pushes cross-document syncFile notifications on save and disposes engines on closeProject', async () => {
    const syncCalls: Array<{ engineKind: EditorKind; path: string; bytes: Uint8Array | null }> = [];
    const disposedEngines: string[] = [];

    const services: WorkspaceServices = {
      engineFactory: (kind) => {
        const adapter = new MockEngineAdapter({ kind });
        const origSync = adapter.syncFile.bind(adapter);
        adapter.syncFile = async (path, bytes) => {
          syncCalls.push({ engineKind: kind, path, bytes });
          return origSync(path, bytes);
        };
        const origDispose = adapter.dispose.bind(adapter);
        adapter.dispose = () => {
          disposedEngines.push(adapter.id);
          origDispose();
        };
        return adapter;
      },
      workspaceProviders: [],
      libraryProviders: [],
    };

    const store = useWorkspaceStore.getState();
    store.registerServices(services);

    const snapshot: ProjectSnapshot = {
      ref: {
        providerId: 'demo',
        id: 'sync-proj',
        name: 'Sync Project',
        manifestPath: 'atlas.kicad_pro',
      },
      files: new Map([
        ['atlas.kicad_pro', jsonBytes(BASE_PRO)],
        [
          'atlas.kicad_sch',
          enc.encode(
            '(kicad_sch (version 20260306) (generator "eeschema") (uuid "root-uuid") (paper "A4") (lib_symbols))',
          ),
        ],
        [
          'atlas.kicad_pcb',
          enc.encode(
            '(kicad_pcb (version 20260206) (generator "pcbnew") (uuid "pcb-uuid") (paper "A4") (layers (0 "F.Cu" signal)))',
          ),
        ],
      ]),
    };

    const entry = await store.openProject(snapshot);
    const schDoc = entry.documents.find((d) => d.kind === 'sch')!;
    const pcbDoc = entry.documents.find((d) => d.kind === 'pcb')!;

    const schEngine = await store.openDocument(schDoc);
    const pcbEngine = await store.openDocument(pcbDoc);
    expect(schEngine).not.toBeNull();
    expect(pcbEngine).not.toBeNull();

    // Update .kicad_pro from schematic source and trigger markProjectSaved -> sibling PCB receives syncFile
    const updatedPro = structuredClone(BASE_PRO);
    updatedPro.text_variables.REV = '2.5';
    entry.vfs.applyChanges(schEngine!.id, [{ path: 'atlas.kicad_pro', bytes: jsonBytes(updatedPro) }]);
    expect(syncCalls.some((c) => c.engineKind === 'pcb' && c.path === 'atlas.kicad_pro')).toBe(true);

    syncCalls.length = 0;
    useWorkspaceStore.getState().markProjectSaved(entry.id, ['atlas.kicad_pro']);
    expect(syncCalls.some((c) => c.engineKind === 'pcb' && c.path === 'atlas.kicad_pro')).toBe(true);
    expect(syncCalls.some((c) => c.engineKind === 'sch' && c.path === 'atlas.kicad_pro')).toBe(true);

    useWorkspaceStore.getState().closeProject(entry.id);
    expect(disposedEngines).toContain(schEngine!.id);
    expect(disposedEngines).toContain(pcbEngine!.id);
  });

  it('restores tab and engine back to rootDoc.path when calling openDocument(rootDoc) after subsheet navigation', async () => {
    const store = useWorkspaceStore.getState();
    store.registerServices({
      engineFactory: (kind) => new MockEngineAdapter({ kind }),
      workspaceProviders: [],
      libraryProviders: [],
    });

    const pro = {
      ...BASE_PRO,
      schematic: {
        ...BASE_PRO.schematic,
        top_level_sheets: [{ filename: 'root.kicad_sch', name: 'Root', uuid: 'root-u' }],
      },
    };
    const rootSch = [
      '(kicad_sch (version 20260306) (generator "eeschema") (uuid "root-u") (paper "A4") (lib_symbols)',
      '  (sheet (at 20 20) (size 30 20) (uuid "sub-u")',
      '    (property "Sheetname" "Sub" (at 20 18 0))',
      '    (property "Sheetfile" "sub.kicad_sch" (at 20 42 0))',
      '    (instances (project "p" (path "/root-u" (page "2"))))',
      '  )',
      ')',
    ].join('\n');
    const subSch =
      '(kicad_sch (version 20260306) (generator "eeschema") (uuid "sub-u") (paper "A4") (lib_symbols))';

    const entry = await store.openProject({
      ref: { providerId: 'demo', id: 'nav-proj', name: 'NavProj', manifestPath: 'atlas.kicad_pro' },
      files: new Map([
        ['atlas.kicad_pro', jsonBytes(pro)],
        ['root.kicad_sch', enc.encode(rootSch)],
        ['sub.kicad_sch', enc.encode(subSch)],
      ]),
    });

    const rootDoc = entry.documents.find((d) => d.path === 'root.kicad_sch')!;
    const engine = (await useWorkspaceStore.getState().openDocument(rootDoc))!;
    const tree = await engine.getSheetTree();
    await engine.enterSheet(tree[0].children[0].instancePath);

    expect(useWorkspaceStore.getState().tabs.find((t) => t.id === rootDoc.id)?.path).toBe(
      'sub.kicad_sch',
    );

    await useWorkspaceStore.getState().openDocument(rootDoc);
    expect(useWorkspaceStore.getState().tabs.find((t) => t.id === rootDoc.id)?.path).toBe(
      'root.kicad_sch',
    );
  });

  it('keeps dirtyDocs[tab.id] and dirtyProjects[projectId] true and pushes an error notice on saveTab VfsMergeConflictError', async () => {
    const { useTaskStore } = await import('@kicad-web-gui/core');
    useTaskStore.getState().clearNotices();

    const store = useWorkspaceStore.getState();
    store.registerServices({
      engineFactory: (kind) => new MockEngineAdapter({ kind }),
      workspaceProviders: [],
      libraryProviders: [],
    });

    const entry = await store.openProject({
      ref: {
        providerId: 'demo',
        id: 'save-conflict-proj',
        name: 'SaveConflict',
        manifestPath: 'atlas.kicad_pro',
      },
      files: new Map([
        ['atlas.kicad_pro', jsonBytes(BASE_PRO)],
        [
          'atlas.kicad_sch',
          enc.encode(
            '(kicad_sch (version 20260306) (generator "eeschema") (uuid "root-uuid") (paper "A4") (lib_symbols))',
          ),
        ],
      ]),
    });

    const schDoc = entry.documents.find((d) => d.kind === 'sch')!;
    const schEngine = (await useWorkspaceStore.getState().openDocument(schDoc))!;

    // Another sourceId already wrote conflicting bytes to atlas.kicad_sch in the same unsaved cycle
    entry.vfs.applyChanges('other-session', [
      {
        path: 'atlas.kicad_sch',
        bytes: enc.encode('(kicad_sch (version 20260306) (uuid "other"))'),
      },
    ]);

    await schEngine.setProperty('title', 'Modified Title', 'document');
    await expect(useWorkspaceStore.getState().saveTab(schDoc.id)).rejects.toThrow(
      VfsMergeConflictError,
    );

    const latest = useWorkspaceStore.getState();
    expect(latest.dirtyDocs[schDoc.id]).toBe(true);
    expect(latest.dirtyProjects[entry.id]).toBe(true);
    expect(useTaskStore.getState().notices.some((n) => n.kind === 'error')).toBe(true);
  });
});
