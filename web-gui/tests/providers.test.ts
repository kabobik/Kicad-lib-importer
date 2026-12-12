import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import {
  MAX_WORKSPACE_BYTES,
  buildSheetHierarchy,
  createBudget,
  createTranslator,
  describeProject,
  extractSheetChildUuids,
  findProjectChoices,
  isExplorerVisiblePath,
  shouldIncludeProjectPath,
  validateProjectPath,
} from '@kicad-web-gui/core';
import {
  DemoProvider,
  FflateArchiveExporter,
  FileSystemAccessProvider,
  NewProjectProvider,
  SqliteDblLibraryProvider,
  StandardLibraryProvider,
  ZipAndFolderFallbackProvider,
} from '@kicad-web-gui/providers';
import {
  EdaCoreAuthError,
  EdaCoreClient,
  EdaCoreConfigError,
  EdaCorePermissionError,
  EdaCoreSnapshotError,
  EdaCoreWorkspaceProvider,
  createEdaCoreProviders,
  type FetchLike,
} from '@kicad-web-gui/providers/host-eda-core';

const enc = new TextEncoder();

function makeJsonResponse(body: unknown, init: { status?: number; redirected?: boolean } = {}): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    type: 'basic',
    redirected: Boolean(init.redirected),
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => enc.encode(JSON.stringify(body)).buffer,
  } as unknown as Response;
}

function makeRawResponse(
  bytes: Uint8Array,
  init: { status?: number; redirected?: boolean; type?: ResponseType } = {},
): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    type: init.type ?? 'basic',
    redirected: Boolean(init.redirected),
    headers: new Headers({ 'Content-Type': 'application/octet-stream' }),
    json: async () => ({}),
    text: async () => '',
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

