import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import type {
  LibraryImportSummary,
  LibrarySourceConfig,
  LibrarySourceScope,
} from '@kicad-web-gui/protocol';
import { useProfileStore, useWorkspaceStore } from '@kicad-web-gui/core';
import { Icon } from './Icons';
import { ModalFrame } from './Dialogs';
import { WorkbenchContext, useI18n } from '../workbench-context';

export type LibraryFormatFilter = 'all' | 'sym' | 'fp' | 'sqlite' | 'http';
type LibraryGroupMode = 'type' | 'folder' | 'none';
type LibrarySortKey = 'name' | 'format' | 'items' | 'status';
type LibraryTypeGroupKey = 'sym' | 'fp' | 'sqlite' | 'http' | 'table' | 'other';

const TYPE_GROUP_ORDER: readonly LibraryTypeGroupKey[] = [
  'sym',
  'fp',
  'sqlite',
  'http',
  'table',
  'other',
];

function classifySourceTypeGroup(src: LibrarySourceConfig): LibraryTypeGroupKey {
  if (src.format === 'sym_lib_table' || src.format === 'fp_lib_table') {
    return 'table';
  }
  if (
    src.kind === 'kicad_sym' ||
    src.kind === 'kicad_lib' ||
    src.format === 'kicad_sym' ||
    src.format === 'kicad_lib' ||
    src.format === 'kicad_sch_embedded'
  ) {
    return 'sym';
  }
  if (
    src.kind === 'kicad_pretty' ||
    src.format === 'kicad_pretty' ||
    src.format === 'kicad_mod'
  ) {
    return 'fp';
  }
  if (
    src.kind === 'sqlite_dbl' ||
    src.format === 'sqlite_dbl' ||
    src.format === 'sqlite_auto' ||
    src.format === 'postgres_dbl' ||
    src.format === 'mysql_dbl' ||
    src.format === 'odbc_dbl'
  ) {
    return 'sqlite';
  }
  if (src.kind === 'http' || src.format === 'http' || src.format === 'httplib') {
    return 'http';
  }
  return 'other';
}

function typeGroupLabel(key: LibraryTypeGroupKey, t: (k: string) => string): string {
  switch (key) {
    case 'sym':
      return t('libraryManager.groupSymbols');
    case 'fp':
      return t('libraryManager.groupFootprints');
    case 'sqlite':
      return t('libraryManager.groupSqlite');
    case 'http':
      return t('libraryManager.groupHttp');
    case 'table':
      return t('libraryManager.groupTables');
    case 'other':
    default:
      return t('libraryManager.groupOther');
  }
}

function classifySourceFolderGroup(src: LibrarySourceConfig, standaloneLabel: string): string {
  const raw = (src.location ?? '').replaceAll('\\', '/').trim();
  if (!raw) return standaloneLabel;
  if (/^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).host || raw;
    } catch {
      return raw;
    }
  }
  const parts = raw.split('/').filter(Boolean);
  if (parts.length <= 1) {
    return standaloneLabel;
  }
  // If path is "root/lib.kicad_sym" or "root/sub/SMD.pretty", group by folder path without filename/.pretty leaf
  const dirParts = parts.slice(0, -1);
  if (dirParts.length > 1 && /\.pretty$/i.test(dirParts[dirParts.length - 1])) {
    dirParts.pop();
  }
  return dirParts.join('/') || parts[0];
}

export interface LibraryManagerDialogProps {
  initialScope?: LibrarySourceScope;
  onClose?: () => void;
}

interface DropFileSystemHandleLike {
  kind: 'file' | 'directory';
  name: string;
  getFile?: () => Promise<File>;
}

interface DropFileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
  file?: (cb: (file: File) => void, errCb?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      cb: (entries: DropFileSystemEntryLike[]) => void,
      errCb?: (err: unknown) => void,
    ) => void;
  };
}

type DataTransferItemWithHandles = Omit<DataTransferItem, 'webkitGetAsEntry'> & {
  getAsFileSystemHandle?: () => Promise<DropFileSystemHandleLike | null>;
  webkitGetAsEntry?: () => DropFileSystemEntryLike | null;
};

async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return await file.text();
  }
  if (typeof file.arrayBuffer === 'function') {
    return new TextDecoder().decode(await file.arrayBuffer());
  }
  return '';
}

function attachRelativePath(file: File, relPath: string): File {
  const normalized = relPath.replace(/^\/+/, '');
  if (!normalized) return file;
  try {
    if (!('webkitRelativePath' in file) || !(file as File & { webkitRelativePath?: string }).webkitRelativePath) {
      Object.defineProperty(file, 'webkitRelativePath', {
        value: normalized,
        configurable: true,
      });
    }
  } catch {
    // Ignore read-only webkitRelativePath in environments where it cannot be redefined
  }
  return file;
}

async function collectFilesFromEntry(
  entry: DropFileSystemEntryLike,
  prefix: string,
  out: File[],
): Promise<void> {
  const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile && typeof entry.file === 'function') {
    const file = await new Promise<File>((resolve, reject) => {
      entry.file!(resolve, reject);
    }).catch(() => null);
    if (file) {
      out.push(attachRelativePath(file, relPath));
    }
    return;
  }

  if (entry.isDirectory && typeof entry.createReader === 'function') {
    const reader = entry.createReader();
    const children: DropFileSystemEntryLike[] = [];
    while (true) {
      const batch = await new Promise<DropFileSystemEntryLike[]>((resolve, reject) => {
        reader.readEntries(resolve, reject);
      }).catch(() => [] as DropFileSystemEntryLike[]);
      if (batch.length === 0) break;
      children.push(...batch);
    }
    for (const child of children) {
      await collectFilesFromEntry(child, relPath, out);
    }
  }
}

function matchesFormatFilter(src: LibrarySourceConfig, filter: LibraryFormatFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'sym') {
    return (
      src.kind === 'kicad_sym' ||
      src.kind === 'kicad_lib' ||
      src.format === 'kicad_sym' ||
      src.format === 'kicad_lib' ||
      src.format === 'kicad_sch_embedded' ||
      src.format === 'sym_lib_table'
    );
  }
  if (filter === 'fp') {
    return (
      src.kind === 'kicad_pretty' ||
      src.format === 'kicad_pretty' ||
      src.format === 'kicad_mod' ||
      src.format === 'fp_lib_table'
    );
  }
  if (filter === 'sqlite') {
    return (
      src.kind === 'sqlite_dbl' ||
      src.format === 'sqlite_dbl' ||
      src.format === 'sqlite_auto' ||
      src.format === 'postgres_dbl' ||
      src.format === 'mysql_dbl' ||
      src.format === 'odbc_dbl'
    );
  }
  return (
    src.kind === 'http' ||
    src.format === 'http' ||
    src.format === 'httplib'
  );
}

