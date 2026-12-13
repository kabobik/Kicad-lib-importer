import { zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultUserProfile,
  extractLibSymbolsFromKiCadSch,
  normalizeUserProfile,
  parseKiCadLegacyLib,
  renderSymbolSvgPreview,
} from '@kicad-web-gui/core';
import {
  BaseLibraryProvider,
  BaseLibraryRegistry,
  IndexedDbLibraryCache,
  StandardLibraryProvider,
  extractDatabaseFilename,
  fetchHttpLibraryCatalog,
  loadSqlJs,
  parseKicadHttplibConfig,
  quoteSqlIdent,
  validateHttpLibraryUrl,
  type FsLibFileLike,
} from '@kicad-web-gui/providers';

const enc = new TextEncoder();

function makeTextFile(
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
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
  };
}

function makeBinaryFile(
  name: string,
  bytes: Uint8Array,
  webkitRelativePath?: string,
): FsLibFileLike {
  return {
    name,
    size: bytes.byteLength,
    ...(webkitRelativePath ? { webkitRelativePath } : {}),
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
  };
}

const SAMPLE_LEGACY_LIB = [
  'EESchema-LIBRARY Version 2.4',
  '#encoding utf-8',
  '#',
  '# NegChip',
  '#',
  'DEF ~NegChip U 0 40 N N 1 F N',
  'F0 "U" 0 150 50 H V C CNN',
  'F1 "NegChip" 0 -150 50 H V C CNN',
  'F2 "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" 0 0 50 H I C CNN',
  'F3 "https://example.com/negchip.pdf" 0 0 50 H I C CNN',
  'F4 "AcmeSemi" 0 0 50 H I C CNN "Manufacturer"',
  'F5 "NC-100" 0 0 50 H I C CNN "MPN"',
  '$FPLIST',
  ' SOIC*8*',
  ' DIP*8*',
  '$ENDFPLIST',
  'ALIAS NegChip_A NegChip_B',
  'DRAW',
  'S -200 150 200 -150 0 1 10 f',
  'P 3 0 1 10 -100 50 0 100 100 50 F',
  'C 0 0 50 0 1 10 N',
  'A 0 0 100 0 900 0 1 10 N',
  'X IN1 1 -300 100 100 R 50 50 1 1 I',
  'X OUT 2 300 0 100 L 50 50 1 1 O',
  'X NC 3 0 -200 100 U 50 50 1 1 P N',
  'X VCC 4 0 250 100 D 50 50 1 1 W',
  'ENDDRAW',
  'ENDDEF',
  '#',
  '#End Library',
].join('\n');

const SAMPLE_ZIP_SYM = `(kicad_symbol_lib
  (version 20241209)
  (generator "kicad_symbol_editor")
  (symbol "ZipOp"
    (property "Reference" "U" (at 0 2.54 0))
    (property "Value" "ZipOp" (at 0 -2.54 0))
    (property "Footprint" "ZipFP:ZipSMD" (at 0 0 0))
    (symbol "ZipOp_0_1"
      (rectangle (start -2.54 2.54) (end 2.54 -2.54) (stroke (width 0.254) (type default)) (fill (type background)))
    )
    (symbol "ZipOp_1_1"
      (pin input line (at -5.08 0 0) (length 2.54) (name "IN" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
    )
  )
)`;

const SAMPLE_ZIP_MOD = `(footprint "ZipSMD"
  (version 20240108)
  (generator "pcbnew")
  (layer "F.Cu")
  (descr "ZIP test SMD footprint")
  (attr smd)
  (fp_rect (start -1.5 -0.8) (end 1.5 0.8) (stroke (width 0.1) (type solid)) (layer "F.CrtYd"))
  (pad "1" smd rect (at -0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "2" smd rect (at 0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask"))
)`;