describe('file-utils ordering and ProjectTree invariants', () => {
  it('excludes .git and ~lock.lck BEFORE validateProjectPath and budget, while preserving -backups', () => {
    // Paths with ':' or huge size inside .git or lock files must be excluded before validateProjectPath/budget
    const excludedPaths = [
      '.git/objects/pack:colon',
      'sub/.git/HEAD',
      '~main.kicad_sch.lck',
      'sub/~lock:file.lck',
    ];
    const budget = createBudget(100, 2);

    for (const rawPath of excludedPaths) {
      expect(shouldIncludeProjectPath(rawPath)).toBe(false);
      // Verify validateProjectPath would throw on ':' if order were wrong
      if (rawPath.includes(':')) {
        expect(() => validateProjectPath(rawPath)).toThrow();
      }
      // If excluded first, budget is never charged
      if (shouldIncludeProjectPath(rawPath)) {
        budget(10_000_000);
      }
    }

    // -backups are included in working copy / ZIP round-trip, but hidden from Explorer
    const backupPath = 'proj-backups/old.kicad_pro';
    expect(shouldIncludeProjectPath(backupPath)).toBe(true);
    expect(validateProjectPath(backupPath)).toBe(backupPath);
    expect(isExplorerVisiblePath(backupPath)).toBe(false);

    // Traversal and prototype pollution remain rejected at guard layer
    for (const unsafe of [
      '../secret.txt',
      'a/../b.kicad_sch',
      '/abs/path.kicad_sch',
      '__proto__/pollute',
      'constructor/evil',
      'prototype/evil',
      'bad\\slash.kicad_sch',
    ]) {
      expect(() => shouldIncludeProjectPath(unsafe)).toThrow();
      expect(() => validateProjectPath(unsafe)).toThrow();
    }

    // Budget enforcement checks
    budget(60);
    budget(40);
    expect(() => budget(1)).toThrow(/limit exceeded/i);
  });

  it('parses .kicad_pro, sym/fp-lib-table with ${KIPRJMOD} & cycles, and disambiguates colliding / sheet hierarchies', () => {
    const files = new Map<string, Uint8Array>([
      [
        'bundle/Control.kicad_pro',
        enc.encode(
          JSON.stringify({
            schematic: {
              top_level_sheets: [
                { name: 'Control', filename: 'Control.kicad_sch' },
                { name: 'IO', filename: 'logic/IO.kicad_sch' },
              ],
              page_layout_descr_file: 'frames/company.kicad_wks',
            },
          }),
        ),
      ],
      ['bundle/Control.kicad_sch', enc.encode('')],
      ['bundle/logic/IO.kicad_sch', enc.encode('')],
      ['bundle/Control.kicad_pcb', enc.encode('')],
      ['bundle/Control.kicad_dru', enc.encode('')],
      ['bundle/frames/company.kicad_wks', enc.encode('')],
      [
        'bundle/fp-lib-table',
        enc.encode(
          '(fp_lib_table (version 7) ' +
            '(lib (name "LocalParts") (type "KiCad") (uri "${KIPRJMOD}/parts/My.pretty")) ' +
            '(lib (name "Stock") (type "KiCad") (uri "${KICAD10_FOOTPRINT_DIR}/Stock.pretty")) ' +
            '(lib (name "Lost") (type "KiCad") (uri "missing.pretty") (disabled)))',
        ),
      ],
      ['bundle/parts/My.pretty/X.kicad_mod', enc.encode('')],
      [
        'bundle/sym-lib-table',
        enc.encode('(sym_lib_table (version 7) (lib (name "Team") (type "Table") (uri "tables/team")))'),
      ],
      [
        'bundle/tables/team',
        enc.encode(
          '(sym_lib_table (version 7) ' +
            '(lib (name "Parts") (type "KiCad") (uri "${KIPRJMOD}/libs/parts.kicad_sym")) ' +
            '(lib (name "Parent") (type "Table") (uri "../sym-lib-table")))',
        ),
      ],
      ['bundle/libs/parts.kicad_sym', enc.encode('')],
      ['bundle/Control-backups/Old.kicad_pro', enc.encode('{}')],
    ]);

    expect(findProjectChoices(files)).toEqual(['bundle/Control.kicad_pro']);

    const desc = describeProject(files, 'bundle/Control.kicad_pro');
    expect(desc.rootDocuments).toEqual([
      'bundle/Control.kicad_sch',
      'bundle/logic/IO.kicad_sch',
      'bundle/Control.kicad_pcb',
    ]);
    expect(desc.settingsFiles).toEqual([
      'bundle/Control.kicad_pro',
      'bundle/Control.kicad_dru',
      'bundle/frames/company.kicad_wks',
    ]);

    const symTable = desc.libraryTables.find((t) => t.kind === 'sym')!;
    const [partsEntry, parentCycleEntry] = symTable.entries[0].entries!;
    expect(partsEntry.localPath).toBe('bundle/libs/parts.kicad_sym');
    expect(partsEntry.status).toBe('');
    expect(parentCycleEntry.status).toBe('cycle');
    expect(parentCycleEntry.entries).toBeUndefined();

    const fpTable = desc.libraryTables.find((t) => t.kind === 'fp')!;
    const [localFp, externalFp, missingFp] = fpTable.entries;
    expect(localFp.members).toEqual(['bundle/parts/My.pretty/X.kicad_mod']);
    expect(externalFp.status).toBe('external');
    expect(missingFp.disabled).toBe(true);
    expect(missingFp.status).toBe('missing');

    // Sheet hierarchy UUID disambiguation when root paths collide at '/'
    const idsForFile = (file: string): Set<string> =>
      extractSheetChildUuids(
        enc.encode(
          `(kicad_sch (uuid root) (text "(sheet (uuid ignore))") (sheet (at 0 0) (uuid "${
            file === 'root-a' ? 'a' : 'b'
          }") (property "Sheetfile" "nested/same.kicad_sch")))`,
        ),
      );
    expect([...idsForFile('root-a')]).toEqual(['a']);

    const forest = buildSheetHierarchy(
      [
        { file: 'root-a', depth: 0, path: '/', parent: '', page: '1' },
        { file: 'root-b', depth: 0, path: '/', parent: '', page: '2' },
        { file: 'nested/same.kicad_sch', depth: 1, path: '/b/', parent: '/', page: '3' },
        { file: 'nested/same.kicad_sch', depth: 1, path: '/a/', parent: '/', page: '4' },
        { file: 'below.kicad_sch', depth: 2, path: '/a/c/', parent: '/a/', page: '5' },
      ],
      idsForFile,
    );
    expect(forest.unresolved).toEqual([]);
    expect(forest.roots[0].children[0].path).toBe('/a/');
    expect(forest.roots[0].children[0].children[0].file).toBe('below.kicad_sch');
    expect(forest.roots[1].children[0].path).toBe('/b/');
  });
});

