import type {
  ProjectDescriptor,
  ProjectLibraryEntry,
  ProjectLibraryTable,
} from '@kicad-web-gui/protocol';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const LIB_TABLE_DEFS: ReadonlyArray<{
  filename: string;
  kind: ProjectLibraryTable['kind'];
  expectedRoot: string;
  memberPattern: RegExp;
}> = [
  {
    filename: 'sym-lib-table',
    kind: 'sym',
    expectedRoot: 'sym_lib_table',
    memberPattern: /^[^.~#/][^/]*\.kicad_sym$/i,
  },
  {
    filename: 'fp-lib-table',
    kind: 'fp',
    expectedRoot: 'fp_lib_table',
    memberPattern: /^[^.~#/][^/]*\.kicad_mod$/i,
  },
  {
    filename: 'design-block-lib-table',
    kind: 'design-block',
    expectedRoot: 'design_block_lib_table',
    memberPattern: /^[^.~#/][^/]*\.kicad_block\/[^/]+\.kicad_(?:sch|pcb)$/i,
  },
];

const EXPLORER_HIDDEN_SUFFIX_RE = /(?:-backups|\.pretty|\.kicad_(?:block|blocks|symdir))$/i;
const STANDALONE_DOC_RE = /\.(?:kicad_sch|kicad_pcb|kicad_sym|kicad_mod)$/i;
const PROJECT_CHOICE_DOC_RE = /\.(?:kicad_sch|kicad_pcb)$/i;
const EXTERNAL_URI_RE = /^(?:\/|[a-z][\w+.-]*:)|\$\{|\$\(/i;

function directoryOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(0, idx + 1) : '';
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function stripExtension(filename: string): string {
  const idx = filename.lastIndexOf('.');
  return idx > 0 ? filename.slice(0, idx) : filename;
}

function* tokenizeSExpr(text: string): Generator<string> {
  const tokenRe = /"(?:\\.|[^"\\])*"|[()]|[^\s()"]+/gs;
  for (const match of text.matchAll(tokenRe)) {
    yield match[0];
  }
}

/**
 * Returns false for files/directories that should be hidden in the Explorer tree
 * (dotfiles, lock/temp files, autosaves, `-backups`, `.pretty`, `.kicad_block(s)`, `.kicad_symdir`).
 */
export function isExplorerVisiblePath(path: string): boolean {
  if (!path) {
    return false;
  }
  return !path.split('/').some(
    (part) =>
      part.length === 0 ||
      part.startsWith('.') ||
      /^[~#]|^_autosave-/i.test(part) ||
      EXPLORER_HIDDEN_SUFFIX_RE.test(part),
  );
}

/**
 * Finds selectable project entrypoints in a working copy:
 * `.kicad_pro` manifests if present, otherwise standalone `.kicad_sch` / `.kicad_pcb` files.
 */
export function findProjectChoices(files: ReadonlyMap<string, Uint8Array>): string[] {
  const paths = [...files.keys()].filter(isExplorerVisiblePath).sort();
  const manifests = paths.filter((p) => /\.kicad_pro$/i.test(p));
  if (manifests.length > 0) {
    return manifests;
  }
  return paths.filter((p) => PROJECT_CHOICE_DOC_RE.test(p));
}

/**
 * Resolves a project-local URI (supporting `${KIPRJMOD}`) into a normalized project-relative POSIX path,
 * or returns `null` if the URI is external or escapes the project root.
 */
export function resolveProjectUri(
  baseDir: string,
  uri: string,
  projectDir: string = baseDir,
): string | null {
  if (typeof uri !== 'string') {
    return null;
  }
  const raw = uri.replaceAll('\\', '/').trim();
  const hasKiprjmod = /^\$\{KIPRJMOD\}(?:\/|$)/.test(raw);
  const ref = raw.replace(/^\$\{KIPRJMOD\}(?:\/|$)/, '');

  if (EXTERNAL_URI_RE.test(ref)) {
    return null;
  }
  if (!ref) {
    if (!hasKiprjmod) {
      return null;
    }
    const rootParts = projectDir.split('/').filter(Boolean);
    return rootParts.length > 0 ? rootParts.join('/') : null;
  }

  const startDir = hasKiprjmod ? projectDir : baseDir;
  const parts = startDir.split('/').filter(Boolean);
  for (const part of ref.split('/')) {
    if (part === '..') {
      if (parts.length === 0) {
        return null;
      }
      parts.pop();
    } else if (part && part !== '.') {
      if (part === '__proto__' || part === 'constructor' || part === 'prototype') {
        return null;
      }
      parts.push(part);
    }
  }
  return parts.join('/');
}

function parseLibTableRows(bytes: Uint8Array, expectedRoot: string): Array<Map<string, string | boolean>> {
  const text = utf8Decoder.decode(bytes);
  const stack: Array<Array<string | boolean>> = [];
  const rows: Array<Map<string, string | boolean>> = [];
  let currentForm: Array<string | boolean> | undefined;
  let currentRow: Map<string, string | boolean> | null = null;
  let rootName: string | undefined;

  for (const token of tokenizeSExpr(text)) {
    if (token === '(') {
      const next: Array<string | boolean> = [];
      stack.push(next);
      currentForm = next;
    } else if (token === ')') {
      if (stack.length === 0) {
        throw new Error('Unexpected closing parenthesis in library table.');
      }
      if (stack.length === 3 && currentRow && currentForm && typeof currentForm[0] === 'string') {
        currentRow.set(currentForm[0], currentForm[1] ?? true);
      } else if (stack.length === 2 && currentRow) {
        if (typeof currentRow.get('name') !== 'string' || typeof currentRow.get('uri') !== 'string') {
          throw new Error('Library table entry missing required "name" or "uri".');
        }
        rows.push(currentRow);
        currentRow = null;
      }
      stack.pop();
      currentForm = stack[stack.length - 1];
    } else {
      if (!currentForm) {
        throw new Error('Unexpected token outside S-expression form in library table.');
      }
      const value = token.startsWith('"')
        ? token.slice(1, -1).replace(/\\(["\\])/g, '$1')
        : token;
      currentForm.push(value);
      if (currentForm.length === 1 && stack.length === 1) {
        rootName = value;
      }
      if (currentForm.length === 1 && stack.length === 2 && value === 'lib') {
        currentRow = new Map<string, string | boolean>();
      }
    }
  }

  if (stack.length !== 0 || rootName !== expectedRoot) {
    throw new Error(`Invalid library table root: expected "${expectedRoot}", got "${String(rootName)}".`);
  }
  return rows;
}

/**
 * Parses `sym-lib-table`, `fp-lib-table`, and `design-block-lib-table` in `projectDir`,
 * resolving `${KIPRJMOD}` paths, nested `Table` includes, and cycle detection.
 */
export function parseProjectLibraryTables(
  files: ReadonlyMap<string, Uint8Array>,
  projectDir: string,
): ProjectLibraryTable[] {
  const result: ProjectLibraryTable[] = [];
  const allFilePaths = [...files.keys()];

  for (const def of LIB_TABLE_DEFS) {
    const rootPath = `${projectDir}${def.filename}`;
    if (!files.has(rootPath)) {
      continue;
    }

    const table: ProjectLibraryTable = {
      path: rootPath,
      kind: def.kind,
      entries: [],
    };
    result.push(table);

    const seen = new Set<string>([rootPath]);

    const readTable = (tablePath: string, target: { entries: ProjectLibraryEntry[]; error?: string; status?: ProjectLibraryEntry['status'] }): void => {
      const tableBytes = files.get(tablePath);
      if (!tableBytes) {
        target.error = `Missing library table: ${tablePath}`;
        return;
      }
      let rows: Array<Map<string, string | boolean>>;
      try {
        rows = parseLibTableRows(tableBytes, def.expectedRoot);
      } catch (err) {
        target.error = err instanceof Error ? err.message : 'Failed to parse library table.';
        if ('status' in target) {
          target.status = 'error';
        }
        return;
      }

      for (const row of rows) {
        const name = String(row.get('name'));
        const uri = String(row.get('uri'));
        const isTable = row.get('type') === 'Table';
        const localPath = resolveProjectUri(
          isTable ? directoryOf(tablePath) : projectDir,
          uri,
          projectDir,
        );
        const members = localPath
          ? allFilePaths
              .filter(
                (p) =>
                  p.startsWith(`${localPath}/`) &&
                  def.memberPattern.test(p.slice(localPath.length + 1)),
              )
              .sort()
          : [];

        const disabledVal = row.get('disabled');
        const disabled =
          row.has('disabled') &&
          disabledVal !== 'false' &&
          disabledVal !== '0';

        let status: ProjectLibraryEntry['status'] = '';
        if (!localPath) {
          status = 'external';
        } else if (!files.has(localPath) && members.length === 0) {
          status = 'missing';
        }

        const entry: ProjectLibraryEntry = {
          name,
          uri,
          localPath,
          members,
          disabled,
          status,
        };
        target.entries.push(entry);

        if (isTable && localPath && files.has(localPath)) {
          if (seen.has(localPath)) {
            entry.status = 'cycle';
          } else {
            seen.add(localPath);
            entry.entries = [];
            readTable(localPath, {
              entries: entry.entries,
              set error(_msg: string | undefined) {
                entry.status = 'error';
              },
              set status(st: ProjectLibraryEntry['status']) {
                entry.status = st;
              },
            });
          }
        }
      }
    };

    readTable(rootPath, table);
  }

  return result;
}

/**
 * Produces a `ProjectDescriptor` from a `.kicad_pro` manifest or a standalone KiCad document.
 */
export function describeProject(
  files: ReadonlyMap<string, Uint8Array>,
  entryPath: string,
  projectId?: string,
  name?: string,
): ProjectDescriptor {
  const fallbackName = stripExtension(basenameOf(entryPath));
  const resolvedId = projectId ?? entryPath;
  const resolvedName = name ?? fallbackName;

  if (!/\.kicad_pro$/i.test(entryPath)) {
    if (!STANDALONE_DOC_RE.test(entryPath)) {
      throw new Error(`Unsupported project entry path "${entryPath}".`);
    }
    return {
      id: resolvedId,
      name: resolvedName,
      manifestPath: entryPath,
      rootDocuments: [entryPath],
      firstDocument: entryPath,
      settingsFiles: [],
      libraryTables: [],
    };
  }

  const rawBytes = files.get(entryPath);
  if (!rawBytes) {
    throw new Error(`Project manifest "${entryPath}" was not found in workspace.`);
  }

  let config: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(utf8Decoder.decode(rawBytes));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Project manifest JSON root must be an object.');
    }
    config = parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Failed to parse project file "${entryPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const dir = directoryOf(entryPath);
  const stem = entryPath.slice(0, -'.kicad_pro'.length);
  const conventionalSch = `${stem}.kicad_sch`;
  const conventionalBoard = `${stem}.kicad_pcb`;

  const schematicSection = config.schematic as Record<string, unknown> | undefined;
  const pcbnewSection = config.pcbnew as Record<string, unknown> | undefined;
  const topLevelSheets = Array.isArray(schematicSection?.top_level_sheets)
    ? schematicSection.top_level_sheets
    : [];

  const rootSet = new Set<string>();
  for (const sheetEntry of topLevelSheets) {
    if (
      typeof sheetEntry === 'object' &&
      sheetEntry !== null &&
      typeof (sheetEntry as { filename?: unknown }).filename === 'string'
    ) {
      const resolved = resolveProjectUri(dir, (sheetEntry as { filename: string }).filename, dir);
      if (resolved) {
        rootSet.add(resolved);
      }
    }
  }

  const rootDocuments = [...rootSet];
  if (rootDocuments.length === 0 && files.has(conventionalSch)) {
    rootDocuments.push(conventionalSch);
  }
  if (!rootDocuments.some((p) => files.has(p)) && files.has(conventionalSch) && !rootDocuments.includes(conventionalSch)) {
    rootDocuments.push(conventionalSch);
  }
  if (files.has(conventionalBoard) && !rootDocuments.includes(conventionalBoard)) {
    rootDocuments.push(conventionalBoard);
  }

  const settingsSet = new Set<string>([entryPath]);
  if (files.has(`${stem}.kicad_dru`)) {
    settingsSet.add(`${stem}.kicad_dru`);
  }

  const ngspiceSection = schematicSection?.ngspice as Record<string, unknown> | undefined;
  for (const ref of [
    schematicSection?.page_layout_descr_file,
    pcbnewSection?.page_layout_descr_file,
    ngspiceSection?.workbook_filename,
  ]) {
    if (typeof ref === 'string') {
      const local = resolveProjectUri(dir, ref, dir);
      if (local && files.has(local)) {
        settingsSet.add(local);
      }
    }
  }

  const firstDocument =
    rootDocuments.includes(conventionalSch) && files.has(conventionalSch)
      ? conventionalSch
      : rootDocuments.find((p) => files.has(p)) ?? null;

  return {
    id: resolvedId,
    name: resolvedName,
    manifestPath: entryPath,
    rootDocuments,
    firstDocument,
    settingsFiles: [...settingsSet],
    libraryTables: parseProjectLibraryTables(files, dir),
  };
}

/**
 * Extracts direct child `(sheet ... (uuid ...))` UUIDs from a `.kicad_sch` S-expression file.
 */
export function extractSheetChildUuids(bytes: Uint8Array | undefined): Set<string> {
  const ids = new Set<string>();
  if (!bytes || bytes.length === 0) {
    return ids;
  }

  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const fields: string[] = [];

  for (const token of tokenizeSExpr(text)) {
    if (token === '(') {
      fields.push('');
    } else if (token === ')') {
      fields.pop();
    } else if (fields.length > 0 && fields[fields.length - 1] === '') {
      fields[fields.length - 1] = token;
    } else if (
      fields.length === 3 &&
      fields[0] === 'kicad_sch' &&
      fields[1] === 'sheet' &&
      fields[2] === 'uuid'
    ) {
      ids.add(token.replace(/^"|"$/g, ''));
    }
  }

  return ids;
}

export interface RawSheetRecord {
  file: string;
  depth: number;
  path: string;
  parent: string;
  page: string;
  name?: string;
}

export type SheetHierarchyNode = RawSheetRecord & {
  ambiguous: boolean;
  children: SheetHierarchyNode[];
};

/**
 * Builds a schematic sheet hierarchy from raw sheet records, disambiguating
 * colliding parent paths (such as `"/"`) via direct child sheet UUIDs in parent files.
 */
export function buildSheetHierarchy(
  sheets: RawSheetRecord[],
  idsForFile: (file: string) => Set<string>,
): {
  roots: Array<RawSheetRecord & { ambiguous: boolean; children: RawSheetRecord[] }>;
  unresolved: Array<RawSheetRecord & { ambiguous: boolean; children: RawSheetRecord[] }>;
} {
  const roots: SheetHierarchyNode[] = [];
  const unresolved: SheetHierarchyNode[] = [];
  const byPath = new Map<string, SheetHierarchyNode[]>();

  const nodes: SheetHierarchyNode[] = sheets.map((sheet) => ({
    ...sheet,
    ambiguous: false,
    children: [],
  }));

  for (const row of nodes) {
    let bucket = byPath.get(row.path);
    if (!bucket) {
      bucket = [];
      byPath.set(row.path, bucket);
    }
    bucket.push(row);
  }

  for (const row of nodes) {
    const siblings = byPath.get(row.path) ?? [];
    row.ambiguous = siblings.some((s) => s !== row && s.file === row.file);

    if (!row.parent) {
      roots.push(row);
      continue;
    }

    let parents = (byPath.get(row.parent) ?? []).filter((p) => p.depth === row.depth - 1);
    if (parents.length > 1) {
      const pathSegments = row.path.split('/').filter(Boolean);
      const uuid = pathSegments[pathSegments.length - 1] ?? '';
      parents = parents.filter((p) => idsForFile(p.file).has(uuid));
    }

    if (parents.length === 1) {
      parents[0].children.push(row);
    } else {
      unresolved.push(row);
    }
  }

  return { roots, unresolved };
}