async function buildSampleSqliteBytes(): Promise<Uint8Array> {
  const SQL = await loadSqlJs();
  const db = new SQL.Database();
  try {
    db.run(`
      CREATE TABLE resistors (
        id TEXT PRIMARY KEY,
        value TEXT,
        symbol TEXT,
        footprint TEXT,
        mpn TEXT,
        tolerance TEXT,
        description TEXT
      );
      INSERT INTO resistors (id, value, symbol, footprint, mpn, tolerance, description) VALUES
        ('RES-10K-0603', '10k', 'Device:R', 'Resistor_SMD:R_0603_1608Metric', 'RC0603FR-0710KL', '1%', '10k 0603 thick film resistor'),
        ('RES-4K7-0603', '4.7k', 'Device:R', 'Resistor_SMD:R_0603_1608Metric', 'RC0603FR-074K7L', '1%', '4.7k 0603 thick film resistor');

      CREATE TABLE capacitors (
        part_number TEXT PRIMARY KEY,
        value TEXT,
        symbol TEXT,
        footprint TEXT,
        voltage TEXT,
        description TEXT
      );
      INSERT INTO capacitors (part_number, value, symbol, footprint, voltage, description) VALUES
        ('CAP-100N-0603', '100nF', 'Device:C', 'Capacitor_SMD:C_0603_1608Metric', '50V', '100nF X7R MLCC');
    `);
    return db.export();
  } finally {
    db.close();
  }
}

