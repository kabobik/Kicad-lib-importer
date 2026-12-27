// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DblBridgeQueryResponse,
  LibrarySourceConfig,
  UserProfileV1,
} from '@kicad-web-gui/protocol';
import {
  HostConfigError,
  createDefaultUserProfile,
  normalizeUserProfile,
  useLocaleStore,
  useProfileStore,
  useWorkspaceStore,
  validateHostConfig,
} from '@kicad-web-gui/core';
import { createEngineAdapter } from '@kicad-web-gui/engine-wasm';
import {
  BaseLibraryProvider,
  BaseLibraryRegistry,
  DblBridgeError,
  IndexedDbLibraryCache,
  SqliteDblLibraryProvider,
  StandardLibraryProvider,
  extractDatabaseFilename,
  parseKicadDblConfig,
  queryRemoteDblViaBridge,
  type FsLibFileLike,
} from '@kicad-web-gui/providers';
import { LibraryManagerDialog, LibraryPanel } from '@kicad-web-gui/ui';
import {
  BridgeValidationError,
  buildPostgresSslConfig,
  handleBridgeRequest,
  parseOdbcConnectionString,
  quoteMysqlIdent,
  quotePostgresIdent,
  sanitizeErrorMessage,
  validateBridgeTargetHost,
  validateResolvedIp,
  validateSqlIdentifier,
} from '../server/dbl-bridge/index.mjs';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const enc = new TextEncoder();

const PG_SECRET_USER = 'kicad_ro';
const PG_SECRET_PASS = 'SuperSecretPass123!';
const PG_CONN_STR =
  `Driver={PostgreSQL Unicode};Server=db.example.internal;Port=54320;` +
  `Database=altium_components;Uid=${PG_SECRET_USER};Pwd=${PG_SECRET_PASS};SSLmode=prefer;`;

const EDA_CORE_STYLE_DBL = JSON.stringify({
  meta: { version: 0 },
  name: 'EDA Core Components',
  description: 'PostgreSQL company component library',
  source: {
    type: 'ODBC',
    connection_string: PG_CONN_STR,
  },
  libraries: [
    {
      name: 'Микросхемы',
      table: 'ics',
      key: 'id',
      symbols: 'symbol',
      footprints: 'footprint',
      fields: [
        { column: 'mpn', name: 'MPN', visible_in_chooser: true },
        { column: 'package', name: 'Package', visible_in_chooser: true },
        { column: 'voltage', name: 'Voltage', visible_in_chooser: true },
        { column: 'category', name: 'Category', visible_in_chooser: true },
        { column: 'subcategory', name: 'Subcategory', visible_in_chooser: true },
      ],
      properties: {
        description: 'description',
      },
    },
    {
      name: 'Резисторы',
      table: 'resistors',
      key: 'id',
      symbols: 'symbol',
      footprints: 'footprint',
      fields: [
        { column: 'mpn', name: 'MPN', visible_in_chooser: true },
        { column: 'package', name: 'Package', visible_in_chooser: true },
        { column: 'voltage', name: 'Voltage', visible_in_chooser: true },
        { column: 'category', name: 'Category', visible_in_chooser: true },
        { column: 'subcategory', name: 'Subcategory', visible_in_chooser: true },
      ],
      properties: {
        description: 'description',
      },
    },
  ],
});

function makeTextFile(name: string, content: string): FsLibFileLike {
  const bytes = enc.encode(content);
  return {
    name,
    size: bytes.byteLength,
    text: async () => content,
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
  };
}

function makeBinaryFile(name: string, bytes: Uint8Array): FsLibFileLike {
  return {
    name,
    size: bytes.byteLength,
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
  };
}

function makeJsonResponse(status: number, body: unknown): Response {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: async () => text,
    json: async () => body,
  } as unknown as Response;
}

