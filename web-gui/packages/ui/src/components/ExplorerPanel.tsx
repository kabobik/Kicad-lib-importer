import React, { useMemo, useState } from 'react';
import type {
  DocumentRef,
  ProjectLibraryEntry,
  SheetTreeNode,
} from '@kicad-web-gui/protocol';
import {
  isExplorerVisiblePath,
  useLayoutStore,
  useWorkspaceStore,
  type OpenProjectEntry,
} from '@kicad-web-gui/core';
import { FileTypeIcon, Icon, type IconName } from './Icons';
import { PanelHeader, useI18n, useWorkbench } from '../workbench-context';

const OUTLINE_KIND_KEYS: Record<string, string> = {
  component: 'explorer.kinds.component',
  footprint: 'explorer.kinds.footprint',
  pin: 'explorer.kinds.pin',
  pad: 'explorer.kinds.pad',
  field: 'explorer.kinds.field',
  text: 'explorer.kinds.text',
  via: 'explorer.kinds.via',
  track: 'explorer.kinds.track',
  wire: 'explorer.kinds.wire',
};

function outlineItemIcon(kind: string): IconName {
  const k = kind.toLowerCase();
  if (k === 'pad') return 'pad';
  if (k === 'via') return 'via';
  if (k === 'pin') return 'pin';
  if (k === 'field' || k === 'text') return 'text';
  return 'sym';
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(idx + 1) : path;
}

export interface ExplorerPanelProps {
  onPreviewFile?: (file: { projectId: string; path: string; name: string }) => void;
  previewFile?: { projectId: string; path: string; name: string } | null;
}