describe('Standalone workspace and library providers', () => {
  it('creates valid starter projects with NewProjectProvider and loads built-in demos with DemoProvider', async () => {
    const newProvider = new NewProjectProvider();
    const created = newProvider.createProjectSnapshot('Sensor Node');
    expect(created.ref.manifestPath).toBe('Sensor-Node.kicad_pro');
    expect(created.files.has('Sensor-Node.kicad_sch')).toBe(true);
    expect(created.files.has('Sensor-Node.kicad_pcb')).toBe(true);

    const demoProvider = new DemoProvider();
    const summaries = await demoProvider.listProjects();
    expect(summaries.map((s) => s.id)).toEqual(['atlas-control', 'complex-hierarchy']);

    const atlas = await demoProvider.openProject({
      providerId: 'demo',
      id: 'atlas-control',
      name: 'Atlas Control',
    });
    expect(atlas.files.has('atlas-control.kicad_pro')).toBe(true);
    expect(atlas.files.has('control.kicad_sch')).toBe(true);
    expect(atlas.files.has('power.kicad_sch')).toBe(true);
    expect(atlas.files.has('atlas.kicad_pcb')).toBe(true);

    const complex = await demoProvider.openProject({
      providerId: 'demo',
      id: 'complex-hierarchy',
      name: 'Complex Hierarchy',
    });
    expect(complex.files.has('ampli_ht.kicad_sch')).toBe(true);
  });

  it('excludes .git/: and ~lock.lck from external ZIPs via zipSync and round-trips -backups via FflateArchiveExporter', async () => {
    const exporter = new FflateArchiveExporter();
    const provider = new ZipAndFolderFallbackProvider();

    // Build an external raw ZIP containing .git/config:bad, ~lock.lck, and -backups/preserved.zip
    const rawZipEntries: Record<string, Uint8Array> = Object.create(null);
    rawZipEntries['proj.kicad_pro'] = enc.encode('{"meta":{"version":3}}');
    rawZipEntries['proj.kicad_sch'] = enc.encode('(kicad_sch (version 20260306) (uuid "1"))');
    rawZipEntries['proj-backups/preserved.zip'] = enc.encode('preserved-backup-data');
    rawZipEntries['.git/config:bad'] = enc.encode('ignored-git');
    rawZipEntries['~lock.lck'] = enc.encode('ignored-lock');
    const rawZipBytes = zipSync(rawZipEntries, { level: 3 });

    const extracted = provider.unzipProjectBytes(rawZipBytes);
    expect(extracted.has('proj.kicad_pro')).toBe(true);
    expect(extracted.has('proj.kicad_sch')).toBe(true);
    expect(extracted.get('proj-backups/preserved.zip')).toEqual(enc.encode('preserved-backup-data'));
    expect(extracted.has('.git/config:bad')).toBe(false);
    expect(extracted.has('~lock.lck')).toBe(false);

    // Round-trip the cleaned snapshot through FflateArchiveExporter preserving -backups/preserved.zip
    const exportedZipBytes = exporter.exportZip(extracted);
    const reExtracted = provider.unzipProjectBytes(exportedZipBytes);
    expect(reExtracted.get('proj-backups/preserved.zip')).toEqual(enc.encode('preserved-backup-data'));
    expect(reExtracted.has('proj.kicad_pro')).toBe(true);

    // Also verify openFromFiles with File-like ZIP wrapper
    const fakeZipFile = {
      name: 'bundle.zip',
      size: exportedZipBytes.byteLength,
      arrayBuffer: async () =>
        exportedZipBytes.buffer.slice(
          exportedZipBytes.byteOffset,
          exportedZipBytes.byteOffset + exportedZipBytes.byteLength,
        ),
    } as unknown as File;
    const snap = await provider.openFromFiles(fakeZipFile);
    expect(snap.ref.manifestPath).toBe('proj.kicad_pro');
    expect(snap.files.has('proj-backups/preserved.zip')).toBe(true);
  });

  it('returns ref.manifestPath === undefined for multi-.kicad_pro archives so ProjectChoiceDialog triggers', async () => {
    const provider = new ZipAndFolderFallbackProvider();
    const multiZipEntries: Record<string, Uint8Array> = Object.create(null);
    multiZipEntries['alpha/alpha.kicad_pro'] = enc.encode('{}');
    multiZipEntries['beta/beta.kicad_pro'] = enc.encode('{}');
    const multiZipBytes = zipSync(multiZipEntries, { level: 3 });

    const fakeZipFile = {
      name: 'multi.zip',
      size: multiZipBytes.byteLength,
      arrayBuffer: async () =>
        multiZipBytes.buffer.slice(
          multiZipBytes.byteOffset,
          multiZipBytes.byteOffset + multiZipBytes.byteLength,
        ),
    } as unknown as File;
    const snap = await provider.openFromFiles(fakeZipFile);
    expect(snap.ref.manifestPath).toBeUndefined();
    expect(findProjectChoices(snap.files)).toEqual([
      'alpha/alpha.kicad_pro',
      'beta/beta.kicad_pro',
    ]);
  });

  it('resolves every WorkspaceProvider.labelKey directly in en.json and ru.json', () => {
    const tEn = createTranslator('en');
    const tRu = createTranslator('ru');
    const client = new EdaCoreClient({
      catalog: '/kicad/api/workspaces',
      files: '/kicad/api/workspaces/0/files',
      raw: '/kicad/api/files/0/raw',
    });

    const providers = [
      new FileSystemAccessProvider(),
      new ZipAndFolderFallbackProvider(),
      new NewProjectProvider(),
      new DemoProvider(),
      new EdaCoreWorkspaceProvider(client),
    ];

    for (const p of providers) {
      const enLabel = tEn(p.labelKey);
      const ruLabel = tRu(p.labelKey);
      expect(enLabel).not.toBe(p.labelKey);
      expect(ruLabel).not.toBe(p.labelKey);
      expect(enLabel.trim().length).toBeGreaterThan(0);
      expect(ruLabel.trim().length).toBeGreaterThan(0);
    }
  });

  it('supports FileSystemAccessProvider openFromPicker, shouldIncludeProjectPath order, and saveProject in place', async () => {
    const provider = new FileSystemAccessProvider();
    expect(provider.capabilities.canSaveInPlace).toBe(false);

    const writtenFiles = new Map<string, Uint8Array>();
    const makeFileEntry = (name: string, content: string) => ({
      kind: 'file' as const,
      name,
      getFile: async () =>
        ({
          name,
          size: enc.encode(content).byteLength,
          arrayBuffer: async () => enc.encode(content).buffer,
        }) as File,
      createWritable: async () => {
        const chunks: Uint8Array[] = [];
        return {
          write: async (data: Uint8Array | ArrayBuffer) => {
            chunks.push(data instanceof Uint8Array ? data : new Uint8Array(data));
          },
          close: async () => {
            const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
              merged.set(c, offset);
              offset += c.byteLength;
            }
            writtenFiles.set(name, merged);
          },
        };
      },
    });

    const proEntry = makeFileEntry('board.kicad_pro', '{"meta":{"version":3}}');
    const gitSubdir = {
      kind: 'directory' as const,
      name: '.git',
      entries: async function* () {
        yield ['bad:file', makeFileEntry('bad:file', 'ignore')];
      },
    };
    const rootDirHandle = {
      kind: 'directory' as const,
      name: 'BoardProject',
      entries: async function* () {
        yield ['.git', gitSubdir];
        yield ['~board.lck', makeFileEntry('~board.lck', 'lock')];
        yield ['board.kicad_pro', proEntry];
      },
      getDirectoryHandle: async () => rootDirHandle,
      getFileHandle: async (name: string) => (name === 'board.kicad_pro' ? proEntry : makeFileEntry(name, '')),
      removeEntry: async () => {},
      queryPermission: async () => 'granted' as const,
    };

    const g = globalThis as unknown as { window?: Record<string, unknown> };
    const prevWindow = g.window;
    g.window = { showDirectoryPicker: async () => rootDirHandle };
    try {
      expect(provider.capabilities.canSaveInPlace).toBe(true);
      const snap = await provider.openFromPicker();
      expect(snap.ref.manifestPath).toBe('board.kicad_pro');
      expect(snap.files.has('board.kicad_pro')).toBe(true);
      expect(snap.files.has('~board.lck')).toBe(false);

      const updated = enc.encode('{"meta":{"version":4}}');
      await provider.saveProject(snap.ref, [{ path: 'board.kicad_pro', bytes: updated }], snap.files);
      expect(writtenFiles.get('board.kicad_pro')).toEqual(updated);
      provider.releaseHandle(snap.ref.id);
    } finally {
      if (prevWindow === undefined) {
        delete g.window;
      } else {
        g.window = prevWindow;
      }
    }
  });

  it('queries StandardLibraryProvider and SqliteDblLibraryProvider with fields, previews, and payload resolution', async () => {
    const std = new StandardLibraryProvider(
      () =>
        new Map([
          [
            'MCU.kicad_sym',
            enc.encode('(kicad_symbol_lib (symbol "CustomChip" (property "Reference" "U")))'),
          ],
        ]),
    );
    const stdFields = await std.listFields();
    expect(stdFields.length).toBeGreaterThan(3);
    const stdRes = await std.query({ search: 'CustomChip' });
    expect(stdRes.some((r) => r.name === 'CustomChip')).toBe(true);
    const stdPreview = await std.getPreview('Device:R');
    expect(stdPreview.symbolSvg).toContain('<svg');
    expect(stdPreview.footprintSvg).toContain('<svg');
    const stdPayload = await std.resolvePayload('Device:R');
    expect(stdPayload.symbolData).toContain('(symbol');

    const dbl = new SqliteDblLibraryProvider({
      name: 'TestDbl',
      libraries: [
        {
          name: 'Diodes',
          fields: [{ column: 'Manufacturer', name: 'Manufacturer', visible_in_chooser: true }],
        },
      ],
    });
    const dblFields = await dbl.listFields();
    expect(dblFields.some((f) => f.id === 'Manufacturer')).toBe(true);
    expect(dblFields.some((f) => f.id === 'код_компонента')).toBe(true);

    const schottky = await dbl.query({ search: 'MBRD835LG' });
    expect(schottky).toHaveLength(1);
    expect(schottky[0].id).toBe('LibSql:MBRD835LG');

    const preview = await dbl.getPreview('LibSql:MBRD835LG');
    expect(preview.symbolSvg).toContain('<svg');
    expect(preview.footprintSvg).toContain('<svg');

    const payload = await dbl.resolvePayload('LibSql:MBRD835LG');
    expect(payload.footprintLibId).toContain('TO-252');
    expect(payload.symbolData).toContain('D_Schottky');
  });
});