async function flushPromises(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe('Stage 2C: PostgreSQL/MySQL DB-Bridge, Driver Detection, Credential Isolation & UI', () => {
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
    useLocaleStore.getState().setLocale('en');
    useProfileStore.setState({
      profile: createDefaultUserProfile('2026-12-13T00:00:00.000Z'),
      provider: null,
      loaded: false,
      saving: false,
      lastError: null,
    });
  });

  afterEach(() => {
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
    localStorage.clear();
    useWorkspaceStore.getState().resetWorkspace();
    useLocaleStore.getState().setLocale('en');
  });

  // ==========================================================================
  // 1. .kicad_dbl connection_string parsing & driver classification
  // ==========================================================================
  describe('1. .kicad_dbl connection_string driver classification & credential sanitization', () => {
    it('parses eda-core.kicad_dbl PostgreSQL ODBC connection_string without leaking credentials or misclassifying as SQLite', () => {
      const parsed = parseKicadDblConfig(EDA_CORE_STYLE_DBL);

      expect(parsed.name).toBe('EDA Core Components');
      expect(parsed.driverKind).toBe('postgres');
      expect(parsed.expectedDbFilename).toBeNull();
      expect(parsed.databaseFilename).toBeUndefined();
      expect(extractDatabaseFilename(PG_CONN_STR)).toBeNull();
      expect(parsed.safeLocation).toBe('postgresql://db.example.internal:54320/altium_components');
      expect(parsed.safeLocation).not.toContain(PG_SECRET_PASS);
      expect(parsed.safeLocation).not.toContain(PG_SECRET_USER);
      expect(parsed.host).toBe('db.example.internal');
      expect(parsed.port).toBe(54320);
      expect(parsed.database).toBe('altium_components');
      expect(parsed.hasCredentials).toBe(true);
      expect(parsed.tableNames).toEqual(['ics', 'resistors']);
      expect(parsed.libraries).toHaveLength(2);
    });

    it('classifies MySQL and odbc_other connection strings accurately and strips credentials', () => {
      const mysqlOdbc =
        'Driver={MySQL ODBC 8.0 Unicode Driver};Server=mysql.example.internal;Port=3306;Database=parts_db;Uid=reader;Pwd=MySqlSecret!;';
      const mysqlCfg = parseKicadDblConfig(
        JSON.stringify({
          name: 'MySqlCatalog',
          source: { connection_string: mysqlOdbc },
          libraries: [{ name: 'Caps', table: 'capacitors', key: 'id' }],
        }),
      );
      expect(mysqlCfg.driverKind).toBe('mysql');
      expect(mysqlCfg.expectedDbFilename).toBeNull();
      expect(mysqlCfg.databaseFilename).toBeUndefined();
      expect(extractDatabaseFilename(mysqlOdbc)).toBeNull();
      expect(mysqlCfg.safeLocation).toBe('mysql://mysql.example.internal:3306/parts_db');
      expect(mysqlCfg.safeLocation).not.toContain('MySqlSecret!');
      expect(mysqlCfg.safeLocation).not.toContain('reader');
      expect(mysqlCfg.hasCredentials).toBe(true);

      const mysqlUri = 'mysql://mysql_usr:UriPass99@db2.internal:3307/catalog';
      const mysqlUriCfg = parseKicadDblConfig(
        JSON.stringify({
          name: 'MySqlUriCatalog',
          source: { connection_string: mysqlUri },
          libraries: [{ name: 'Caps', table: 'capacitors', key: 'id' }],
        }),
      );
      expect(mysqlUriCfg.driverKind).toBe('mysql');
      expect(mysqlUriCfg.safeLocation).toBe('mysql://db2.internal:3307/catalog');
      expect(mysqlUriCfg.hasCredentials).toBe(true);
      expect(extractDatabaseFilename(mysqlUri)).toBeNull();

      const mssqlOdbc =
        'Driver={ODBC Driver 18 for SQL Server};Server=sqlsrv.internal,1433;Database=eda_parts;Uid=sa;Pwd=MssqlSecret!;';
      const odbcOtherCfg = parseKicadDblConfig(
        JSON.stringify({
          name: 'MssqlCatalog',
          source: { connection_string: mssqlOdbc },
          libraries: [{ name: 'Inductors', table: 'inductors', key: 'id' }],
        }),
      );
      expect(odbcOtherCfg.driverKind).toBe('odbc_other');
      expect(odbcOtherCfg.expectedDbFilename).toBeNull();
      expect(odbcOtherCfg.databaseFilename).toBeUndefined();
      expect(extractDatabaseFilename(mssqlOdbc)).toBeNull();
      expect(odbcOtherCfg.safeLocation).toBe('odbc://sqlsrv.internal:1433/eda_parts');
      expect(odbcOtherCfg.safeLocation).not.toContain('MssqlSecret!');
      expect(odbcOtherCfg.safeLocation).not.toContain('sa');
      expect(odbcOtherCfg.hasCredentials).toBe(true);

      const dsnOnly = 'DSN=CorporatePartsDSN;Uid=svc_ro;Pwd=DsnSecret!;';
      const dsnCfg = parseKicadDblConfig(
        JSON.stringify({
          name: 'DsnCatalog',
          source: { connection_string: dsnOnly },
          libraries: [{ name: 'Diodes', table: 'diodes', key: 'id' }],
        }),
      );
      expect(dsnCfg.driverKind).toBe('odbc_other');
      expect(dsnCfg.expectedDbFilename).toBeNull();
      expect(dsnCfg.databaseFilename).toBeUndefined();
      expect(extractDatabaseFilename(dsnOnly)).toBeNull();
      expect(dsnCfg.safeLocation).toBe('odbc://CorporatePartsDSN');
      expect(dsnCfg.hasCredentials).toBe(true);
    });
  });

  // ==========================================================================
  // 2. Mocked /api/dbl/query 200 success -> multi-table indexing, zero leakage & reindex
  // ==========================================================================
  describe('2. Mocked /api/dbl/query 200 success & zero credential leakage', () => {
    it('indexes multi-table PostgreSQL .kicad_dbl, exposes dynamic fields, leaks zero credentials, and reindexes via /api/dbl/query', async () => {
      let queryCallCount = 0;
      const seenBodies: Array<Record<string, unknown>> = [];

      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/dbl/query' && (init?.method ?? 'GET').toUpperCase() === 'POST') {
          queryCallCount += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          seenBodies.push(body);

          const resRows: Array<Record<string, unknown>> = [
            {
              id: 'RES-10K-0603',
              symbol: 'Device:R',
              footprint: 'Resistor_SMD:R_0603_1608Metric',
              mpn: 'RC0603FR-0710KL',
              package: '0603',
              voltage: '75V',
              category: 'Passives',
              subcategory: 'Thick Film',
              description: '10k 1% 0603 resistor',
            },
          ];
          if (queryCallCount >= 2) {
            resRows.push({
              id: 'RES-4K7-0603',
              symbol: 'Device:R',
              footprint: 'Resistor_SMD:R_0603_1608Metric',
              mpn: 'RC0603FR-074K7L',
              package: '0603',
              voltage: '75V',
              category: 'Passives',
              subcategory: 'Thick Film',
              description: '4.7k 1% 0603 resistor',
            });
          }

          const payload: DblBridgeQueryResponse = {
            ok: true,
            driver: 'postgres',
            host: 'db.example.internal',
            port: 54320,
            database: 'altium_components',
            tables: [
              {
                name: 'Микросхемы',
                table: 'ics',
                rowCount: 1,
                rows: [
                  {
                    id: 'IC-STM32F405',
                    symbol: 'MCU_ST_STM32F4:STM32F405RGTx',
                    footprint: 'Package_QFP:LQFP-64_10x10mm_P0.5mm',
                    mpn: 'STM32F405RGT6',
                    package: 'LQFP-64',
                    voltage: '3.3V',
                    category: 'Microcontrollers',
                    subcategory: 'ARM Cortex-M4',
                    description: 'ARM Cortex-M4 MCU',
                  },
                ],
              },
              {
                name: 'Резисторы',
                table: 'resistors',
                rowCount: resRows.length,
                rows: resRows,
              },
            ],
            warnings: [],
          };
          return makeJsonResponse(200, payload);
        }
        return makeJsonResponse(404, { ok: false, error: 'Not found' });
      });

      vi.stubGlobal('fetch', mockFetch);

      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });

      const added = await registry.addFilesFromInput([
        makeTextFile('eda-core.kicad_dbl', EDA_CORE_STYLE_DBL),
      ]);

      expect(added).toHaveLength(1);
      const src = added[0]!;
      expect(src.status).toBe('ready');
      expect(src.format).toBe('postgres_dbl');
      expect(src.kind).toBe('sqlite_dbl');
      expect(src.location).toBe('postgresql://db.example.internal:54320/altium_components');
      expect(src.hasCredentials).toBe(true);
      expect(src.itemCount).toBe(2);
      expect(queryCallCount).toBe(1);
      expect(seenBodies[0]?.connectionString).toBe(PG_CONN_STR);

      // Multi-table Library field & dynamic columns
      const entries = registry.getIndexedEntries().filter((e) => e.sourceId === src.id);
      expect(entries).toHaveLength(2);

      const icEntry = entries.find((e) => e.name === 'IC-STM32F405')!;
      expect(icEntry.libraryName).toBe('Микросхемы');
      expect(icEntry.fields).toMatchObject({
        Library: 'Микросхемы',
        MPN: 'STM32F405RGT6',
        Package: 'LQFP-64',
        Voltage: '3.3V',
        Category: 'Microcontrollers',
        Subcategory: 'ARM Cortex-M4',
        Description: 'ARM Cortex-M4 MCU',
      });

      const resEntry = entries.find((e) => e.name === 'RES-10K-0603')!;
      expect(resEntry.libraryName).toBe('Резисторы');
      expect(resEntry.fields).toMatchObject({
        Library: 'Резисторы',
        MPN: 'RC0603FR-0710KL',
        Package: '0603',
        Voltage: '75V',
        Category: 'Passives',
        Subcategory: 'Thick Film',
      });

      // BaseLibraryProvider exposes all dynamic fields
      const provider = new BaseLibraryProvider(registry, new StandardLibraryProvider());
      const fields = await provider.listFields();
      expect(fields.map((f) => f.id)).toEqual(
        expect.arrayContaining(['Library', 'MPN', 'Package', 'Voltage', 'Category', 'Subcategory']),
      );

      // Zero credential leakage in getSources() and UserProfileV1 normalization
      const serializedSources = JSON.stringify(registry.getSources());
      expect(serializedSources).not.toContain(PG_SECRET_PASS);
      expect(serializedSources).not.toContain(PG_SECRET_USER);

      const pollutedProfileInput: Record<string, unknown> = {
        ...createDefaultUserProfile(),
        libraries: [
          {
            ...src,
            location: PG_CONN_STR,
            password: PG_SECRET_PASS,
            pwd: PG_SECRET_PASS,
            uid: PG_SECRET_USER,
            connectionString: PG_CONN_STR,
          } as unknown as LibrarySourceConfig,
        ],
      };
      const normalizedProfile: UserProfileV1 = normalizeUserProfile(pollutedProfileInput);
      const serializedProfile = JSON.stringify(normalizedProfile);
      expect(serializedProfile).not.toContain(PG_SECRET_PASS);
      expect(serializedProfile).not.toContain(PG_SECRET_USER);
      expect(normalizedProfile.libraries[0]!.format).toBe('postgres_dbl');
      expect(normalizedProfile.libraries[0]!.hasCredentials).toBe(true);

      // reindexSource(id) re-queries /api/dbl/query and updates itemCount & entries
      await registry.reindexSource(src.id);
      expect(queryCallCount).toBe(2);
      const updatedSrc = registry.getSources().find((s) => s.id === src.id)!;
      expect(updatedSrc.status).toBe('ready');
      expect(updatedSrc.itemCount).toBe(3);
      expect(
        registry.getIndexedEntries().some((e) => e.sourceId === src.id && e.name === 'RES-4K7-0603'),
      ).toBe(true);

      // removeSource(id) purges private raw dbl blob
      await registry.removeSource(src.id);
      expect(await cache.getBlob(`${src.id}::dbl`)).toBeNull();
    });

    it('classifies HTML SPA fallback and DB_ERROR responses cleanly in queryRemoteDblViaBridge', async () => {
      const parsed = parseKicadDblConfig(EDA_CORE_STYLE_DBL);

      await expect(
        queryRemoteDblViaBridge(parsed, PG_CONN_STR, {
          sourceId: 'src-html',
          sourceName: 'EDA Core Components',
          bridgeUrl: '/api/dbl/',
          fetchImpl: (async () =>
            ({
              ok: true,
              status: 200,
              headers: new Headers({ 'Content-Type': 'text/html' }),
              text: async () => '<!doctype html><html><body>SPA</body></html>',
            }) as unknown as Response) as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({
        name: 'DblBridgeError',
        code: 'BRIDGE_UNAVAILABLE',
      });

      await expect(
        queryRemoteDblViaBridge(parsed, PG_CONN_STR, {
          sourceId: 'src-db-err',
          sourceName: 'EDA Core Components',
          fetchImpl: (async () =>
            makeJsonResponse(502, {
              ok: false,
              code: 'DB_ERROR',
              error: 'relation "ics" does not exist',
            })) as unknown as typeof fetch,
        }),
      ).rejects.toBeInstanceOf(DblBridgeError);

      await expect(
        queryRemoteDblViaBridge(parsed, PG_CONN_STR, {
          sourceId: 'src-db-err-code',
          sourceName: 'EDA Core Components',
          fetchImpl: (async () =>
            makeJsonResponse(502, {
              ok: false,
              code: 'DB_ERROR',
              error: 'relation "ics" does not exist',
            })) as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({
        code: 'DB_ERROR',
      });
    });
  });

  // ==========================================================================
  // 3. Mocked /api/dbl/query 503 (BRIDGE_DISABLED) -> needs_bridge & LibraryManagerDialog UI
  // ==========================================================================
  describe('3. Mocked /api/dbl/query 503 BRIDGE_DISABLED -> needs_bridge, attach rejection & UI', () => {
    it('marks postgres_dbl as needs_bridge on 503, rejects attachSqliteToSource, and renders PG DBL + needs_bridge + compact icon actions without Attach .sqlite', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          if (String(input) === '/api/dbl/query') {
            return makeJsonResponse(503, {
              ok: false,
              code: 'BRIDGE_DISABLED',
              error: 'DB bridge is disabled. Start dbl-bridge with DBL_BRIDGE_ENABLED=1.',
            });
          }
          return makeJsonResponse(404, { ok: false, error: 'Not found' });
        }),
      );

      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });
      const [src] = await registry.addFilesFromInput([
        makeTextFile('eda-core.kicad_dbl', EDA_CORE_STYLE_DBL),
      ]);

      expect(src).toBeDefined();
      expect(src.status).toBe('needs_bridge');
      expect(src.status).not.toBe('needs_db');
      expect(src.format).toBe('postgres_dbl');
      expect(src.location).toBe('postgresql://db.example.internal:54320/altium_components');
      expect(src.hasCredentials).toBe(true);
      expect(src.itemCount).toBe(0);
      expect(JSON.stringify(src)).not.toContain(PG_SECRET_PASS);
      expect(JSON.stringify(src)).not.toContain(PG_SECRET_USER);

      // Hydrating a fresh registry preserves needs_bridge
      const hydratedRegistry = new BaseLibraryRegistry({ cache });
      const hydrated = await hydratedRegistry.hydrate(registry.getGlobalSources());
      expect(hydrated.find((s) => s.id === src.id)?.status).toBe('needs_bridge');

      // Rejects attaching a .sqlite file to a postgres_dbl source
      await expect(
        registry.attachSqliteToSource(src.id, [
          makeBinaryFile('wrong_local.sqlite', new Uint8Array([1, 2, 3, 4])),
        ]),
      ).rejects.toThrow();

      // Mount LibraryManagerDialog and verify badges, hint, compact icon buttons & no Attach .sqlite
      useWorkspaceStore.getState().registerServices({
        engineFactory: (kind) => createEngineAdapter('mock', { kind }),
        workspaceProviders: [],
        libraryProviders: [new BaseLibraryProvider(registry)],
        baseLibraryResolver: registry,
        libraryManager: registry,
      });

      const container = mountComponent(
        React.createElement(LibraryManagerDialog, {
          initialScope: 'global',
          onClose: vi.fn(),
        }),
      );
      await act(async () => {
        await flushPromises();
      });

      const dialogEl = container.querySelector('[data-dialog="library-manager"]') as HTMLElement;
      expect(dialogEl).not.toBeNull();

      const row = dialogEl.querySelector(`tr[data-lib-source-id="${src.id}"]`) as HTMLElement | null;
      expect(row).not.toBeNull();

      const fmtBadge = row!.querySelector('.lib-mgr-fmt-badge') as HTMLElement | null;
      expect(fmtBadge?.textContent?.trim()).toBe('PG DBL');

      const statusBadge = row!.querySelector('.pref-lib-status.needs-bridge') as HTMLElement | null;
      expect(statusBadge).not.toBeNull();
      expect(statusBadge!.textContent?.trim()).toBe('DB bridge needed');

      expect(row!.querySelector('.lib-mgr-source-hint')).not.toBeNull();

      const reindexBtn = row!.querySelector('button[data-action="reindex-lib-source"]') as HTMLButtonElement | null;
      const removeBtn = row!.querySelector('button[data-action="remove-lib-source"]') as HTMLButtonElement | null;
      expect(reindexBtn).not.toBeNull();
      expect(removeBtn).not.toBeNull();
      expect(reindexBtn!.textContent?.trim()).toBe('↻');
      expect(removeBtn!.textContent?.trim()).toBe('🗑');
      expect(reindexBtn!.getAttribute('aria-label')).toBeTruthy();
      expect(removeBtn!.getAttribute('aria-label')).toBeTruthy();

      expect(row!.querySelector('[data-action="attach-sqlite-db"]')).toBeNull();
      expect(dialogEl.querySelector('[data-action="attach-sqlite-db"]')).toBeNull();

      // SQLite / DB filter pill retains postgres_dbl rows
      act(() => {
        (dialogEl.querySelector('[data-lib-format-filter="sqlite"]') as HTMLButtonElement).click();
      });
      expect(dialogEl.querySelector(`tr[data-lib-source-id="${src.id}"]`)).not.toBeNull();
    });

    it('lists connected PG DBL sources directly in LibraryPanel source dropdown and groups by DB tables', async () => {
      const payload: DblBridgeQueryResponse = {
        ok: true,
        driver: 'postgres',
        host: 'db.example.internal',
        port: 54320,
        database: 'altium_components',
        tables: [
          {
            name: 'Микросхемы',
            table: 'ics',
            rowCount: 1,
            rows: [
              {
                id: 'IC-STM32F405',
                symbol: 'MCU_ST_STM32F4:STM32F405RGTx',
                footprint: 'Package_QFP:LQFP-64_10x10mm_P0.5mm',
                mpn: 'STM32F405RGT6',
                package: 'LQFP-64',
                voltage: '3.3V',
                category: 'Microcontrollers',
                subcategory: 'ARM Cortex-M4',
                description: 'ARM Cortex-M4 MCU',
              },
            ],
          },
          {
            name: 'Резисторы',
            table: 'resistors',
            rowCount: 1,
            rows: [
              {
                id: 'RES-10K-0603',
                symbol: 'Device:R',
                footprint: 'Resistor_SMD:R_0603_1608Metric',
                mpn: 'RC0603FR-0710KL',
                package: '0603',
                voltage: '75V',
                category: 'Passives',
                subcategory: 'Thick Film',
                description: '10k 1% 0603 resistor',
              },
            ],
          },
        ],
        warnings: [],
      };
      vi.stubGlobal('fetch', vi.fn(async () => makeJsonResponse(200, payload)));

      const cache = new IndexedDbLibraryCache();
      const registry = new BaseLibraryRegistry({ cache });
      const added = await registry.addFilesFromInput([
        makeTextFile('eda-core.kicad_dbl', EDA_CORE_STYLE_DBL),
      ]);
      expect(added).toHaveLength(1);
      const pgSrc = added[0]!;
      expect(pgSrc.status).toBe('ready');
      expect(pgSrc.itemCount).toBe(2);

      useWorkspaceStore.getState().registerServices({
        engineFactory: (kind) => createEngineAdapter('mock', { kind }),
        workspaceProviders: [],
        libraryProviders: [
          new BaseLibraryProvider(registry, new StandardLibraryProvider(), {
            includeStandardFallback: false,
          }),
          new SqliteDblLibraryProvider(),
        ],
        baseLibraryResolver: registry,
        libraryManager: registry,
      });

      const container = mountComponent(React.createElement(LibraryPanel));
      await act(async () => {
        await flushPromises(6);
      });

      const selectEl = container.querySelector('.lib-source-select') as HTMLSelectElement | null;
      expect(selectEl).not.toBeNull();
      const optionValues = Array.from(selectEl!.options).map((o) => o.value);
      expect(optionValues).toContain(`source:${pgSrc.id}`);

      const pgOpt = Array.from(selectEl!.options).find((o) => o.value === `source:${pgSrc.id}`);
      expect(pgOpt?.textContent).toContain('EDA Core Components (2)');

      // Selecting the PG DBL source filters directly to its tables (Микросхемы, Резисторы)
      await act(async () => {
        selectEl!.value = `source:${pgSrc.id}`;
        selectEl!.dispatchEvent(new Event('change', { bubbles: true }));
        await flushPromises(6);
      });

      expect(container.textContent).toContain('Микросхемы');
      expect(container.textContent).toContain('Резисторы');
      expect(container.textContent).toContain('STM32F405');
      expect(container.textContent).not.toContain('BAS40');
    });
  });

  // ==========================================================================
  // 4. Pure helper tests imported from ../server/dbl-bridge/index.mjs
  // ==========================================================================
  describe('4. Sidecar pure helpers (server/dbl-bridge/index.mjs)', () => {
    it('parses PostgreSQL/MySQL ODBC strings (including {braced}, quoted & Server=host,port) and URIs, and rejects unsupported drivers', () => {
      const pgParsed = parseOdbcConnectionString(
        'Driver={PostgreSQL Unicode};Server=db.example.internal;Port=54320;Database=altium_components;Uid=kicad_ro;Pwd={a;b=c};SSLmode=verify-full;',
      );
      expect(pgParsed).toMatchObject({
        driver: 'postgres',
        host: 'db.example.internal',
        port: 54320,
        database: 'altium_components',
        user: 'kicad_ro',
        password: 'a;b=c',
        sslmode: 'verify-full',
      });

      const quotedPwd = parseOdbcConnectionString(
        'Driver={PostgreSQL ANSI};Server=pg.internal,5433;Database=parts;Uid=ro;Pwd="x;y=z";',
      );
      expect(quotedPwd).toMatchObject({
        driver: 'postgres',
        host: 'pg.internal',
        port: 5433,
        database: 'parts',
        user: 'ro',
        password: 'x;y=z',
      });

      const pgUri = parseOdbcConnectionString(
        'postgresql://kicad_ro:p%40ss%21@pg.example.org:54320/eda_db?sslmode=require',
      );
      expect(pgUri).toMatchObject({
        driver: 'postgres',
        host: 'pg.example.org',
        port: 54320,
        database: 'eda_db',
        user: 'kicad_ro',
        password: 'p@ss!',
        sslmode: 'require',
      });

      const mysqlUri = parseOdbcConnectionString(
        'mysql://my_user:my%3Apass@mysql.example.org/comp_lib',
      );
      expect(mysqlUri).toMatchObject({
        driver: 'mysql',
        host: 'mysql.example.org',
        port: 3306,
        database: 'comp_lib',
        user: 'my_user',
        password: 'my:pass',
      });

      expect(parseOdbcConnectionString('Driver=SQLite3;Database=local.sqlite').driver).toBe('sqlite');
      expect(
        parseOdbcConnectionString('Driver={Oracle ODBC Driver};Server=ora.internal;').driver,
      ).toBe('odbc_other');
      expect(parseOdbcConnectionString('').driver).toBeNull();
    });

    it('rejects unsupported drivers with 400 UNSUPPORTED_DRIVER in handleBridgeRequest when enabled', async () => {
      const prevEnabled = process.env.DBL_BRIDGE_ENABLED;
      process.env.DBL_BRIDGE_ENABLED = '1';
      try {
        const bodyText = JSON.stringify({
          connectionString: 'Driver=SQLite3;Database=local.sqlite',
          libraries: [{ name: 'Parts', table: 'parts' }],
        });
        const handlers = new Map<string, Array<(chunk?: unknown) => void>>();
        const req = {
          url: '/query',
          method: 'POST',
          on(event: string, cb: (chunk?: unknown) => void) {
            const list = handlers.get(event) ?? [];
            list.push(cb);
            handlers.set(event, list);
            return req;
          },
          destroy() {},
        };
        let resStatus = 0;
        let resBody = '';
        const res = {
          headersSent: false,
          writeHead(status: number) {
            resStatus = status;
          },
          end(data?: string) {
            resBody = data ?? '';
          },
        };

        const reqPromise = handleBridgeRequest(req, res);
        for (const cb of handlers.get('data') ?? []) {
          cb(Buffer.from(bodyText, 'utf8'));
        }
        for (const cb of handlers.get('end') ?? []) {
          cb();
        }
        await reqPromise;

        expect(resStatus).toBe(400);
        expect(JSON.parse(resBody)).toMatchObject({
          ok: false,
          code: 'UNSUPPORTED_DRIVER',
        });
      } finally {
        if (prevEnabled === undefined) {
          delete process.env.DBL_BRIDGE_ENABLED;
        } else {
          process.env.DBL_BRIDGE_ENABLED = prevEnabled;
        }
      }
    });

    it('enforces SSRF protection in validateBridgeTargetHost & validateResolvedIp (link-local/metadata never bypassable, loopback & allowlist)', () => {
      const alwaysBlockedHosts = [
        '169.254.169.254',
        'fe80::1',
        '[fe80::1%eth0]',
        'febf::1',
        '0.0.0.0',
        '::',
        '::ffff:169.254.169.254',
        '::ffff:a9fe:a9fe',
      ];
      for (const badHost of alwaysBlockedHosts) {
        expect(() =>
          validateBridgeTargetHost(badHost, {
            allowLoopback: true,
            allowedHosts: [badHost, '169.254.169.254', 'fe80::1', 'febf::1', '0.0.0.0'],
          }),
        ).toThrow(BridgeValidationError);
      }

      const alwaysBlockedIps = [
        '169.254.169.254',
        'fe80::1',
        'febf::1',
        '0.0.0.0',
        '::',
        '::ffff:169.254.169.254',
        '::ffff:a9fe:a9fe',
      ];
      for (const badIp of alwaysBlockedIps) {
        expect(() =>
          validateResolvedIp(badIp, { allowLoopback: true }),
        ).toThrow(BridgeValidationError);
      }

      // Loopback blocked by default, permitted only when allowLoopback: true
      for (const loopHost of ['127.0.0.1', 'localhost', '::1']) {
        expect(() => validateBridgeTargetHost(loopHost, { allowLoopback: false })).toThrow();
        expect(() => validateBridgeTargetHost(loopHost, { allowLoopback: true })).not.toThrow();
      }
      for (const loopIp of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
        expect(() => validateResolvedIp(loopIp, { allowLoopback: false })).toThrow();
        expect(() => validateResolvedIp(loopIp, { allowLoopback: true })).not.toThrow();
      }

      // allowedHosts allowlist enforcement
      expect(() =>
        validateBridgeTargetHost('other.internal', {
          allowedHosts: ['db.example.internal'],
        }),
      ).toThrow();
      expect(() =>
        validateBridgeTargetHost('DB.Example.Internal', {
          allowedHosts: ['db.example.internal'],
        }),
      ).not.toThrow();
    });

    it('validates and quotes PostgreSQL/MySQL SQL identifiers safely', () => {
      expect(() => validateSqlIdentifier('public.resistors', 2)).not.toThrow();
      expect(quotePostgresIdent('public.resistors')).toBe('"public"."resistors"');
      expect(quotePostgresIdent('resistors')).toBe('"resistors"');
      expect(quoteMysqlIdent('public.resistors')).toBe('`public`.`resistors`');
      expect(quoteMysqlIdent('resistors')).toBe('`resistors`');

      for (const badIdent of ['', '   ', 'schema. ', '.table', 'a.b.c', 'resistors; DROP TABLE x', 'col"name']) {
        expect(() => validateSqlIdentifier(badIdent, 2)).toThrow(BridgeValidationError);
        expect(() => quotePostgresIdent(badIdent)).toThrow(BridgeValidationError);
        expect(() => quoteMysqlIdent(badIdent)).toThrow(BridgeValidationError);
      }
      expect(() => validateSqlIdentifier('public.resistors', 1)).toThrow(BridgeValidationError);
    });

    it('builds PostgreSQL SSL configs and sanitizes user/password secrets from error messages', () => {
      expect(buildPostgresSslConfig('disable')).toBe(false);
      expect(buildPostgresSslConfig('prefer')).toEqual({ rejectUnauthorized: false });
      expect(buildPostgresSslConfig('require')).toEqual({ rejectUnauthorized: false });
      expect(buildPostgresSslConfig('verify-full')).toEqual({ rejectUnauthorized: true });

      const rawErr = new Error(
        `FATAL: password authentication failed for user "${PG_SECRET_USER}" with Pwd=${PG_SECRET_PASS};Uid=${PG_SECRET_USER}`,
      );
      const sanitized = sanitizeErrorMessage(rawErr, {
        user: PG_SECRET_USER,
        password: PG_SECRET_PASS,
      });
      expect(sanitized).not.toContain(PG_SECRET_PASS);
      expect(sanitized).not.toContain(PG_SECRET_USER);
    });
  });

  // ==========================================================================
  // 5. host-config.ts validateHostConfig dblBridgeUrl validation
  // ==========================================================================
  describe('5. host-config.ts validateHostConfig dblBridgeUrl', () => {
    it('preserves empty {} / null standalone configs and normalizes valid dblBridgeUrl', () => {
      expect(validateHostConfig({})).toEqual({});
      expect(validateHostConfig(null)).toEqual({});
      expect(validateHostConfig({ dblBridgeUrl: '' })).toEqual({});

      expect(validateHostConfig({ dblBridgeUrl: '/api/dbl/' }, 'https://eda.example.com')).toEqual({
        dblBridgeUrl: '/api/dbl',
      });
      expect(validateHostConfig({ dblBridgeUrl: 'https://bridge.example.com/api/dbl///' })).toEqual({
        dblBridgeUrl: 'https://bridge.example.com/api/dbl',
      });
      expect(validateHostConfig({ dblBridgeUrl: 'http://localhost:8081/' })).toEqual({
        dblBridgeUrl: 'http://localhost:8081',
      });
    });

    it('rejects unsafe or malformed dblBridgeUrl values with HostConfigError', () => {
      for (const badUrl of [
        'javascript:alert(1)',
        'data:text/plain,hello',
        'file:///etc/passwd',
        '//evil.example.com/api/dbl',
        '/api/dbl\r\nInjected: true',
        'not a valid url',
        123,
      ]) {
        expect(() =>
          validateHostConfig({ dblBridgeUrl: badUrl }, 'https://eda.example.com'),
        ).toThrow(HostConfigError);
      }
    });
  });
});