export const ExplorerPanel: React.FC<ExplorerPanelProps> = ({ onPreviewFile, previewFile }) => {
  const { t } = useI18n();
  const {
    activeTab,
    activeEngine,
    engineState,
    setDialog,
    requestCloseProject,
  } = useWorkbench();

  const explorerMode = useLayoutStore((s) => s.explorerMode);
  const sideOf = useLayoutStore((s) => s.sideOf);
  const foldedKeys = useLayoutStore((s) => s.foldedKeys);
  const toggleFold = useLayoutStore((s) => s.toggleFold);

  const projects = useWorkspaceStore((s) => s.projects);
  const dirtyDocs = useWorkspaceStore((s) => s.dirtyDocs);
  const openDocument = useWorkspaceStore((s) => s.openDocument);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchFolded, setSearchFolded] = useState<Set<string>>(() => new Set());
  const [outlineOpen, setOutlineOpen] = useState(true);

  const isSearching = explorerMode === 'search' && searchQuery.trim().length > 0;
  const queryLower = explorerMode === 'search' ? searchQuery.trim().toLocaleLowerCase() : '';

  const isFolded = (key: string): boolean => {
    return isSearching ? searchFolded.has(key) : foldedKeys.has(key);
  };

  const handleToggleFold = (key: string) => {
    if (isSearching) {
      setSearchFolded((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    } else {
      toggleFold(key);
    }
  };

  const handleOpenDoc = async (doc: DocumentRef) => {
    await openDocument(doc);
  };

  const handleOpenSheetNode = async (project: OpenProjectEntry, node: SheetTreeNode) => {
    if (
      activeEngine &&
      activeEngine.ready &&
      activeEngine.kind === 'sch' &&
      activeTab?.projectId === project.id
    ) {
      await activeEngine.enterSheet(node.instancePath);
      return;
    }
    const existing = project.documents.find(
      (d) => d.path === node.file && (d.instancePath ?? '') === node.instancePath,
    );
    if (existing) {
      await openDocument(existing);
      return;
    }
    await openDocument({
      id: `${project.id}::${node.file}::${node.instancePath}`,
      projectId: project.id,
      path: node.file,
      name: basenameOf(node.file),
      kind: 'sch',
      instancePath: node.instancePath,
      sheetName: node.name,
    });
  };

  const renderSheetTree = (
    project: OpenProjectEntry,
    nodes: SheetTreeNode[],
  ): React.ReactNode => {
    return nodes.map((node) => {
      const hasChildren = node.children.length > 0;
      const foldKey = `${project.id}:sheet:${node.instancePath}`;
      const open = !isFolded(foldKey);
      const isCurrent =
        activeTab?.projectId === project.id &&
        activeTab.kind === 'sch' &&
        (engineState.activeInstancePath === node.instancePath ||
          (activeTab.instancePath
            ? activeTab.instancePath === node.instancePath
            : activeTab.path === node.file && node.depth === 0));
      const matchingDoc = project.documents.find((d) => d.path === node.file);
      const isDirty = matchingDoc ? Boolean(dirtyDocs[matchingDoc.id]) : false;

      const label = node.name && node.name !== basenameOf(node.file)
        ? `${node.name} (${basenameOf(node.file)})`
        : node.file;

      const button = (
        <button
          key={node.instancePath}
          type="button"
          className={`file${isCurrent ? ' current' : ''}`}
          aria-current={isCurrent ? 'page' : undefined}
          title={`${project.descriptor.name} / ${node.file} (${node.instancePath})`}
          onClick={() => {
            void handleOpenSheetNode(project, node);
          }}
        >
          <FileTypeIcon kind="sch" />
          <span className="file-name">{label}</span>
          {isDirty && <i className="changed-dot" title={t('explorer.unsavedIndicator')} />}
        </button>
      );

      if (!hasChildren) {
        return <React.Fragment key={node.instancePath}>{button}</React.Fragment>;
      }

      return (
        <React.Fragment key={node.instancePath}>
          <div className="sheet-row">
            <button
              type="button"
              className="sheet-fold"
              aria-expanded={open}
              aria-label={t('explorer.nestedSheets', { name: node.name || node.file })}
              onClick={() => handleToggleFold(foldKey)}
            >
              <Icon name={open ? 'chevronDown' : 'chevronRight'} />
            </button>
            {button}
          </div>
          {open && (
            <div className="nested-sheets">
              {renderSheetTree(project, node.children)}
            </div>
          )}
        </React.Fragment>
      );
    });
  };

  const renderLibEntries = (
    project: OpenProjectEntry,
    entries: ProjectLibraryEntry[],
    tableKind: 'sym' | 'fp' | 'design-block',
    depth = 0,
  ): React.ReactNode => {
    return entries.map((entry, idx) => {
      const statusText = entry.status
        ? t(`explorer.libraryStatus.${entry.status}`)
        : '';
      const entryKind = tableKind === 'fp' ? 'fp' : 'sym';

      return (
        <React.Fragment key={`${entry.name}-${idx}-${depth}`}>
          <div
            className="lib-entry-row"
            style={{ paddingLeft: 14 + depth * 12 }}
            title={entry.uri}
          >
            <FileTypeIcon kind={entryKind} />
            <span className="lib-entry-name">{entry.name}</span>
            {entry.status && (
              <span className={`lib-badge status-${entry.status}`} title={statusText}>
                {statusText}
              </span>
            )}
          </div>

          {entry.members.map((memberPath) => {
            if (!isExplorerVisiblePath(memberPath) && !/\.kicad_(?:sym|mod)$/i.test(memberPath)) {
              return null;
            }
            const doc = project.documents.find((d) => d.path === memberPath);
            if (!doc) return null;
            const isCurrent = activeTab?.id === doc.id;
            return (
              <button
                key={doc.id}
                type="button"
                className={`file${isCurrent ? ' current' : ''}`}
                style={{ paddingLeft: 28 + depth * 12 }}
                onClick={() => void handleOpenDoc(doc)}
              >
                <FileTypeIcon kind={doc.kind} />
                <span className="file-name">{basenameOf(memberPath)}</span>
              </button>
            );
          })}

          {entry.entries && entry.entries.length > 0 && (
            <div>{renderLibEntries(project, entry.entries, tableKind, depth + 1)}</div>
          )}
        </React.Fragment>
      );
    });
  };

  const projectList = useMemo(() => Array.from(projects.values()), [projects]);
  const outlineItems = engineState.outline;

  return (
    <aside
      id="explorer"
      data-panel="files"
      data-side={sideOf.files}
      aria-labelledby="explorer-title"
    >
      <PanelHeader
        panelId="files"
        titleId="explorer-title"
        title={explorerMode === 'search' ? t('explorer.searchTitle') : t('explorer.title')}
      />

      {explorerMode === 'search' && (
        <div id="search-row">
          <input
            id="file-search"
            type="search"
            value={searchQuery}
            placeholder={t('explorer.searchPlaceholder')}
            aria-label={t('explorer.searchAriaLabel')}
            onChange={(e) => {
              setSearchFolded(new Set());
              setSearchQuery(e.target.value);
            }}
          />
        </div>
      )}

      <div className="workspace-head">
        <span className="section-label" id="files-label">
          {t('explorer.projects')}
        </span>
        <span id="project-count" className="count">
          {projectList.length}
        </span>
        <button
          type="button"
          className="add-project"
          title={`${t('commands.openProject')} (Ctrl+Alt+O)`}
          onClick={() => setDialog({ kind: 'open-project' })}
        >
          <Icon name="folderPlus" />
          <span>{t('explorer.openButton')}</span>
        </button>
      </div>

      <div id="file-tree" aria-labelledby="explorer-title">
        {projectList.length === 0 ? (
          <p className="helper">{t('explorer.noProjects')}</p>
        ) : (
          (() => {
            const rendered = projectList.map((project) => {
              const nameMatches =
                !queryLower || project.descriptor.name.toLocaleLowerCase().includes(queryLower);
              const matchingDocs = project.documents.filter(
                (d) => nameMatches || d.path.toLocaleLowerCase().includes(queryLower),
              );
              const visibleSettings = project.descriptor.settingsFiles.filter(
                (p) =>
                  isExplorerVisiblePath(p) &&
                  (nameMatches || p.toLocaleLowerCase().includes(queryLower)),
              );
              const matchingTables = project.descriptor.libraryTables.filter(
                (tbl) =>
                  nameMatches ||
                  tbl.path.toLocaleLowerCase().includes(queryLower) ||
                  tbl.entries.some((e) => e.name.toLocaleLowerCase().includes(queryLower)),
              );

              if (
                queryLower &&
                !nameMatches &&
                matchingDocs.length === 0 &&
                visibleSettings.length === 0 &&
                matchingTables.length === 0
              ) {
                return null;
              }

              const projectOpen = !isFolded(project.id);
              const isCurrentProject = activeTab?.projectId === project.id;
              const rootSet = new Set(project.descriptor.rootDocuments);
              const hasManifest = /\.kicad_pro$/i.test(project.descriptor.manifestPath);
              const projectDir = project.descriptor.manifestPath.includes('/')
                ? project.descriptor.manifestPath.slice(0, project.descriptor.manifestPath.lastIndexOf('/') + 1)
                : '';
              const relToProject = (p: string) =>
                projectDir && p.startsWith(projectDir) ? p.slice(projectDir.length) : p;

              const allSchDocs = matchingDocs.filter((d) => d.kind === 'sch');
              const allPcbDocs = matchingDocs.filter((d) => d.kind === 'pcb');
              const schDocs = hasManifest
                ? allSchDocs.filter((d) => rootSet.has(d.path))
                : allSchDocs;
              const pcbDocs = hasManifest
                ? allPcbDocs.filter((d) => rootSet.has(d.path))
                : allPcbDocs;
              const extraDocs = hasManifest
                ? [...allSchDocs, ...allPcbDocs].filter((d) => !rootSet.has(d.path))
                : [];
              const libDocs = matchingDocs.filter((d) => d.kind === 'sym' || d.kind === 'fp');

              const hasHierarchy =
                !isSearching &&
                activeTab?.projectId === project.id &&
                activeTab.kind === 'sch' &&
                engineState.sheetTree.length > 0;

              const hasAnyContent =
                schDocs.length > 0 ||
                pcbDocs.length > 0 ||
                extraDocs.length > 0 ||
                libDocs.length > 0 ||
                matchingTables.length > 0 ||
                visibleSettings.length > 0;

              type FolderNode = {
                name: string;
                fullPath: string;
                folders: Map<string, FolderNode>;
                docs: DocumentRef[];
              };
              const buildFolderTree = (docs: DocumentRef[]): FolderNode => {
                const root: FolderNode = { name: '', fullPath: '', folders: new Map(), docs: [] };
                for (const doc of docs) {
                  const rel = relToProject(doc.path);
                  const parts = rel.split('/').filter(Boolean);
                  let cur = root;
                  for (let i = 0; i < parts.length - 1; i++) {
                    const seg = parts[i]!;
                    let child = cur.folders.get(seg);
                    if (!child) {
                      const nextPath = cur.fullPath ? `${cur.fullPath}/${seg}` : seg;
                      child = { name: seg, fullPath: nextPath, folders: new Map(), docs: [] };
                      cur.folders.set(seg, child);
                    }
                    cur = child;
                  }
                  cur.docs.push(doc);
                }
                return root;
              };
              const renderFolderNode = (node: FolderNode, depth: number): React.ReactNode => {
                const sortedFolders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
                const sortedDocs = [...node.docs].sort((a, b) => a.name.localeCompare(b.name));
                return (
                  <>
                    {sortedFolders.map((folder) => {
                      const fKey = `${project.id}:extra-dir:${folder.fullPath}`;
                      const fOpen = isSearching || !isFolded(fKey);
                      return (
                        <React.Fragment key={fKey}>
                          <button
                            type="button"
                            className="tree-group"
                            style={{ paddingLeft: 10 + depth * 12 }}
                            aria-expanded={fOpen}
                            onClick={() => handleToggleFold(fKey)}
                          >
                            <Icon name={fOpen ? 'chevronDown' : 'chevronRight'} className="chev" />
                            <Icon name="folder" />
                            <span>{folder.name}</span>
                          </button>
                          {fOpen && renderFolderNode(folder, depth + 1)}
                        </React.Fragment>
                      );
                    })}
                    {sortedDocs.map((doc) => {
                      const isCurrent = activeTab?.id === doc.id && !previewFile;
                      const isDirty = Boolean(dirtyDocs[doc.id]);
                      return (
                        <button
                          key={doc.id}
                          type="button"
                          className={`file${isCurrent ? ' current' : ''}`}
                          style={{ paddingLeft: 26 + depth * 12 }}
                          aria-current={isCurrent ? 'page' : undefined}
                          title={`${project.descriptor.name} / ${doc.path}`}
                          onClick={() => void handleOpenDoc(doc)}
                        >
                          <FileTypeIcon kind={doc.kind} />
                          <span className="file-name">{basenameOf(doc.path)}</span>
                          {isDirty && (
                            <i className="changed-dot" title={t('explorer.unsavedIndicator')} />
                          )}
                        </button>
                      );
                    })}
                  </>
                );
              };

              return (
                <section
                  key={project.id}
                  className={`project-root${isCurrentProject ? ' current-project' : ''}`}
                >
                  <div className="project-heading">
                    <button
                      type="button"
                      className="project-node"
                      data-project={project.id}
                      aria-expanded={projectOpen}
                      title={project.descriptor.manifestPath}
                      onClick={() => handleToggleFold(project.id)}
                    >
                      <Icon
                        name={projectOpen ? 'chevronDown' : 'chevronRight'}
                        className="chev"
                      />
                      <Icon name="project" className="root-icon" />
                      <span className="root-name">
                        <strong>{project.descriptor.name}</strong>
                        <small>{basenameOf(project.descriptor.manifestPath)}</small>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="root-close icon-button"
                      data-close-project={project.id}
                      aria-label={t('explorer.closeProject', { name: project.descriptor.name })}
                      title={t('explorer.closeProject', { name: project.descriptor.name })}
                      onClick={() => requestCloseProject(project.id)}
                    >
                      <Icon name="close" />
                    </button>
                  </div>

                  {projectOpen && (
                    <div className="project-branches">
                      {!hasAnyContent && (
                        <p className="tree-empty">{t('explorer.emptyProject')}</p>
                      )}

                      {schDocs.length > 0 && (() => {
                        const groupKey = `${project.id}:schematics`;
                        const open = !isFolded(groupKey);
                        return (
                          <React.Fragment>
                            <button
                              type="button"
                              className="tree-group"
                              aria-expanded={open}
                              onClick={() => handleToggleFold(groupKey)}
                            >
                              <Icon name={open ? 'chevronDown' : 'chevronRight'} className="chev" />
                              <Icon name="folder" />
                              <span>{t('explorer.schematics')}</span>
                            </button>
                            {open && (
                              <div className="tree-children">
                                {hasHierarchy
                                  ? renderSheetTree(project, engineState.sheetTree)
                                  : schDocs.map((doc) => {
                                      const isCurrent = activeTab?.id === doc.id && !previewFile;
                                      const isDirty = Boolean(dirtyDocs[doc.id]);
                                      return (
                                        <button
                                          key={doc.id}
                                          type="button"
                                          className={`file${isCurrent ? ' current' : ''}`}
                                          aria-current={isCurrent ? 'page' : undefined}
                                          title={`${project.descriptor.name} / ${doc.path}`}
                                          onClick={() => void handleOpenDoc(doc)}
                                        >
                                          <FileTypeIcon kind={doc.kind} />
                                          <span className="file-name">{relToProject(doc.path)}</span>
                                          {isDirty && (
                                            <i
                                              className="changed-dot"
                                              title={t('explorer.unsavedIndicator')}
                                            />
                                          )}
                                        </button>
                                      );
                                    })}
                              </div>
                            )}
                          </React.Fragment>
                        );
                      })()}

                      {pcbDocs.length > 0 && (() => {
                        const groupKey = `${project.id}:boards`;
                        const open = !isFolded(groupKey);
                        return (
                          <React.Fragment>
                            <button
                              type="button"
                              className="tree-group"
                              aria-expanded={open}
                              onClick={() => handleToggleFold(groupKey)}
                            >
                              <Icon name={open ? 'chevronDown' : 'chevronRight'} className="chev" />
                              <Icon name="folder" />
                              <span>{t('explorer.boards')}</span>
                            </button>
                            {open && (
                              <div className="tree-children">
                                {pcbDocs.map((doc) => {
                                  const isCurrent = activeTab?.id === doc.id && !previewFile;
                                  const isDirty = Boolean(dirtyDocs[doc.id]);
                                  return (
                                    <button
                                      key={doc.id}
                                      type="button"
                                      className={`file${isCurrent ? ' current' : ''}`}
                                      aria-current={isCurrent ? 'page' : undefined}
                                      title={`${project.descriptor.name} / ${doc.path}`}
                                      onClick={() => void handleOpenDoc(doc)}
                                    >
                                      <FileTypeIcon kind={doc.kind} />
                                      <span className="file-name">{relToProject(doc.path)}</span>
                                      {isDirty && (
                                        <i
                                          className="changed-dot"
                                          title={t('explorer.unsavedIndicator')}
                                        />
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </React.Fragment>
                        );
                      })()}

                      {extraDocs.length > 0 && (() => {
                        const groupKey = `${project.id}:otherFiles`;
                        // Collapsed by default so recovery/archive boards stay separated from production
                        const open = isSearching ? true : foldedKeys.has(groupKey);
                        return (
                          <React.Fragment>
                            <button
                              type="button"
                              className="tree-group"
                              aria-expanded={open}
                              onClick={() => toggleFold(groupKey)}
                            >
                              <Icon name={open ? 'chevronDown' : 'chevronRight'} className="chev" />
                              <Icon name="folder" />
                              <span>{t('explorer.otherFiles')}</span>
                            </button>
                            {open && (
                              <div className="tree-children">
                                {renderFolderNode(buildFolderTree(extraDocs), 0)}
                              </div>
                            )}
                          </React.Fragment>
                        );
                      })()}

                      {(libDocs.length > 0 || matchingTables.length > 0) && (() => {
                        const groupKey = `${project.id}:libraries`;
                        const open = !isFolded(groupKey);
                        const tableMembers = new Set<string>();
                        for (const tbl of matchingTables) {
                          for (const e of tbl.entries) {
                            for (const m of e.members) tableMembers.add(m);
                          }
                        }
                        const standaloneLibDocs = libDocs.filter((d) => !tableMembers.has(d.path));

                        return (
                          <React.Fragment>
                            <button
                              type="button"
                              className="tree-group"
                              aria-expanded={open}
                              onClick={() => handleToggleFold(groupKey)}
                            >
                              <Icon name={open ? 'chevronDown' : 'chevronRight'} className="chev" />
                              <Icon name="folder" />
                              <span>{t('explorer.libraries')}</span>
                            </button>
                            {open && (
                              <div className="tree-children">
                                {standaloneLibDocs.map((doc) => {
                                  const isCurrent = activeTab?.id === doc.id && !previewFile;
                                  const isDirty = Boolean(dirtyDocs[doc.id]);
                                  return (
                                    <button
                                      key={doc.id}
                                      type="button"
                                      className={`file${isCurrent ? ' current' : ''}`}
                                      aria-current={isCurrent ? 'page' : undefined}
                                      title={`${project.descriptor.name} / ${doc.path}`}
                                      onClick={() => void handleOpenDoc(doc)}
                                    >
                                      <FileTypeIcon kind={doc.kind} />
                                      <span className="file-name">{doc.path}</span>
                                      {isDirty && (
                                        <i
                                          className="changed-dot"
                                          title={t('explorer.unsavedIndicator')}
                                        />
                                      )}
                                    </button>
                                  );
                                })}
                                {matchingTables.map((tbl) => (
                                  <div key={tbl.path} className="lib-table-group">
                                    <button
                                      type="button"
                                      className="lib-table-header file"
                                      style={{ paddingLeft: 14 }}
                                      title={tbl.path}
                                      onClick={() =>
                                        onPreviewFile?.({
                                          projectId: project.id,
                                          path: tbl.path,
                                          name: basenameOf(tbl.path),
                                        })
                                      }
                                    >
                                      <Icon name="library" />
                                      <span className="file-name">{basenameOf(tbl.path)}</span>
                                      {tbl.error && (
                                        <span className="lib-badge status-error" title={tbl.error}>
                                          {t('explorer.tableReadError')}
                                        </span>
                                      )}
                                    </button>
                                    {renderLibEntries(project, tbl.entries, tbl.kind)}
                                  </div>
                                ))}
                              </div>
                            )}
                          </React.Fragment>
                        );
                      })()}

                      {visibleSettings.length > 0 && (() => {
                        const groupKey = `${project.id}:settings`;
                        const open = !isFolded(groupKey);
                        return (
                          <React.Fragment>
                            <button
                              type="button"
                              className="tree-group"
                              aria-expanded={open}
                              onClick={() => handleToggleFold(groupKey)}
                            >
                              <Icon name={open ? 'chevronDown' : 'chevronRight'} className="chev" />
                              <Icon name="folder" />
                              <span>{t('explorer.settings')}</span>
                            </button>
                            {open && (
                              <div className="tree-children">
                                {visibleSettings.map((settingPath) => {
                                  const isCurrent =
                                    previewFile?.projectId === project.id &&
                                    previewFile.path === settingPath;
                                  return (
                                    <button
                                      key={settingPath}
                                      type="button"
                                      className={`file${isCurrent ? ' current' : ''}`}
                                      title={settingPath}
                                      onClick={() =>
                                        onPreviewFile?.({
                                          projectId: project.id,
                                          path: settingPath,
                                          name: basenameOf(settingPath),
                                        })
                                      }
                                    >
                                      <FileTypeIcon kind="settings" />
                                      <span className="file-name">{settingPath}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </React.Fragment>
                        );
                      })()}
                    </div>
                  )}
                </section>
              );
            });

            const nonNull = rendered.filter(Boolean);
            return nonNull.length > 0 ? nonNull : <p className="helper">{t('explorer.noMatches')}</p>;
          })()
        )}
      </div>

      <section className="outline">
        <button
          id="outline-toggle"
          type="button"
          className="section-toggle"
          aria-expanded={outlineOpen}
          onClick={() => setOutlineOpen((v) => !v)}
        >
          <Icon name={outlineOpen ? 'chevronDown' : 'chevronRight'} />
          <span>{t('explorer.objects')}</span>
          <span className="count" id="object-count">
            {outlineItems.length}
          </span>
        </button>

        {outlineOpen && (
          <div id="outline-list">
            {outlineItems.map((item) => {
              const kindKey = OUTLINE_KIND_KEYS[item.kind.toLowerCase()];
              const kindLabel = kindKey ? t(kindKey) : item.kind;
              const displayRef = item.ref || kindLabel;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-object={item.id}
                  data-kind={item.kind}
                  title={item.value ? `${kindLabel}: ${displayRef} · ${item.value}` : `${kindLabel}: ${displayRef}`}
                  className={`outline-item${item.selected ? ' chosen' : ''}`}
                  onClick={() => {
                    if (activeEngine) {
                      void activeEngine.select([item.id]);
                    }
                  }}
                >
                  <Icon name={outlineItemIcon(item.kind)} />
                  <span className="ref">{displayRef}</span>
                  <span className="item-value">{item.value}</span>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </aside>
  );
};
