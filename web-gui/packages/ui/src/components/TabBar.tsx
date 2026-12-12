import React, { useMemo } from 'react';
import { useWorkspaceStore } from '@kicad-web-gui/core';
import { FileTypeIcon, Icon } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

function dirnameOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx > 0 ? path.slice(0, idx) : '.';
}

export const TabBar: React.FC = () => {
  const { t } = useI18n();
  const { setDialog, requestCloseTab } = useWorkbench();

  const tabs = useWorkspaceStore((s) => s.tabs);
  const activeTabId = useWorkspaceStore((s) => s.activeTabId);
  const projects = useWorkspaceStore((s) => s.projects);
  const dirtyDocs = useWorkspaceStore((s) => s.dirtyDocs);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);

  const duplicateNames = useMemo(() => {
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const tab of tabs) {
      if (seen.has(tab.name)) {
        dupes.add(tab.name);
      }
      seen.add(tab.name);
    }
    return dupes;
  }, [tabs]);

  const stepTab = (offset: number) => {
    if (tabs.length === 0) return;
    const currentIdx = tabs.findIndex((tab) => tab.id === activeTabId);
    const nextIdx = (Math.max(0, currentIdx) + offset + tabs.length) % tabs.length;
    const next = tabs[nextIdx];
    if (next) {
      setActiveTab(next.id);
    }
  };

  return (
    <div className="tab-row">
      <div
        id="tabs"
        role="tablist"
        aria-label={t('stage.editorArea')}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            stepTab(1);
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            stepTab(-1);
          } else if (e.key === 'Delete' && activeTabId) {
            e.preventDefault();
            e.stopPropagation();
            requestCloseTab(activeTabId);
          }
        }}
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const isDirty = Boolean(dirtyDocs[tab.id]);
          const project = projects.get(tab.projectId);
          const projectName = project?.descriptor.name ?? tab.projectId;
          const sameProjectCollision = tabs.some(
            (other) => other.id !== tab.id && other.projectId === tab.projectId && other.name === tab.name,
          );
          const qualifier = sameProjectCollision
            ? `${projectName}/${dirnameOf(tab.path)}`
            : projectName;
          const fullTitle = `${projectName} / ${tab.path}${tab.instancePath ? ` (${tab.instancePath})` : ''}`;

          return (
            <div
              key={tab.id}
              className={`tab-shell${isActive ? ' active' : ''}`}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  requestCloseTab(tab.id);
                }
              }}
            >
              <button
                type="button"
                id={`tab-${tab.id}`}
                role="tab"
                className="tab"
                title={fullTitle}
                aria-selected={isActive}
                aria-controls="document-pane"
                tabIndex={isActive ? 0 : -1}
                data-doc={tab.id}
                onClick={() => setActiveTab(tab.id)}
              >
                <FileTypeIcon kind={tab.kind} />
                <span>{tab.name}</span>
                {duplicateNames.has(tab.name) && (
                  <small className="tab-project">{qualifier}</small>
                )}
              </button>
              <button
                type="button"
                className={`tab-close${isDirty ? ' dirty' : ''}`}
                data-close={tab.id}
                tabIndex={-1}
                title={`${t('commands.closeTab')} ${fullTitle}`}
                aria-label={`${t('commands.closeTab')} ${fullTitle}`}
                onClick={(e) => {
                  e.stopPropagation();
                  requestCloseTab(tab.id);
                }}
              >
                {isDirty && <i className="changed-dot" />}
                <Icon name="close" />
              </button>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        className="open-file"
        title={`${t('stage.openFileTooltip')} (Ctrl+O)`}
        aria-label={t('stage.openFileTooltip')}
        onClick={() => {
          if (projects.size === 0) {
            setDialog({ kind: 'open-project' });
          } else {
            setDialog({ kind: 'open-file' });
          }
        }}
      >
        <Icon name="plus" />
      </button>
    </div>
  );
};