describe('host-eda-core client & workspace provider', () => {
  const baseConfig = {
    catalog: '/kicad/api/workspaces',
    files: '/kicad/api/workspaces/0/files',
    raw: '/kicad/api/files/0/raw',
    viewer: '/kicad/workspaces/0/viewer',
  };

  it('rejects cross-origin and protocol-relative // paths', () => {
    expect(() =>
      new EdaCoreClient({ ...baseConfig, files: '//elsewhere.example/files' }),
    ).toThrow(EdaCoreConfigError);
    expect(() =>
      new EdaCoreClient({ ...baseConfig, raw: 'https://evil.example/api/0/raw' }),
    ).toThrow(EdaCoreConfigError);
    expect(createEdaCoreProviders({})).toBeNull();
  });

  it('uses a bounded parallel fetch pool (concurrency <= 6), defers lazy 3D models, and reads lazy files on demand', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchedUrls: string[] = [];

    const eagerEntries = Array.from({ length: 14 }, (_, i) => ({
      id: 100 + i,
      source_id: 11,
      snapshot_id: 7,
      relative_path: `sheets/s${i}.kicad_sch`,
      entry_type: 'schematic',
      size_bytes: 5,
      viewer: {},
    }));
    const modelEntry = {
      id: 200,
      source_id: 11,
      snapshot_id: 7,
      relative_path: '3d/enclosure.step',
      entry_type: 'model',
      size_bytes: 9,
      viewer: {},
    };

    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      fetchedUrls.push(url);
      expect(init?.credentials).toBe('same-origin');
      expect(init?.cache).toBe('no-store');
      expect(init?.redirect).toBe('manual');

      if (url === '/kicad/api/workspaces/11/files') {
        return makeJsonResponse({
          source: { id: 11, name: 'ParallelProj' },
          latest_snapshot: { id: 7 },
          files: [...eagerEntries, modelEntry],
        });
      }

      if (url.includes('/raw?remote_snapshot=7')) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        if (url.includes('/200/')) {
          return makeRawResponse(enc.encode('STEP-DATA'));
        }
        return makeRawResponse(enc.encode('SCHEM'));
      }

      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EdaCoreClient(baseConfig, { fetchImpl });
    const provider = new EdaCoreWorkspaceProvider(client);
    const snapshot = await provider.openProject({
      providerId: 'eda-core',
      id: 'eda-11',
      name: 'ParallelProj',
    });

    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(6);
    expect(snapshot.files.size).toBe(14);
    expect(snapshot.lazyFiles).toEqual(['3d/enclosure.step']);
    expect(fetchedUrls.some((u) => u.includes('/200/'))).toBe(false);

    // Lazy file fetched only on demand
    const lazyBytes = await provider.readLazyFile(snapshot.ref, '3d/enclosure.step');
    expect(lazyBytes).toEqual(enc.encode('STEP-DATA'));
    expect(fetchedUrls.some((u) => u.includes('/200/raw?remote_snapshot=7'))).toBe(true);
  });

  it('aborts sibling pool workers via AbortController on first fetch error', async () => {
    const abortSignals: AbortSignal[] = [];

    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      if (url === '/kicad/api/workspaces/11/files') {
        return makeJsonResponse({
          source: { id: 11, name: 'AbortProj' },
          latest_snapshot: { id: 7 },
          files: Array.from({ length: 8 }, (_, i) => ({
            id: 10 + i,
            source_id: 11,
            snapshot_id: 7,
            relative_path: `s${i}.kicad_sch`,
            entry_type: 'schematic',
            size_bytes: 3,
            viewer: {},
          })),
        });
      }
      if (url.includes('/10/raw?')) {
        return makeRawResponse(new Uint8Array(), { status: 403 });
      }
      if (init?.signal) {
        abortSignals.push(init.signal);
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    };

    const client = new EdaCoreClient(baseConfig, { fetchImpl });
    await expect(client.readProject(11)).rejects.toThrow(EdaCorePermissionError);
    expect(abortSignals.length).toBeGreaterThan(0);
    expect(abortSignals.every((s) => s.aborted)).toBe(true);
  });

  it('handles 401, 302, redirected, opaqueredirect, and 403 in BOTH JSON readJson and raw fetchRaw reads', async () => {
    const authModes: Array<{ status?: number; redirected?: boolean; type?: ResponseType }> = [
      { status: 401 },
      { status: 302 },
      { status: 200, redirected: true },
      { status: 0, type: 'opaqueredirect' },
    ];

    for (const mode of authModes) {
      const jsonFailClient = new EdaCoreClient(baseConfig, {
        fetchImpl: async () => makeRawResponse(new Uint8Array(), mode),
      });
      await expect(jsonFailClient.catalog()).rejects.toThrow(EdaCoreAuthError);

      const rawFailClient = new EdaCoreClient(baseConfig, {
        fetchImpl: async (input) => {
          const url = String(input);
          if (url === '/kicad/api/workspaces/11/files') {
            return makeJsonResponse({
              source: { id: 11 },
              latest_snapshot: { id: 7 },
              files: [
                {
                  id: 9,
                  source_id: 11,
                  snapshot_id: 7,
                  relative_path: 'main.kicad_sch',
                  size_bytes: 2,
                  viewer: {},
                },
              ],
            });
          }
          return makeRawResponse(new Uint8Array(), mode);
        },
      });
      await expect(rawFailClient.readProject(11)).rejects.toThrow(EdaCoreAuthError);
    }

    const forbiddenJson = new EdaCoreClient(baseConfig, {
      fetchImpl: async () => makeRawResponse(new Uint8Array(), { status: 403 }),
    });
    await expect(forbiddenJson.index(11)).rejects.toThrow(EdaCorePermissionError);

    const forbiddenRaw = new EdaCoreClient(baseConfig, {
      fetchImpl: async (input) => {
        if (String(input) === '/kicad/api/workspaces/11/files') {
          return makeJsonResponse({
            source: { id: 11 },
            latest_snapshot: { id: 7 },
            files: [
              {
                id: 9,
                source_id: 11,
                snapshot_id: 7,
                relative_path: 'main.kicad_sch',
                size_bytes: 2,
                viewer: {},
              },
            ],
          });
        }
        return makeRawResponse(new Uint8Array(), { status: 403 });
      },
    });
    await expect(forbiddenRaw.readProject(11)).rejects.toThrow(EdaCorePermissionError);
  });

  it('enforces missing viewer check before /raw?, exact snapshot_id/source_id, and size_bytes checks', async () => {
    let rawRequests = 0;

    // Missing viewer on essential schematic fails BEFORE any /raw? fetch
    const missingViewerClient = new EdaCoreClient(baseConfig, {
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/raw?')) rawRequests += 1;
        return makeJsonResponse({
          source: { id: 11 },
          latest_snapshot: { id: 7 },
          files: [
            {
              id: 9,
              source_id: 11,
              snapshot_id: 7,
              relative_path: 'main.kicad_sch',
              entry_type: 'schematic',
              viewer: {},
            },
            {
              id: 10,
              source_id: 11,
              snapshot_id: 7,
              relative_path: 'child.kicad_sch',
              entry_type: 'schematic',
              viewer: null,
            },
          ],
        });
      },
    });
    await expect(missingViewerClient.readProject(11)).rejects.toThrow(EdaCoreSnapshotError);
    expect(rawRequests).toBe(0);

    // Mismatched snapshot_id or source_id rejects before /raw?
    const staleSnapshotClient = new EdaCoreClient(baseConfig, {
      fetchImpl: async (input) => {
        if (String(input).includes('/raw?')) rawRequests += 1;
        return makeJsonResponse({
          source: { id: 11 },
          latest_snapshot: { id: 7 },
          files: [
            {
              id: 9,
              source_id: 11,
              snapshot_id: 8,
              relative_path: 'main.kicad_sch',
              size_bytes: 2,
              viewer: {},
            },
          ],
        });
      },
    });
    await expect(staleSnapshotClient.readProject(11)).rejects.toThrow(EdaCoreSnapshotError);
    expect(rawRequests).toBe(0);

    // size_bytes mismatch rejects after fetch
    const sizeMismatchClient = new EdaCoreClient(baseConfig, {
      fetchImpl: async (input) => {
        if (String(input) === '/kicad/api/workspaces/11/files') {
          return makeJsonResponse({
            source: { id: 11 },
            latest_snapshot: { id: 7 },
            files: [
              {
                id: 9,
                source_id: 11,
                snapshot_id: 7,
                relative_path: 'main.kicad_sch',
                size_bytes: 100,
                viewer: {},
              },
            ],
          });
        }
        return makeRawResponse(enc.encode('short'));
      },
    });
    await expect(sizeMismatchClient.readProject(11)).rejects.toThrow(EdaCoreSnapshotError);

    expect(MAX_WORKSPACE_BYTES).toBe(128 * 1024 * 1024);
  });
});