function formatBadgeLabel(
  src: LibrarySourceConfig,
  t: (key: string) => string,
): { label: string; badgeClass: string } {
  switch (src.format) {
    case 'kicad_lib':
      return { label: t('libraryManager.fmtSymLegacy'), badgeClass: 'sym-legacy' };
    case 'kicad_sym':
      return { label: t('libraryManager.fmtSym'), badgeClass: 'sym' };
    case 'kicad_sch_embedded':
      return { label: t('libraryManager.fmtEmbed'), badgeClass: 'embed' };
    case 'kicad_pretty':
    case 'kicad_mod':
      return { label: t('libraryManager.fmtFp'), badgeClass: 'fp' };
    case 'postgres_dbl':
      return { label: t('libraryManager.fmtPgDbl'), badgeClass: 'dbl pg' };
    case 'mysql_dbl':
      return { label: t('libraryManager.fmtMysqlDbl'), badgeClass: 'dbl mysql' };
    case 'odbc_dbl':
      return { label: t('libraryManager.fmtOdbcDbl'), badgeClass: 'dbl odbc' };
    case 'sqlite_dbl':
    case 'sqlite_auto':
      return { label: t('libraryManager.fmtDbl'), badgeClass: 'dbl' };
    case 'http':
    case 'httplib':
      return { label: t('libraryManager.fmtHttp'), badgeClass: 'http' };
    case 'sym_lib_table':
    case 'fp_lib_table':
      return { label: t('libraryManager.fmtTable'), badgeClass: 'table' };
    case 'folder':
      return { label: t('libraryManager.fmtFolder'), badgeClass: 'folder' };
    default:
      break;
  }

  switch (src.kind) {
    case 'kicad_lib':
      return { label: t('libraryManager.fmtSymLegacy'), badgeClass: 'sym-legacy' };
    case 'kicad_sym':
      return { label: t('libraryManager.fmtSym'), badgeClass: 'sym' };
    case 'kicad_pretty':
      return { label: t('libraryManager.fmtFp'), badgeClass: 'fp' };
    case 'sqlite_dbl':
      return { label: t('libraryManager.fmtDbl'), badgeClass: 'dbl' };
    case 'http':
      return { label: t('libraryManager.fmtHttp'), badgeClass: 'http' };
    case 'folder':
      return { label: t('libraryManager.fmtFolder'), badgeClass: 'folder' };
  }
}

function statusBadgeInfo(
  src: LibrarySourceConfig,
  t: (key: string) => string,
): { label: string; className: string } {
  const effectiveStatus = !src.enabled ? 'disabled' : (src.status ?? 'ready');
  switch (effectiveStatus) {
    case 'needs_db':
      return { label: t('libraryManager.statusNeedsDb'), className: 'needs-db' };
    case 'needs_bridge':
      return { label: t('libraryManager.statusNeedsBridge'), className: 'needs-bridge' };
    case 'needs_reconnect':
      return { label: t('libraryManager.statusNeedsReconnect'), className: 'needs-reconnect' };
    case 'missing_local':
      return { label: t('libraryManager.statusMissingLocal'), className: 'missing-local' };
    case 'indexing':
      return { label: t('libraryManager.statusIndexing'), className: 'indexing' };
    case 'disabled':
      return { label: t('libraryManager.statusDisabled'), className: 'disabled' };
    case 'error':
      return { label: t('libraryManager.statusError'), className: 'error' };
    case 'ready':
    default:
      return { label: t('libraryManager.statusReady'), className: 'ready' };
  }
}

function isSqliteDbFile(fileName: string): boolean {
  return /\.(?:sqlite|db|sqlite3)$/i.test(fileName);
}

function isSqliteRelatedFile(fileName: string): boolean {
  return /\.(?:sqlite|db|sqlite3|kicad_dbl)$/i.test(fileName);
}