describe('Stage 2C: All Library Formats, Real SQLite (sql.js), HTTP v1, ZIP, Legacy .lib & Embedded Schematics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // ==========================================================================
  // 1. Legacy KiCad 5 .lib parser + SVG preview + BaseLibraryRegistry
  // ==========================================================================
  describe('1. Legacy KiCad 5 .lib (parseKiCadLegacyLib)', () => {
    it('parses DEF, F0..F5, $FPLIST, ALIAS inheritance, and DRAW primitives (X/S/P/C/A) with mil-to-mm conversion', async () => {
      const parsed = parseKiCadLegacyLib(SAMPLE_LEGACY_LIB, 'LegacyAnalog');
      expect(parsed).toHaveLength(3); // NegChip + NegChip_A + NegChip_B

      const base = parsed[0]!;
      expect(base.name).toBe('NegChip');
      expect(base.extendsName).toBeUndefined();
      expect(base.refPrefix).toBe('U');
      expect(base.properties).toMatchObject({
        Reference: 'U',
        Value: 'NegChip',
        Footprint: 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm',
        Datasheet: 'https://example.com/negchip.pdf',
        Manufacturer: 'AcmeSemi',
        MPN: 'NC-100',
        ki_fp_filters: 'SOIC*8* DIP*8*',
      });

      // Verify mil -> mm conversion (300 mil = 7.62 mm, 200 mil = 5.08 mm, 150 mil = 3.81 mm, 100 mil = 2.54 mm)
      expect(base.rawBlock).toContain('(pin_numbers hide)');
      expect(base.rawBlock).toContain('(pin_names (offset 1.016) hide)');
      expect(base.rawBlock).toContain('(rectangle (start -5.08 3.81) (end 5.08 -3.81)');
      expect(base.rawBlock).toContain('(polyline (pts (xy -2.54 1.27) (xy 0 2.54) (xy 2.54 1.27))');
      expect(base.rawBlock).toContain('(circle (center 0 0) (radius 1.27)');
      expect(base.rawBlock).toContain('(arc (start 2.54 0)');
      expect(base.rawBlock).toContain('(pin input line (at -7.62 2.54 0) (length 2.54)');
      expect(base.rawBlock).toContain('(pin output line (at 7.62 0 180) (length 2.54)');
      expect(base.rawBlock).toContain('(pin passive line (at 0 -5.08 90) (length 2.54) hide');
      expect(base.rawBlock).toContain('(pin power_in line (at 0 6.35 270) (length 2.54)');

      // Verify valid KiCad 10 S-expr wrapper & SVG rendering
      expect(base.wrappedLibSexpr).toContain('(kicad_symbol_lib');
      expect(base.wrappedLibSexpr).toContain('(version 20251024)');
      const baseSvg = renderSymbolSvgPreview(base.wrappedLibSexpr);
      expect(baseSvg).not.toBeNull();
      expect(baseSvg!).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
      expect(baseSvg!).toContain('<rect');
      expect(baseSvg!).toContain('<polygon');
      expect(baseSvg!).toContain('<circle');
      expect(baseSvg!).toContain('<path');
      expect(baseSvg!).toContain('7.62');
      // Hidden pin NC omitted, pin numbers/names hidden by DEF N N
      expect(baseSvg!).not.toContain('>NC<');
      expect(baseSvg!).not.toContain('>IN1<');

      // ALIAS inheritance
      const aliasA = parsed[1]!;
      expect(aliasA.name).toBe('NegChip_A');
      expect(aliasA.extendsName).toBe('NegChip');
      expect(aliasA.properties.Value).toBe('NegChip_A');
      expect(aliasA.properties.Manufacturer).toBe('AcmeSemi');
      expect(aliasA.wrappedLibSexpr).toContain('(extends "NegChip")');
      const aliasSvg = renderSymbolSvgPreview(aliasA.wrappedLibSexpr);
      expect(aliasSvg).not.toBeNull();
      expect(aliasSvg!).toContain('<rect');

      // Integration with BaseLibraryRegistry
      const registry = new BaseLibraryRegistry({ cache: new IndexedDbLibraryCache() });
      const added = await registry.addFilesFromInput([makeTextFile('Legacy.lib', SAMPLE_LEGACY_LIB)]);
      expect(added).toHaveLength(1);
      expect(added[0]!.kind).toBe('kicad_lib');
      expect(added[0]!.format).toBe('kicad_lib');
      expect(added[0]!.itemCount).toBe(3);
      expect(await registry.resolveSymbolSexpr('Legacy:NegChip_B')).toContain('(extends "NegChip")');
    });
  });

  // ==========================================================================
  // 2. ZIP archives (fflate.zipSync)
  // ==========================================================================
  describe('2. ZIP archive multi-format import & traversal rejection', () => {
    it('extracts .kicad_sym, .lib, .pretty/*.kicad_mod, .kicad_dbl+.sqlite, .kicad_httplib while skipping junk & non-library files', async () => {
      const sqliteBytes = await buildSampleSqliteBytes();
      const dblJson = JSON.stringify({
        name: 'ZipSQL',
        description: 'SQLite inside ZIP',
        source: { connection_string: 'Driver=SQLite3;Database=zip_parts.sqlite' },
        libraries: [
          {
            name: 'ZipResistors',
            table: 'resistors',
            key: 'id',
            symbols: 'symbol',
            footprints: 'footprint',
            fields: [
              { column: 'mpn', name: 'MPN' },
              { column: 'tolerance', name: 'Tolerance' },
            ],
            properties: { description: 'description' },
          },
        ],
      });
      const httplibJson = JSON.stringify({
        name: 'ZipHTTP',
        source: { root_url: 'https://zip-parts.example.test', token: 'zip-tok' },
      });

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === 'https://zip-parts.example.test/v1/') {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  parts: [
                    {
                      id: 'zh1',
                      name: 'ZIP_HTTP_PART',
                      symbolIdStr: 'ZipSym:ZipOp',
                      footprint: 'ZipFP:ZipSMD',
                    },
                  ],
                }),
            } as Response;
          }
          return { ok: false, status: 404, text: async () => '' } as Response;
        }),
      );

      const entries: Record<string, Uint8Array> = Object.create(null);
      entries['pack/ZipSym.kicad_sym'] = enc.encode(SAMPLE_ZIP_SYM);
      entries['pack/ZipLegacy.lib'] = enc.encode(SAMPLE_LEGACY_LIB);
      entries['pack/ZipFP.pretty/ZipSMD.kicad_mod'] = enc.encode(SAMPLE_ZIP_MOD);
      entries['pack/db/ZipParts.kicad_dbl'] = enc.encode(dblJson);
      entries['pack/db/zip_parts.sqlite'] = sqliteBytes;
      entries['pack/http/ZipHttp.kicad_httplib'] = enc.encode(httplibJson);
      entries['__MACOSX/pack/._ZipSym.kicad_sym'] = enc.encode('appledouble');
      entries['.git/config'] = enc.encode('[core]');
      entries['pack/3d/enclosure.step'] = enc.encode('ISO-10303-21;');
      entries['pack/README.md'] = enc.encode('# Readme');
      const zipBytes = zipSync(entries, { level: 3 });

      const registry = new BaseLibraryRegistry({ cache: new IndexedDbLibraryCache() });
      const added = await registry.addFilesFromInput([makeBinaryFile('kicad-bundle.zip', zipBytes)]);

      expect(added.map((s) => s.kind)).toEqual(
        expect.arrayContaining(['kicad_sym', 'kicad_lib', 'kicad_pretty', 'sqlite_dbl', 'http']),
      );
      expect(added.every((s) => s.status === 'ready')).toBe(true);

      const summary = registry.getLastImportSummary();
      expect(summary).not.toBeNull();
      expect(summary!.skippedFiles).toEqual(
        expect.arrayContaining(['pack/3d/enclosure.step', 'pack/README.md']),
      );

      expect(await registry.resolveSymbolSexpr('ZipSym:ZipOp')).toContain('ZipOp_0_1');
      expect(await registry.resolveSymbolSexpr('ZipLegacy:NegChip')).toContain('NegChip');
      expect(await registry.resolveFootprintSexpr('ZipFP:ZipSMD')).toContain('ZipSMD');

      const provider = new BaseLibraryProvider(registry, new StandardLibraryProvider());
      const sqlParts = await provider.query({ search: 'RC0603FR-0710KL' });
      expect(sqlParts).toHaveLength(1);
      expect(sqlParts[0]!.fields.Tolerance).toBe('1%');
    });

    it('rejects ZIP archives containing .. path traversal entries', async () => {
      const evilEntries: Record<string, Uint8Array> = Object.create(null);
      evilEntries['../evil.kicad_sym'] = enc.encode(SAMPLE_ZIP_SYM);
      const evilZip = zipSync(evilEntries, { level: 1 });

      const registry = new BaseLibraryRegistry({ cache: new IndexedDbLibraryCache() });
      await expect(
        registry.addFilesFromInput([makeBinaryFile('evil.zip', evilZip)]),
      ).rejects.toThrow(/Unsafe archive entry path/i);
    });
  });

  // ==========================================================================
  // 3. Real sql.js SQLite (.kicad_dbl + .sqlite and standalone .sqlite)
  // ==========================================================================
  describe('3. Real sql.js SQLite DBL & auto-discovery + priority resolution', () => {
    it('validates extractDatabaseFilename and quoteSqlIdent helpers', () => {
      expect(extractDatabaseFilename('Driver=SQLite3;Database=C:\\libs\\parts.sqlite')).toBe(
        'parts.sqlite',
      );
      expect(extractDatabaseFilename('Data Source="./db/company.db";Version=3')).toBe('company.db');
      expect(extractDatabaseFilename('catalog.sqlite3')).toBe('catalog.sqlite3');
      expect(extractDatabaseFilename('')).toBeNull();
      expect(
        extractDatabaseFilename(
          'Driver={PostgreSQL Unicode};Server=db.example.internal;Port=54320;Database=altium_components;Uid=kicad_ro;Pwd=Secret!;',
        ),
      ).toBeNull();
      expect(
        extractDatabaseFilename(
          'Driver={MySQL ODBC 8.0 Unicode Driver};Server=mysql.internal;Port=3306;Database=parts;',
        ),
      ).toBeNull();
      expect(
        extractDatabaseFilename('Driver={ODBC Driver 18 for SQL Server};Server=mssql.internal;Database=parts;'),
      ).toBeNull();

      expect(quoteSqlIdent('resistors')).toBe('"resistors"');
      expect(quoteSqlIdent('my"table')).toBe('"my""table"');
      expect(() => quoteSqlIdent('')).toThrow();
      expect(() => quoteSqlIdent('bad\0ident')).toThrow();
    });

    it('queries .kicad_dbl + .sqlite, handles needs_db -> attachSqliteToSource, auto-discovers standalone .sqlite, and resolves Project > Global > Standard', async () => {
      const sqliteBytes = await buildSampleSqliteBytes();
      const dblText = JSON.stringify({
        name: 'CompanyPartsDBL',
        description: 'Production parts database',
        source: {
          type: 'ODBC',
          connection_string: 'Driver=SQLite3;Database=company_parts.sqlite',
        },
        libraries: [
          {
            name: 'Resistors',
            table: 'resistors',
            key: 'id',
            symbols: 'symbol',
            footprints: 'footprint',
            fields: [
              { column: 'mpn', name: 'MPN', visible_in_chooser: true },
              { column: 'tolerance', name: 'Tolerance', visible_in_chooser: true },
              { column: 'value', name: 'Value', visible_on_add: true },
            ],
            properties: {
              description: 'description',
            },
          },
        ],
      });

      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });

      // 1) Paired .kicad_dbl + .sqlite
      const pairedSources = await registry.addSqliteFromInput([
        makeTextFile('company.kicad_dbl', dblText),
        makeBinaryFile('company_parts.sqlite', sqliteBytes),
      ]);
      expect(pairedSources).toHaveLength(1);
      expect(pairedSources[0]!.status).toBe('ready');
      expect(pairedSources[0]!.format).toBe('sqlite_dbl');
      expect(pairedSources[0]!.itemCount).toBe(2);

      // Set up Project > Global > Standard override for Device:R
      const globalDeviceSym = `(kicad_symbol_lib
        (symbol "R"
          (property "Reference" "R")
          (property "Value" "R_GLOBAL_MARKER")
          (symbol "R_1_1" (rectangle (start -1 2) (end 1 -2)))
        )
      )`;
      const projectDeviceSym = `(kicad_symbol_lib
        (symbol "R"
          (property "Reference" "R")
          (property "Value" "R_PROJECT_MARKER")
          (symbol "R_1_1" (rectangle (start -1 2) (end 1 -2)))
        )
      )`;

      await registry.addFilesFromInput([makeTextFile('Device.kicad_sym', globalDeviceSym)]);
      registry.syncProjectFiles(
        new Map([
          ['sym-lib-table', enc.encode('(sym_lib_table (version 7) (lib (name "Device") (type "KiCad") (uri "${KIPRJMOD}/Device.kicad_sym")))')],
          ['Device.kicad_sym', enc.encode(projectDeviceSym)],
        ]),
      );

      const provider = new BaseLibraryProvider(registry, new StandardLibraryProvider());
      const fields = await provider.listFields();
      expect(fields.map((f) => f.id)).toEqual(expect.arrayContaining(['MPN', 'Tolerance']));

      const matches = await provider.query({ search: 'RES-10K-0603' });
      expect(matches).toHaveLength(1);
      expect(matches[0]!.fields.MPN).toBe('RC0603FR-0710KL');
      expect(matches[0]!.fields.Tolerance).toBe('1%');

      // Priority resolution: Project Device:R wins over Global Device:R & Standard Device:R
      const payload = await provider.resolvePayload(matches[0]!.id);
      expect(payload.symbolLibId).toBe('Device:R');
      expect(payload.footprintLibId).toBe('Resistor_SMD:R_0603_1608Metric');
      expect(payload.symbolData).toContain('R_PROJECT_MARKER');
      expect(payload.footprintData).toContain('R_0603_1608Metric');

      const preview = await provider.getPreview(matches[0]!.id);
      expect(preview.symbolSvg).toContain('<svg');
      expect(preview.footprintSvg).toContain('<svg');

      // Renaming SQLite source updates nickname & libId while keeping external symbolLibId/footprintLibId
      await registry.renameSource(pairedSources[0]!.id, 'RenamedSQL');
      const renamedPart = registry
        .getIndexedEntries()
        .find((e) => e.sourceId === pairedSources[0]!.id && e.name === 'RES-10K-0603')!;
      expect(renamedPart.sourceName).toBe('RenamedSQL');
      expect(renamedPart.symbolLibId).toBe('Device:R');
      expect(renamedPart.footprintLibId).toBe('Resistor_SMD:R_0603_1608Metric');

      // Re-index SQLite source from persisted blobs
      await registry.reindexSource(pairedSources[0]!.id);
      expect(registry.getSources().find((s) => s.id === pairedSources[0]!.id)?.status).toBe('ready');

      // 2) .kicad_dbl alone -> needs_db -> attachSqliteToSource -> ready
      const [needsDbSrc] = await registry.addSqliteFromInput([
        makeTextFile('pending.kicad_dbl', dblText),
      ], { nickname: 'PendingSQL' });
      expect(needsDbSrc.status).toBe('needs_db');
      expect(needsDbSrc.itemCount).toBe(0);

      // Hydrate preserves needs_db status
      const hydratedRegistry = new BaseLibraryRegistry({ cache });
      const hydrated = await hydratedRegistry.hydrate(registry.getGlobalSources());
      expect(hydrated.find((s) => s.id === needsDbSrc.id)?.status).toBe('needs_db');

      const attached = await registry.attachSqliteToSource(needsDbSrc.id, [
        makeBinaryFile('company_parts.sqlite', sqliteBytes),
      ]);
      expect(attached).not.toBeNull();
      expect(attached!.status).toBe('ready');
      expect(attached!.itemCount).toBe(2);

      // 3) Standalone .sqlite auto-discovery (sqlite_auto)
      const [autoSrc] = await registry.addSqliteFromInput([
        makeBinaryFile('standalone_catalog.sqlite', sqliteBytes),
      ]);
      expect(autoSrc.kind).toBe('sqlite_dbl');
      expect(autoSrc.format).toBe('sqlite_auto');
      expect(autoSrc.status).toBe('ready');
      expect(autoSrc.itemCount).toBe(3); // 2 resistors + 1 capacitor

      const capEntry = registry
        .getIndexedEntries()
        .find((e) => e.sourceId === autoSrc.id && e.name === 'CAP-100N-0603');
      expect(capEntry).toBeDefined();
      expect(capEntry!.symbolLibId).toBe('Device:C');
      expect(capEntry!.footprintLibId).toBe('Capacitor_SMD:C_0603_1608Metric');
      expect(capEntry!.fields.voltage).toBe('50V');
    });
  });

  // ==========================================================================
  // 4. .kicad_httplib & HTTP Library v1 client + token isolation
  // ==========================================================================
  describe('4. .kicad_httplib & HTTP Library v1 (fetch mock + token security)', () => {
    it('validates HTTP library URLs strictly and parses .kicad_httplib config', () => {
      expect(validateHttpLibraryUrl('https://parts.example.com/lib///')).toBe(
        'https://parts.example.com/lib',
      );
      expect(validateHttpLibraryUrl('http://localhost:8080')).toBe('http://localhost:8080');

      for (const badUrl of [
        '',
        'javascript:alert(1)',
        'data:text/plain,hello',
        'file:///etc/passwd',
        '//evil.example.com/v1',
        'not a valid url',
      ]) {
        expect(() => validateHttpLibraryUrl(badUrl)).toThrow();
      }

      const cfg = parseKicadHttplibConfig(
        JSON.stringify({
          name: 'RemoteParts',
          description: 'Internal HTTP v1 catalog',
          source: {
            root_url: 'https://parts.example.com/api/',
            token: 'tok-abc-123',
            auth_scheme: 'Token',
            timeout_parts_seconds: 5,
          },
        }),
      );
      expect(cfg).toMatchObject({
        name: 'RemoteParts',
        description: 'Internal HTTP v1 catalog',
        rootUrl: 'https://parts.example.com/api',
        token: 'tok-abc-123',
        authScheme: 'Token',
        timeoutMs: 5000,
      });
    });

    it('implements KiCad HTTP Library v1 endpoints, handles 401/network errors, and isolates tokens from profile/config', async () => {
      const seenAuthHeaders: Array<string | null> = [];
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = init?.headers as Record<string, string> | undefined;
        seenAuthHeaders.push(headers?.Authorization ?? null);

        if (url === 'https://parts.example.com/v1/') {
          return { ok: false, status: 404, text: async () => '' } as Response;
        }
        if (url === 'https://parts.example.com/v1/categories.json') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify([{ id: '1', name: 'Amplifiers' }]),
          } as Response;
        }
        if (url === 'https://parts.example.com/v1/parts/category/1.json') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify([{ id: '101', name: 'OPA2277UA' }]),
          } as Response;
        }
        if (url === 'https://parts.example.com/v1/parts/101.json') {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                id: '101',
                name: 'OPA2277UA',
                symbolIdStr: 'Amplifier_Operational:OPA2277',
                footprint: 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm',
                description: 'High-precision dual op-amp',
                fields: {
                  MPN: { value: 'OPA2277UA/2K5', visible: true },
                  Manufacturer: 'Texas Instruments',
                },
              }),
          } as Response;
        }
        return { ok: false, status: 404, text: async () => '' } as Response;
      });

      const direct = await fetchHttpLibraryCatalog({
        url: 'https://parts.example.com',
        token: 'secret-token-xyz',
        sourceId: 'http-direct',
        sourceName: 'RemoteCatalog',
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      expect(direct.categoriesCount).toBe(1);
      expect(direct.entries).toHaveLength(1);
      expect(direct.entries[0]!).toMatchObject({
        name: 'OPA2277UA',
        itemKind: 'part',
        symbolLibId: 'Amplifier_Operational:OPA2277',
        footprintLibId: 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm',
      });
      expect(direct.entries[0]!.fields).toMatchObject({
        MPN: 'OPA2277UA/2K5',
        Manufacturer: 'Texas Instruments',
        Category: 'Amplifiers',
        Description: 'High-precision dual op-amp',
      });
      expect(seenAuthHeaders.every((h) => h === 'Token secret-token-xyz')).toBe(true);

      // Error handling: HTTP 401 and network/CORS failure
      await expect(
        fetchHttpLibraryCatalog({
          url: 'https://parts.example.com',
          sourceId: 'http-401',
          sourceName: 'AuthFail',
          fetchImpl: (async () => ({ ok: false, status: 401, text: async () => '' })) as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/401 Unauthorized/);

      await expect(
        fetchHttpLibraryCatalog({
          url: 'https://parts.example.com',
          sourceId: 'http-net',
          sourceName: 'NetFail',
          fetchImpl: (async () => {
            throw new TypeError('Failed to fetch');
          }) as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/CORS or network error/);

      // BaseLibraryRegistry integration & token isolation
      vi.stubGlobal('fetch', mockFetch);
      seenAuthHeaders.length = 0;

      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });
      const httplibFile = makeTextFile(
        'Corp.kicad_httplib',
        JSON.stringify({
          name: 'CorpHTTP',
          source: { root_url: 'https://parts.example.com', token: 'secret-token-xyz' },
        }),
      );
      const [httpSrc] = await registry.addFilesFromInput([httplibFile]);
      expect(httpSrc.kind).toBe('http');
      expect(httpSrc.format).toBe('httplib');
      expect(httpSrc.hasToken).toBe(true);
      expect('token' in httpSrc).toBe(false);
      expect(JSON.stringify(httpSrc)).not.toContain('secret-token-xyz');

      // Profile normalization never persists secret token even if injected
      const normalizedProfile = normalizeUserProfile({
        ...createDefaultUserProfile(),
        libraries: [
          {
            ...httpSrc,
            token: 'secret-token-xyz',
          } as unknown as typeof httpSrc,
        ],
      });
      expect(normalizedProfile.libraries[0]!.hasToken).toBe(true);
      expect(JSON.stringify(normalizedProfile)).not.toContain('secret-token-xyz');

      // reindexSource -> syncHttpSource reuses stored auth blob transparently
      seenAuthHeaders.length = 0;
      await registry.reindexSource(httpSrc.id);
      expect(seenAuthHeaders.length).toBeGreaterThan(0);
      expect(seenAuthHeaders.every((h) => h === 'Token secret-token-xyz')).toBe(true);
    });
  });

  // ==========================================================================
  // 5. sym-lib-table / fp-lib-table & embedded .kicad_sch (lib_symbols ...)
  // ==========================================================================
  describe('5. sym-lib-table / fp-lib-table & embedded .kicad_sch (lib_symbols ...)', () => {
    it('surfaces external sym-lib-table/fp-lib-table entries as missing_local and extracts embedded .kicad_sch symbols without double-prefixing', async () => {
      const schematicWithEmbedded = `(kicad_sch
        (version 20231120)
        (generator "eeschema")
        (uuid "root-uuid")
        (lib_symbols
          (symbol "Device:R"
            (pin_numbers hide)
            (pin_names (offset 0))
            (property "Reference" "R" (at 0 0 0))
            (property "Value" "R_EMBEDDED_PROJECT" (at 0 0 0))
            (symbol "R_0_1"
              (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none)))
            )
            (symbol "R_1_1"
              (pin passive line (at 0 3.81 270) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
              (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
            )
          )
          (symbol "Device:R_Small"
            (extends "Device:R")
            (property "Value" "R_Small_Embedded" (at 0 0 0))
          )
        )
      )`;

      const directEmbedded = extractLibSymbolsFromKiCadSch(schematicWithEmbedded);
      expect(directEmbedded).toHaveLength(2);
      expect(directEmbedded[0]!.name).toBe('Device:R');
      expect(directEmbedded[1]!.name).toBe('Device:R_Small');
      expect(directEmbedded[1]!.extendsName).toBe('Device:R');

      const registry = new BaseLibraryRegistry({ cache: new IndexedDbLibraryCache() });
      registry.syncProjectFiles(
        new Map([
          ['board.kicad_pro', enc.encode('{}')],
          [
            'sym-lib-table',
            enc.encode(
              '(sym_lib_table (version 7)' +
                '(lib (name "ExtDevice") (type "KiCad") (uri "${KICAD9_SYMBOL_DIR}/Device.kicad_sym") (descr "External desktop lib"))' +
                '(lib (name "ExtDisabled") (type "KiCad") (uri "${KICAD9_SYMBOL_DIR}/Off.kicad_sym") (disabled)))',
            ),
          ],
          [
            'fp-lib-table',
            enc.encode(
              '(fp_lib_table (version 7)' +
                '(lib (name "ExtSO") (type "KiCad") (uri "${KICAD9_FOOTPRINT_DIR}/Package_SO.pretty") (descr "External footprints")))',
            ),
          ],
          ['main.kicad_sch', enc.encode(schematicWithEmbedded)],
        ]),
      );

      const projSources = registry.getSources().filter((s) => s.scope === 'project');
      const extSym = projSources.find((s) => s.name === 'ExtDevice');
      expect(extSym).toBeDefined();
      expect(extSym!.status).toBe('missing_local');
      expect(extSym!.location).toBe('${KICAD9_SYMBOL_DIR}/Device.kicad_sym');
      expect(extSym!.readonly).toBe(true);

      const extDisabled = projSources.find((s) => s.name === 'ExtDisabled');
      expect(extDisabled?.status).toBe('disabled');
      expect(extDisabled?.enabled).toBe(false);

      const extFp = projSources.find((s) => s.name === 'ExtSO');
      expect(extFp?.status).toBe('missing_local');
      expect(extFp?.location).toBe('${KICAD9_FOOTPRINT_DIR}/Package_SO.pretty');
      expect(extFp?.readonly).toBe(true);

      const embedSrc = projSources.find((s) => s.format === 'kicad_sch_embedded');
      expect(embedSrc).toBeDefined();
      expect(embedSrc!.name).toBe('Embedded (main.kicad_sch)');
      expect(embedSrc!.embedded).toBe(true);
      expect(embedSrc!.readonly).toBe(true);
      expect(embedSrc!.itemCount).toBe(2);

      // Direct resolution without double-prefixing (Device:R, NOT Embedded:Device:R)
      const resR = await registry.resolveSymbolSexprWithTier('Device:R');
      expect(resR?.tier).toBe('project');
      expect(resR?.sexpr).toContain('R_EMBEDDED_PROJECT');

      const resRSmall = await registry.resolveSymbolSexprWithTier('Device:R_Small');
      expect(resRSmall?.tier).toBe('project');
      expect(resRSmall?.sexpr).toContain('(extends "Device:R")');
      expect(renderSymbolSvgPreview(resRSmall!.sexpr)).not.toBeNull();

      // Global sym-lib-table import registers unresolved external entries as missing_local
      const globalAdded = await registry.addFilesFromInput([
        makeTextFile(
          'sym-lib-table',
          '(sym_lib_table (version 7) (lib (name "GlobalExtOpAmp") (type "KiCad") (uri "${KICAD9_SYMBOL_DIR}/Amplifier_Operational.kicad_sym") (descr "Desktop OpAmps")))',
        ),
      ]);
      expect(globalAdded).toHaveLength(1);
      expect(globalAdded[0]!.scope).toBe('global');
      expect(globalAdded[0]!.status).toBe('missing_local');
      expect(globalAdded[0]!.location).toBe('${KICAD9_SYMBOL_DIR}/Amplifier_Operational.kicad_sym');
    });
  });
});