export const LibraryManagerDialog: React.FC<LibraryManagerDialogProps> = ({
  initialScope = 'global',
  onClose = () => {},
}) => {
  const { t } = useI18n();
  const workbench = useContext(WorkbenchContext);
  const activeTab = workbench?.activeTab ?? null;

  const services = useWorkspaceStore((s) => s.services);
  const projects = useWorkspaceStore((s) => s.projects);
  const profileLibraries = useProfileStore((s) => s.profile.libraries);
  const updateProfile = useProfileStore((s) => s.updateProfile);
  const libraryManager = services?.libraryManager;

  const [libVersion, setLibVersion] = useState(0);
  const [scopeTab, setScopeTab] = useState<LibrarySourceScope>(initialScope);
  const [formatFilter, setFormatFilter] = useState<LibraryFormatFilter>('all');
  const [groupMode, setGroupMode] = useState<LibraryGroupMode>('type');
  const [sortBy, setSortBy] = useState<LibrarySortKey>('name');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [dismissedSummaryTs, setDismissedSummaryTs] = useState<string | null>(null);

  // Drag & Drop state
  const dragCounterRef = useRef(0);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  // Inline rename state
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  // Inline SQLite drawer state
  const [activeDrawer, setActiveDrawer] = useState<'none' | 'sqlite' | 'http'>('none');
  const [sqliteAttachSourceId, setSqliteAttachSourceId] = useState<string | null>(null);
  const [sqliteNickname, setSqliteNickname] = useState('');
  const [sqliteFiles, setSqliteFiles] = useState<File[]>([]);

  // Inline HTTP drawer state
  const [httpNickname, setHttpNickname] = useState('');
  const [httpUrl, setHttpUrl] = useState('');
  const [httpToken, setHttpToken] = useState('');
  const [httpAuthScheme, setHttpAuthScheme] = useState<'Token' | 'Bearer'>('Token');

  // Hidden file input refs
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const sqliteInputRef = useRef<HTMLInputElement | null>(null);
  const httplibInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setScopeTab(initialScope);
  }, [initialScope]);

  useEffect(() => {
    if (!libraryManager?.subscribe) return;
    return libraryManager.subscribe(() => setLibVersion((v) => v + 1));
  }, [libraryManager]);

  const allSources = useMemo<LibrarySourceConfig[]>(() => {
    void libVersion;
    if (libraryManager) {
      return libraryManager.getSources();
    }
    return profileLibraries;
  }, [libraryManager, libVersion, profileLibraries]);

  const globalSources = useMemo(
    () => allSources.filter((s) => s.scope === 'global'),
    [allSources],
  );
  const projectSources = useMemo(
    () => allSources.filter((s) => s.scope === 'project'),
    [allSources],
  );

  const activeProjectName = useMemo(() => {
    if (activeTab) {
      const proj = projects.get(activeTab.projectId);
      if (proj) return proj.descriptor.name;
    }
    const first = projects.values().next();
    return first.done ? null : first.value.descriptor.name;
  }, [activeTab, projects]);

  const scopedSources = scopeTab === 'global' ? globalSources : projectSources;

  const filteredSources = useMemo(() => {
    const q = searchQuery.trim().toLocaleLowerCase();
    const matched = scopedSources.filter((src) => {
      if (!matchesFormatFilter(src, formatFilter)) return false;
      if (!q) return true;
      const hay = [
        src.name,
        src.location ?? '',
        src.description ?? '',
        src.format ?? '',
        src.kind,
      ]
        .join(' ')
        .toLocaleLowerCase();
      return hay.includes(q);
    });

    const dir = sortDir === 'asc' ? 1 : -1;
    matched.sort((a, b) => {
      let cmp = 0;
      if (sortBy === 'items') {
        cmp = (a.itemCount ?? 0) - (b.itemCount ?? 0);
      } else if (sortBy === 'format') {
        cmp = (a.format ?? a.kind).localeCompare(b.format ?? b.kind, undefined, {
          numeric: true,
          sensitivity: 'base',
        });
      } else if (sortBy === 'status') {
        const sa = !a.enabled ? 'disabled' : (a.status ?? 'ready');
        const sb = !b.enabled ? 'disabled' : (b.status ?? 'ready');
        cmp = sa.localeCompare(sb, undefined, { sensitivity: 'base' });
      } else {
        cmp = a.name.localeCompare(b.name, undefined, {
          numeric: true,
          sensitivity: 'base',
        });
      }
      if (cmp !== 0) return cmp * dir;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });

    return matched;
  }, [scopedSources, formatFilter, searchQuery, sortBy, sortDir]);

  const groupedSources = useMemo<
    Array<{
      key: string;
      label: string;
      sources: LibrarySourceConfig[];
      totalItems: number;
    }>
  >(() => {
    if (groupMode === 'none') {
      return [
        {
          key: '__all__',
          label: '',
          sources: filteredSources,
          totalItems: filteredSources.reduce((acc, s) => acc + (s.itemCount ?? 0), 0),
        },
      ];
    }

    if (groupMode === 'type') {
      const buckets = new Map<LibraryTypeGroupKey, LibrarySourceConfig[]>();
      for (const src of filteredSources) {
        const key = classifySourceTypeGroup(src);
        let list = buckets.get(key);
        if (!list) {
          list = [];
          buckets.set(key, list);
        }
        list.push(src);
      }
      const out: Array<{
        key: string;
        label: string;
        sources: LibrarySourceConfig[];
        totalItems: number;
      }> = [];
      for (const key of TYPE_GROUP_ORDER) {
        const list = buckets.get(key);
        if (!list || list.length === 0) continue;
        out.push({
          key: `type:${key}`,
          label: typeGroupLabel(key, t),
          sources: list,
          totalItems: list.reduce((acc, s) => acc + (s.itemCount ?? 0), 0),
        });
      }
      return out;
    }

    const standaloneLabel = t('libraryManager.groupStandaloneFiles');
    const folderBuckets = new Map<string, LibrarySourceConfig[]>();
    for (const src of filteredSources) {
      const folderKey = classifySourceFolderGroup(src, standaloneLabel);
      let list = folderBuckets.get(folderKey);
      if (!list) {
        list = [];
        folderBuckets.set(folderKey, list);
      }
      list.push(src);
    }
    return Array.from(folderBuckets.entries())
      .sort(([a], [b]) => {
        if (a === standaloneLabel && b !== standaloneLabel) return 1;
        if (b === standaloneLabel && a !== standaloneLabel) return -1;
        return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
      })
      .map(([folderKey, list]) => ({
        key: `folder:${folderKey}`,
        label: folderKey,
        sources: list,
        totalItems: list.reduce((acc, s) => acc + (s.itemCount ?? 0), 0),
      }));
  }, [filteredSources, groupMode, t]);

  const toggleSort = (key: LibrarySortKey) => {
    if (sortBy === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(key);
      setSortDir(key === 'items' ? 'desc' : 'asc');
    }
  };

  const toggleGroupCollapsed = (groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  const handleToggleGroupEnabled = async (
    sources: LibrarySourceConfig[],
    enabled: boolean,
  ) => {
    const targets = sources.filter((s) => !s.readonly && s.enabled !== enabled);
    if (targets.length === 0) return;
    setErrorMsg(null);
    if (libraryManager) {
      setBusyAction(true);
      try {
        for (const src of targets) {
          await libraryManager.setSourceEnabled(src.id, enabled);
        }
        syncGlobalSourcesToProfile();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(false);
      }
      return;
    }
    const targetIds = new Set(targets.map((s) => s.id));
    updateProfile({
      libraries: profileLibraries.map((item) =>
        targetIds.has(item.id)
          ? { ...item, enabled, status: enabled ? 'ready' : 'disabled' }
          : item,
      ),
    });
  };

  const handleRemoveGroup = async (sources: LibrarySourceConfig[]) => {
    const targets = sources.filter((s) => !s.readonly);
    if (targets.length === 0) return;
    setErrorMsg(null);
    if (libraryManager) {
      setBusyAction(true);
      try {
        for (const src of targets) {
          await libraryManager.removeSource(src.id);
        }
        syncGlobalSourcesToProfile();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(false);
      }
      return;
    }
    const targetIds = new Set(targets.map((s) => s.id));
    updateProfile({
      libraries: profileLibraries.filter((item) => !targetIds.has(item.id)),
    });
  };

  const summary: LibraryImportSummary | null = useMemo(() => {
    void libVersion;
    return libraryManager?.getLastImportSummary?.() ?? null;
  }, [libraryManager, libVersion]);

  const showSummary = Boolean(summary && summary.timestamp !== dismissedSummaryTs);

  const totalSourcesCount = scopedSources.length;
  const totalItemsCount = useMemo(
    () => scopedSources.reduce((acc, s) => acc + (s.itemCount ?? 0), 0),
    [scopedSources],
  );

  const syncGlobalSourcesToProfile = () => {
    if (!libraryManager) return;
    const globals = libraryManager.getSources().filter((s) => s.scope === 'global');
    useProfileStore.getState().updateProfile({ libraries: globals });
  };

  const attachTargetSource = useMemo(
    () => (sqliteAttachSourceId ? globalSources.find((s) => s.id === sqliteAttachSourceId) ?? null : null),
    [sqliteAttachSourceId, globalSources],
  );

  const openSqliteDrawer = (attachSource?: LibrarySourceConfig) => {
    setErrorMsg(null);
    setActiveDrawer('sqlite');
    setSqliteAttachSourceId(attachSource?.id ?? null);
    setSqliteNickname(attachSource ? attachSource.name : '');
    setSqliteFiles([]);
  };

  const openHttpDrawer = () => {
    setErrorMsg(null);
    setActiveDrawer((prev) => (prev === 'http' ? 'none' : 'http'));
  };

  const handleAddFolder = async () => {
    setErrorMsg(null);
    if (
      libraryManager?.addFolderFromPicker &&
      typeof window !== 'undefined' &&
      'showDirectoryPicker' in window
    ) {
      setBusyAction(true);
      try {
        await libraryManager.addFolderFromPicker();
        syncGlobalSourcesToProfile();
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setBusyAction(false);
      }
      return;
    }
    folderInputRef.current?.click();
  };

  const handleAddFiles = async () => {
    setErrorMsg(null);
    if (
      libraryManager?.addFilesFromPicker &&
      typeof window !== 'undefined' &&
      'showOpenFilePicker' in window
    ) {
      setBusyAction(true);
      try {
        await libraryManager.addFilesFromPicker();
        syncGlobalSourcesToProfile();
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setBusyAction(false);
      }
      return;
    }
    filesInputRef.current?.click();
  };

  const handleFilesInputChange = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || !libraryManager?.addFilesFromInput) return;
    setErrorMsg(null);
    setBusyAction(true);
    try {
      await libraryManager.addFilesFromInput(fileList);
      syncGlobalSourcesToProfile();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleSqliteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!libraryManager || sqliteFiles.length === 0) return;
    setErrorMsg(null);
    setBusyAction(true);
    try {
      if (sqliteAttachSourceId) {
        if (libraryManager.attachSqliteToSource) {
          await libraryManager.attachSqliteToSource(sqliteAttachSourceId, sqliteFiles);
        } else if (libraryManager.addSqliteFromInput) {
          await libraryManager.addSqliteFromInput(sqliteFiles, {
            attachToSourceId: sqliteAttachSourceId,
          });
        } else if (libraryManager.addFilesFromInput) {
          await libraryManager.addFilesFromInput(sqliteFiles);
        }
      } else if (libraryManager.addSqliteFromInput) {
        await libraryManager.addSqliteFromInput(sqliteFiles, {
          nickname: sqliteNickname.trim() || undefined,
        });
      } else if (libraryManager.addFilesFromInput) {
        await libraryManager.addFilesFromInput(sqliteFiles);
      }
      syncGlobalSourcesToProfile();
      setActiveDrawer('none');
      setSqliteAttachSourceId(null);
      setSqliteNickname('');
      setSqliteFiles([]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleLoadHttplibFile = async (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!file) return;
    setErrorMsg(null);
    try {
      const text = await readFileText(file);
      const parsed = JSON.parse(text) as {
        name?: unknown;
        root_url?: unknown;
        token?: unknown;
        auth_scheme?: unknown;
        source?: {
          root_url?: unknown;
          token?: unknown;
          auth_scheme?: unknown;
        };
      };
      const fileStem = file.name.replace(/\.kicad_httplib$/i, '').replace(/\.json$/i, '');
      const parsedName = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : fileStem;
      const parsedUrl =
        typeof parsed.source?.root_url === 'string'
          ? parsed.source.root_url
          : typeof parsed.root_url === 'string'
            ? parsed.root_url
            : '';
      const parsedToken =
        typeof parsed.source?.token === 'string'
          ? parsed.source.token
          : typeof parsed.token === 'string'
            ? parsed.token
            : '';
      const rawScheme =
        typeof parsed.source?.auth_scheme === 'string'
          ? parsed.source.auth_scheme
          : typeof parsed.auth_scheme === 'string'
            ? parsed.auth_scheme
            : '';
      setHttpNickname(parsedName);
      setHttpUrl(parsedUrl);
      setHttpToken(parsedToken);
      setHttpAuthScheme(rawScheme.toLowerCase() === 'bearer' ? 'Bearer' : 'Token');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleHttpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!libraryManager?.addHttpSource) return;
    const trimmedUrl = httpUrl.trim();
    if (!trimmedUrl) return;
    setErrorMsg(null);
    setBusyAction(true);
    try {
      await libraryManager.addHttpSource({
        name: httpNickname.trim() || undefined,
        url: trimmedUrl,
        token: httpToken.trim() || undefined,
        authScheme: httpAuthScheme,
      });
      syncGlobalSourcesToProfile();
      setActiveDrawer('none');
      setHttpNickname('');
      setHttpUrl('');
      setHttpToken('');
      setHttpAuthScheme('Token');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleToggleEnabled = async (src: LibrarySourceConfig, enabled: boolean) => {
    if (src.readonly) return;
    setErrorMsg(null);
    if (libraryManager) {
      setBusyAction(true);
      try {
        await libraryManager.setSourceEnabled(src.id, enabled);
        syncGlobalSourcesToProfile();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(false);
      }
      return;
    }
    updateProfile({
      libraries: profileLibraries.map((item) =>
        item.id === src.id
          ? {
              ...item,
              enabled,
              status: enabled ? (item.status === 'disabled' ? 'ready' : item.status ?? 'ready') : 'disabled',
            }
          : item,
      ),
    });
  };

  const handleCommitRename = async (src: LibrarySourceConfig) => {
    const trimmed = renameDraft.trim();
    setRenamingId(null);
    if (!trimmed || trimmed === src.name || !libraryManager?.renameSource) return;
    setErrorMsg(null);
    setBusyAction(true);
    try {
      await libraryManager.renameSource(src.id, trimmed);
      syncGlobalSourcesToProfile();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleReindexOrSync = async (src: LibrarySourceConfig) => {
    if (!libraryManager) return;
    setErrorMsg(null);
    setBusyAction(true);
    try {
      if (src.kind === 'http' && libraryManager.syncHttpSource) {
        await libraryManager.syncHttpSource(src.id);
      } else {
        await libraryManager.reindexSource(src.id);
      }
      syncGlobalSourcesToProfile();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleRemove = async (src: LibrarySourceConfig) => {
    if (src.readonly) return;
    setErrorMsg(null);
    if (libraryManager) {
      setBusyAction(true);
      try {
        await libraryManager.removeSource(src.id);
        syncGlobalSourcesToProfile();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(false);
      }
      return;
    }
    updateProfile({
      libraries: profileLibraries.filter((item) => item.id !== src.id),
    });
  };

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current += 1;
    setIsDraggingOver(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    if (!isDraggingOver) {
      setIsDraggingOver(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDraggingOver(false);
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDraggingOver(false);
    if (!libraryManager) return;

    // Collect DataTransfer handles/entries/files synchronously before any await
    const rawItems = Array.from(e.dataTransfer?.items ?? []) as DataTransferItemWithHandles[];
    const handlePromises = rawItems.map((item) =>
      typeof item.getAsFileSystemHandle === 'function'
        ? item.getAsFileSystemHandle().catch(() => null)
        : Promise.resolve(null),
    );
    const webkitEntries = rawItems
      .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
      .filter((entry): entry is DropFileSystemEntryLike => entry !== null);
    const itemFiles = rawItems
      .map((item) => (typeof item.getAsFile === 'function' ? item.getAsFile() : null))
      .filter((f): f is File => f !== null);
    const dtFiles = Array.from(e.dataTransfer?.files ?? []);

    setErrorMsg(null);
    setBusyAction(true);
    try {
      const resolvedHandles = (await Promise.all(handlePromises)).filter(
        (h): h is DropFileSystemHandleLike => h !== null,
      );

      const dirHandles = resolvedHandles.filter((h) => h.kind === 'directory');
      const fileHandles = resolvedHandles.filter((h) => h.kind === 'file');

      let addedTotal = 0;

      if (dirHandles.length > 0 && libraryManager.addDirectoryHandle) {
        for (const dirHandle of dirHandles) {
          const added = await libraryManager.addDirectoryHandle(dirHandle);
          addedTotal += added.length;
        }
      }

      const collectedFiles: File[] = [];
      if (fileHandles.length > 0) {
        for (const fh of fileHandles) {
          const file = await fh.getFile?.();
          if (file) collectedFiles.push(file);
        }
      } else if (dirHandles.length === 0 && webkitEntries.length > 0) {
        for (const entry of webkitEntries) {
          await collectFilesFromEntry(entry, '', collectedFiles);
        }
      }

      if (dirHandles.length === 0 && collectedFiles.length === 0) {
        collectedFiles.push(...(dtFiles.length > 0 ? dtFiles : itemFiles));
      }

      if (collectedFiles.length > 0) {
        const allSqliteRelated = collectedFiles.every((f) => isSqliteRelatedFile(f.name));
        const hasSqliteDb = collectedFiles.some((f) => isSqliteDbFile(f.name));
        if (allSqliteRelated && hasSqliteDb && libraryManager.addSqliteFromInput) {
          const added = await libraryManager.addSqliteFromInput(collectedFiles);
          addedTotal += added.length;
        } else if (libraryManager.addFilesFromInput) {
          const added = await libraryManager.addFilesFromInput(collectedFiles);
          addedTotal += added.length;
        }
      }

      if (addedTotal > 0) {
        setScopeTab('global');
        syncGlobalSourcesToProfile();
      } else if (dirHandles.length === 0 && collectedFiles.length === 0) {
        setErrorMsg(t('libraryManager.unsupportedFilesError'));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <ModalFrame
      title={t('libraryManager.title')}
      dialogKind="library-manager"
      className="modal-library-manager"
      onClose={onClose}
    >
      <div
        className="lib-mgr-root"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={(e) => void handleDrop(e)}
      >
        {isDraggingOver && (
          <div className="lib-mgr-drop-overlay" data-lib-drop-overlay="true">
            <div className="lib-mgr-drop-box">
              <Icon name="folderPlus" />
              <strong>{t('libraryManager.dropOverlayTitle')}</strong>
              <small>{t('libraryManager.dropOverlayHint')}</small>
            </div>
          </div>
        )}

        <div className="lib-mgr-tabs" role="tablist" aria-label={t('libraryManager.title')}>
          <button
            type="button"
            role="tab"
            data-lib-scope-tab="global"
            aria-selected={scopeTab === 'global'}
            className={`lib-mgr-tab${scopeTab === 'global' ? ' active' : ''}`}
            onClick={() => setScopeTab('global')}
          >
            <span>{t('libraryManager.tabGlobal')}</span>
            <span className="lib-mgr-tab-count">{globalSources.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            data-lib-scope-tab="project"
            aria-selected={scopeTab === 'project'}
            className={`lib-mgr-tab${scopeTab === 'project' ? ' active' : ''}`}
            onClick={() => setScopeTab('project')}
          >
            <span>{t('libraryManager.tabProject')}</span>
            <span className="lib-mgr-tab-count">{projectSources.length}</span>
            {activeProjectName && (
              <span className="lib-mgr-project-badge" title={activeProjectName}>
                {t('libraryManager.projectBadge')}: {activeProjectName}
              </span>
            )}
          </button>
        </div>

        <div className="lib-mgr-toolbar">
          <div className="lib-mgr-filters" role="group" aria-label={t('libraryManager.colFormat')}>
            {(
              [
                ['all', t('libraryManager.filterAll')],
                ['sym', t('libraryManager.filterSymbols')],
                ['fp', t('libraryManager.filterFootprints')],
                ['sqlite', t('libraryManager.filterSqlite')],
                ['http', t('libraryManager.filterHttp')],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`lib-mgr-filter-pill${formatFilter === key ? ' active' : ''}`}
                data-lib-format-filter={key}
                aria-pressed={formatFilter === key}
                onClick={() => setFormatFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="lib-mgr-group-switch" role="group" aria-label={t('libraryManager.groupByLabel')}>
            <span className="lib-mgr-group-switch-label">{t('libraryManager.groupByLabel')}:</span>
            {(
              [
                ['type', t('libraryManager.groupByType')],
                ['folder', t('libraryManager.groupByFolder')],
                ['none', t('libraryManager.groupByNone')],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={`lib-mgr-filter-pill${groupMode === mode ? ' active' : ''}`}
                data-lib-group-mode={mode}
                aria-pressed={groupMode === mode}
                onClick={() => setGroupMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>

          <input
            type="search"
            className="lib-mgr-search"
            data-lib-search="true"
            value={searchQuery}
            placeholder={t('libraryManager.searchPlaceholder')}
            aria-label={t('libraryManager.searchAriaLabel')}
            onChange={(e) => setSearchQuery(e.target.value)}
          />

          {scopeTab === 'global' && (
            <div className="lib-mgr-actions-bar">
              <button
                type="button"
                className="pref-btn"
                data-action="add-lib-folder"
                disabled={busyAction}
                onClick={() => void handleAddFolder()}
              >
                <Icon name="folderPlus" />
                <span>{t('libraryManager.addFolder')}</span>
              </button>
              <button
                type="button"
                className="pref-btn"
                data-action="add-lib-files"
                disabled={busyAction}
                onClick={() => void handleAddFiles()}
              >
                <Icon name="files" />
                <span>{t('libraryManager.addFilesZip')}</span>
              </button>
              <button
                type="button"
                className={`pref-btn${activeDrawer === 'sqlite' ? ' active' : ''}`}
                data-action="add-lib-sqlite"
                disabled={busyAction}
                onClick={() => {
                  if (activeDrawer === 'sqlite' && !sqliteAttachSourceId) {
                    setActiveDrawer('none');
                  } else {
                    openSqliteDrawer();
                  }
                }}
              >
                <span>{t('libraryManager.addSqlite')}</span>
              </button>
              <button
                type="button"
                className={`pref-btn${activeDrawer === 'http' ? ' active' : ''}`}
                data-action="add-lib-http"
                disabled={busyAction}
                onClick={openHttpDrawer}
              >
                <span>{t('libraryManager.addHttp')}</span>
              </button>
            </div>
          )}
        </div>

        <input
          ref={(el) => {
            folderInputRef.current = el;
            if (el) {
              el.setAttribute('webkitdirectory', '');
              el.setAttribute('directory', '');
            }
          }}
          data-lib-input="folder"
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void handleFilesInputChange(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={filesInputRef}
          data-lib-input="files"
          type="file"
          multiple
          accept=".kicad_sym,.kicad_mod,.lib,.zip,.kicad_dbl,.sqlite,.db,.sqlite3,.kicad_httplib,sym-lib-table,fp-lib-table"
          hidden
          onChange={(e) => {
            void handleFilesInputChange(e.target.files);
            e.target.value = '';
          }}
        />

        {scopeTab === 'global' && activeDrawer === 'sqlite' && (
          <form
            className="lib-mgr-drawer"
            data-lib-drawer="sqlite"
            onSubmit={(e) => void handleSqliteSubmit(e)}
          >
            <div className="lib-mgr-drawer-head">
              <strong>
                {attachTargetSource
                  ? t('libraryManager.sqliteAttachFor', { name: attachTargetSource.name })
                  : t('libraryManager.sqliteDrawerTitle')}
              </strong>
              <button
                type="button"
                className="icon-button"
                aria-label={t('libraryManager.cancel')}
                onClick={() => {
                  setActiveDrawer('none');
                  setSqliteAttachSourceId(null);
                }}
              >
                <Icon name="close" />
              </button>
            </div>
            <p className="lib-mgr-drawer-hint">{t('libraryManager.sqliteHint')}</p>
            <div className="lib-mgr-drawer-grid">
              {!attachTargetSource && (
                <label className="lib-mgr-field">
                  <span>{t('libraryManager.sqliteNickname')}</span>
                  <input
                    type="text"
                    value={sqliteNickname}
                    placeholder={t('libraryManager.sqliteNicknamePlaceholder')}
                    onChange={(e) => setSqliteNickname(e.target.value)}
                  />
                </label>
              )}
              <div className="lib-mgr-field">
                <span>{t('libraryManager.sqliteSelectFiles')}</span>
                <div className="lib-mgr-file-pick">
                  <button
                    type="button"
                    className="pref-btn"
                    onClick={() => sqliteInputRef.current?.click()}
                  >
                    <Icon name="files" />
                    <span>{t('libraryManager.sqliteSelectFiles')}</span>
                  </button>
                  {sqliteFiles.length > 0 && (
                    <span className="lib-mgr-file-count">
                      {t('libraryManager.sqliteFilesSelected', { count: sqliteFiles.length })} (
                      {sqliteFiles.map((f) => f.name).join(', ')})
                    </span>
                  )}
                </div>
                <input
                  ref={sqliteInputRef}
                  data-lib-input="sqlite"
                  type="file"
                  multiple
                  accept=".kicad_dbl,.sqlite,.db,.sqlite3"
                  hidden
                  onChange={(e) => {
                    const list = Array.from(e.target.files ?? []);
                    setSqliteFiles(list);
                    e.target.value = '';
                  }}
                />
              </div>
            </div>
            <div className="lib-mgr-drawer-actions">
              <button
                type="button"
                className="pref-btn"
                onClick={() => {
                  setActiveDrawer('none');
                  setSqliteAttachSourceId(null);
                }}
              >
                {t('libraryManager.cancel')}
              </button>
              <button
                type="submit"
                className="primary"
                disabled={busyAction || sqliteFiles.length === 0}
              >
                {t('libraryManager.sqliteImportBtn')}
              </button>
            </div>
          </form>
        )}

        {scopeTab === 'global' && activeDrawer === 'http' && (
          <form
            className="lib-mgr-drawer"
            data-lib-drawer="http"
            onSubmit={(e) => void handleHttpSubmit(e)}
          >
            <div className="lib-mgr-drawer-head">
              <strong>{t('libraryManager.httpDrawerTitle')}</strong>
              <div className="lib-mgr-drawer-head-actions">
                <button
                  type="button"
                  className="pref-btn"
                  data-action="load-httplib-file"
                  onClick={() => httplibInputRef.current?.click()}
                >
                  <Icon name="files" />
                  <span>{t('libraryManager.httpLoadHttplib')}</span>
                </button>
                <input
                  ref={httplibInputRef}
                  data-lib-input="httplib"
                  type="file"
                  accept=".kicad_httplib,.json"
                  hidden
                  onChange={(e) => {
                    void handleLoadHttplibFile(e.target.files);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  className="icon-button"
                  aria-label={t('libraryManager.cancel')}
                  onClick={() => setActiveDrawer('none')}
                >
                  <Icon name="close" />
                </button>
              </div>
            </div>
            <div className="lib-mgr-drawer-grid lib-mgr-drawer-grid-http">
              <label className="lib-mgr-field">
                <span>{t('libraryManager.httpNickname')}</span>
                <input
                  type="text"
                  data-http-field="nickname"
                  value={httpNickname}
                  placeholder={t('libraryManager.httpNicknamePlaceholder')}
                  onChange={(e) => setHttpNickname(e.target.value)}
                />
              </label>
              <label className="lib-mgr-field">
                <span>{t('libraryManager.httpUrl')}</span>
                <input
                  type="url"
                  required
                  data-http-field="url"
                  value={httpUrl}
                  placeholder={t('libraryManager.httpUrlPlaceholder')}
                  onChange={(e) => setHttpUrl(e.target.value)}
                />
              </label>
              <label className="lib-mgr-field">
                <span>{t('libraryManager.httpToken')}</span>
                <input
                  type="password"
                  data-http-field="token"
                  value={httpToken}
                  placeholder={t('libraryManager.httpTokenPlaceholder')}
                  onChange={(e) => setHttpToken(e.target.value)}
                />
              </label>
              <label className="lib-mgr-field">
                <span>{t('libraryManager.httpAuthScheme')}</span>
                <select
                  data-http-field="authScheme"
                  value={httpAuthScheme}
                  onChange={(e) =>
                    setHttpAuthScheme(e.target.value === 'Bearer' ? 'Bearer' : 'Token')
                  }
                >
                  <option value="Token">Token</option>
                  <option value="Bearer">Bearer</option>
                </select>
              </label>
            </div>
            <div className="lib-mgr-drawer-actions">
              <button
                type="button"
                className="pref-btn"
                onClick={() => setActiveDrawer('none')}
              >
                {t('libraryManager.cancel')}
              </button>
              <button
                type="submit"
                className="primary"
                disabled={busyAction || !httpUrl.trim()}
              >
                {t('libraryManager.httpConnectBtn')}
              </button>
            </div>
          </form>
        )}

        {errorMsg && (
          <div className="lib-mgr-error-banner" role="alert">
            <span>{errorMsg}</span>
            <button
              type="button"
              className="icon-button"
              aria-label={t('libraryManager.dismiss')}
              onClick={() => setErrorMsg(null)}
            >
              <Icon name="close" />
            </button>
          </div>
        )}

        {showSummary && summary && (
          <div className="lib-mgr-summary" role="status">
            <div className="lib-mgr-summary-main">
              <strong>
                {t('libraryManager.summaryImported', {
                  sources: summary.addedSources.length || summary.totalSources,
                  items: summary.totalItems,
                })}
              </strong>
              {summary.warnings.length > 0 && (
                <div className="lib-mgr-summary-warn">
                  <span>{t('libraryManager.summaryWarnings', { count: summary.warnings.length })}: </span>
                  <span>{summary.warnings.join('; ')}</span>
                </div>
              )}
              {summary.skippedFiles.length > 0 && (
                <div className="lib-mgr-summary-skip">
                  <span>{t('libraryManager.summarySkipped', { count: summary.skippedFiles.length })}: </span>
                  <span>{summary.skippedFiles.slice(0, 6).join(', ')}</span>
                </div>
              )}
            </div>
            <button
              type="button"
              className="pref-btn"
              data-action="dismiss-summary"
              onClick={() => {
                setDismissedSummaryTs(summary.timestamp);
                libraryManager?.clearLastImportSummary?.();
              }}
            >
              {t('libraryManager.dismiss')}
            </button>
          </div>
        )}

        <div className="lib-mgr-table-wrap">
          {scopedSources.length === 0 ? (
            <div className="lib-mgr-empty">
              <strong>
                {scopeTab === 'global'
                  ? t('libraryManager.emptyGlobalTitle')
                  : t('libraryManager.emptyProjectTitle')}
              </strong>
              <p>
                {scopeTab === 'global'
                  ? t('libraryManager.emptyGlobalDesc')
                  : t('libraryManager.emptyProjectDesc')}
              </p>
            </div>
          ) : filteredSources.length === 0 ? (
            <div className="lib-mgr-empty">
              <p>{t('libraryManager.emptyNoFilterMatches')}</p>
            </div>
          ) : (
            <table className="lib-mgr-table">
              <thead>
                <tr>
                  <th className="col-on">{t('libraryManager.colOn')}</th>
                  <th className="col-nickname">
                    <button
                      type="button"
                      className={`lib-mgr-sort-btn${sortBy === 'name' ? ' active' : ''}`}
                      data-lib-sort="name"
                      onClick={() => toggleSort('name')}
                    >
                      <span>{t('libraryManager.colNickname')}</span>
                      {sortBy === 'name' && <span aria-hidden="true">{sortDir === 'asc' ? '↑' : '↓'}</span>}
                    </button>
                  </th>
                  <th className="col-format">
                    <button
                      type="button"
                      className={`lib-mgr-sort-btn${sortBy === 'format' ? ' active' : ''}`}
                      data-lib-sort="format"
                      onClick={() => toggleSort('format')}
                    >
                      <span>{t('libraryManager.colFormat')}</span>
                      {sortBy === 'format' && <span aria-hidden="true">{sortDir === 'asc' ? '↑' : '↓'}</span>}
                    </button>
                  </th>
                  <th className="col-source">{t('libraryManager.colSource')}</th>
                  <th className="col-items">
                    <button
                      type="button"
                      className={`lib-mgr-sort-btn right${sortBy === 'items' ? ' active' : ''}`}
                      data-lib-sort="items"
                      onClick={() => toggleSort('items')}
                    >
                      <span>{t('libraryManager.colItems')}</span>
                      {sortBy === 'items' && <span aria-hidden="true">{sortDir === 'asc' ? '↑' : '↓'}</span>}
                    </button>
                  </th>
                  <th className="col-status">
                    <button
                      type="button"
                      className={`lib-mgr-sort-btn${sortBy === 'status' ? ' active' : ''}`}
                      data-lib-sort="status"
                      onClick={() => toggleSort('status')}
                    >
                      <span>{t('libraryManager.colStatus')}</span>
                      {sortBy === 'status' && <span aria-hidden="true">{sortDir === 'asc' ? '↑' : '↓'}</span>}
                    </button>
                  </th>
                  <th className="col-actions">{t('libraryManager.colActions')}</th>
                </tr>
              </thead>
              <tbody>
                {groupedSources.map((group) => {
                  const isCollapsed = groupMode !== 'none' && collapsedGroups.has(group.key);
                  const manageableInGroup = group.sources.filter(
                    (s) => scopeTab === 'global' && !s.readonly,
                  );
                  const enabledCount = manageableInGroup.filter((s) => s.enabled).length;
                  const allEnabled =
                    manageableInGroup.length > 0 && enabledCount === manageableInGroup.length;
                  const someEnabled = enabledCount > 0 && enabledCount < manageableInGroup.length;

                  return (
                    <React.Fragment key={group.key}>
                      {groupMode !== 'none' && (
                        <tr className="lib-mgr-group-row" data-lib-group={group.key}>
                          <td className="col-on">
                            {manageableInGroup.length > 0 && (
                              <input
                                type="checkbox"
                                ref={(el) => {
                                  if (el) el.indeterminate = someEnabled;
                                }}
                                aria-label={t('libraryManager.groupToggleAll', {
                                  group: group.label,
                                })}
                                checked={allEnabled}
                                disabled={busyAction}
                                onChange={(e) =>
                                  void handleToggleGroupEnabled(
                                    manageableInGroup,
                                    e.target.checked,
                                  )
                                }
                              />
                            )}
                          </td>
                          <td colSpan={5}>
                            <button
                              type="button"
                              className="lib-mgr-group-toggle"
                              aria-expanded={!isCollapsed}
                              onClick={() => toggleGroupCollapsed(group.key)}
                            >
                              <span className="lib-mgr-group-caret" aria-hidden="true">
                                {isCollapsed ? '▸' : '▾'}
                              </span>
                              <strong className="lib-mgr-group-label">{group.label}</strong>
                              <span className="lib-mgr-group-meta">
                                {t('libraryManager.groupSummary', {
                                  count: group.sources.length,
                                  items: group.totalItems,
                                })}
                              </span>
                            </button>
                          </td>
                          <td className="col-actions">
                            {manageableInGroup.length > 0 && (
                              <button
                                type="button"
                                className="pref-btn danger lib-mgr-group-remove"
                                data-action="remove-lib-group"
                                disabled={busyAction}
                                onClick={() => void handleRemoveGroup(manageableInGroup)}
                              >
                                {t('libraryManager.groupRemoveAll')}
                              </button>
                            )}
                          </td>
                        </tr>
                      )}
                      {!isCollapsed &&
                        group.sources.map((src) => {
                  const fmt = formatBadgeLabel(src, t);
                  const status = statusBadgeInfo(src, t);
                  const isRenaming = renamingId === src.id;
                  const canManage = scopeTab === 'global' && !src.readonly;
                  return (
                    <tr key={src.id} data-lib-source-id={src.id}>
                      <td className="col-on">
                        <input
                          type="checkbox"
                          role="switch"
                          aria-label={`${t('libraryManager.colOn')}: ${src.name}`}
                          checked={src.enabled}
                          disabled={busyAction || Boolean(src.readonly)}
                          onChange={(e) => void handleToggleEnabled(src, e.target.checked)}
                        />
                      </td>
                      <td className="col-nickname">
                        {isRenaming ? (
                          <div className="lib-mgr-rename-inline">
                            <input
                              type="text"
                              value={renameDraft}
                              aria-label={t('libraryManager.colNickname')}
                              autoFocus
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleCommitRename(src);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setRenamingId(null);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="pref-btn"
                              aria-label={t('libraryManager.actionSaveName')}
                              title={t('libraryManager.actionSaveName')}
                              onClick={() => void handleCommitRename(src)}
                            >
                              <Icon name="check" />
                            </button>
                          </div>
                        ) : (
                          <div className="lib-mgr-nickname-cell">
                            <strong title={src.name}>{src.name}</strong>
                            {canManage && libraryManager?.renameSource && (
                              <button
                                type="button"
                                className="icon-button lib-mgr-rename-btn"
                                data-action="rename-lib-source"
                                aria-label={t('libraryManager.actionRename')}
                                title={t('libraryManager.actionRename')}
                                disabled={busyAction}
                                onClick={() => {
                                  setRenamingId(src.id);
                                  setRenameDraft(src.name);
                                }}
                              >
                                ✎
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="col-format">
                        <span className={`lib-mgr-fmt-badge ${fmt.badgeClass}`}>{fmt.label}</span>
                      </td>
                      <td className="col-source">
                        <div className="lib-mgr-source-cell">
                          <span className="lib-mgr-source-loc" title={src.location || src.description || ''}>
                            {src.location || src.description || '—'}
                          </span>
                          {src.hasToken && (
                            <span className="lib-mgr-token-badge">
                              {t('libraryManager.tokenStoredBadge')}
                            </span>
                          )}
                        </div>
                        {src.status === 'missing_local' && (
                          <div className="lib-mgr-source-hint">
                            {t('libraryManager.externalPathHint')}
                          </div>
                        )}
                        {src.status === 'needs_bridge' && (
                          <div className="lib-mgr-source-hint">
                            {t('libraryManager.dbBridgeUnavailableHint')}
                          </div>
                        )}
                        {src.error && (
                          <div className="lib-mgr-source-error" role="alert">
                            {src.error}
                          </div>
                        )}
                      </td>
                      <td className="col-items">{src.itemCount ?? 0}</td>
                      <td className="col-status">
                        <span className={`pref-lib-status ${status.className}`}>{status.label}</span>
                      </td>
                      <td className="col-actions">
                        {canManage && (
                          <div className="lib-mgr-row-actions">
                            {src.status === 'needs_db' &&
                              src.format !== 'postgres_dbl' &&
                              src.format !== 'mysql_dbl' &&
                              src.format !== 'odbc_dbl' && (
                                <button
                                  type="button"
                                  className="pref-btn"
                                  data-action="attach-sqlite-db"
                                  disabled={busyAction}
                                  onClick={() => openSqliteDrawer(src)}
                                >
                                  {t('libraryManager.actionAttachDb')}
                                </button>
                              )}
                            {libraryManager && (
                              <button
                                type="button"
                                className="pref-btn lib-mgr-action-icon"
                                data-action="reindex-lib-source"
                                disabled={busyAction}
                                aria-label={
                                  src.kind === 'http'
                                    ? t('libraryManager.actionSync')
                                    : t('libraryManager.actionReindex')
                                }
                                title={
                                  src.kind === 'http'
                                    ? t('libraryManager.actionSync')
                                    : t('libraryManager.actionReindex')
                                }
                                onClick={() => void handleReindexOrSync(src)}
                              >
                                <span aria-hidden="true">↻</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="pref-btn danger lib-mgr-action-icon"
                              data-action="remove-lib-source"
                              disabled={busyAction}
                              aria-label={t('libraryManager.actionRemove')}
                              title={t('libraryManager.actionRemove')}
                              onClick={() => void handleRemove(src)}
                            >
                              <span aria-hidden="true">🗑</span>
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                        })}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        <div className="dialog-actions lib-mgr-footer">
          <div className="lib-mgr-footer-meta">
            <span>
              {t('libraryManager.footerSummary', {
                sources: totalSourcesCount,
                items: totalItemsCount,
              })}
            </span>
            <span className="pref-badge">IndexedDB</span>
          </div>
          <button type="button" onClick={onClose}>
            {t('dialogs.close')}
          </button>
        </div>
      </div>
    </ModalFrame>
  );
};
