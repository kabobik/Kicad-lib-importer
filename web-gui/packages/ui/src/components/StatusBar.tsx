import React from 'react';
import { useTaskStore, useWorkspaceStore } from '@kicad-web-gui/core';
import { Icon } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

export const StatusBar: React.FC = () => {
  const { locale, toggleLocale, t, fmtNum } = useI18n();
  const { activeTab, activeEngine, engineState, setDialog, commands } = useWorkbench();

  const projects = useWorkspaceStore((s) => s.projects);
  const dirtyDocs = useWorkspaceStore((s) => s.dirtyDocs);
  const dirtyProjects = useWorkspaceStore((s) => s.dirtyProjects);

  const tasks = useTaskStore((s) => s.tasks);
  const notices = useTaskStore((s) => s.notices);
  const cancelTask = useTaskStore((s) => s.cancelTask);
  const dismissNotice = useTaskStore((s) => s.dismissNotice);

  const activeProject = activeTab ? projects.get(activeTab.projectId) : null;
  const projectName = activeProject?.descriptor.name ?? t('statusBar.workspace');

  const isDirty = activeTab
    ? Boolean(
        dirtyDocs[activeTab.id] ||
          engineState.dirty ||
          (activeProject && dirtyProjects[activeProject.id]),
      )
    : false;

  const status = engineState.status;
  const coords = status?.coordinatesMm;
  const gridStep = status?.gridStepMm ?? 0.5;
  const currentTask = tasks[0] ?? null;

  return (
    <React.Fragment>
      <footer className="status-bar">
        <span className="status-project">
          <Icon name="project" />
          <span id="status-project-name">{projectName}</span>
        </span>

        {activeTab && (
          <button
            id="save-status"
            type="button"
            title={`${t('commands.save')} (Ctrl+S)`}
            onClick={() => void commands.execute('file.save')}
          >
            <Icon name={isDirty ? 'files' : 'check'} />
            <span>{isDirty ? t('statusBar.unsavedChanges') : t('statusBar.saved')}</span>
          </button>
        )}

        {currentTask && (
          <span className="task-pill" role="status">
            <span className="task-spinner" aria-hidden="true" />
            <span>{currentTask.label}</span>
            {typeof currentTask.progress === 'number' && (
              <span>{Math.round(currentTask.progress * 100)}%</span>
            )}
            {currentTask.cancellable && (
              <button
                type="button"
                className="task-cancel-btn"
                onClick={() => cancelTask(currentTask.id)}
              >
                {t('statusBar.cancelTask')}
              </button>
            )}
          </span>
        )}

        <span className="status-space" />

        {activeEngine && status?.hint && (
          <span id="tool-status" title={t('statusBar.activeTool')}>
            {status.hint}
          </span>
        )}

        {activeEngine && coords && (
          <span className="coordinates" id="coordinates">
            {t('statusBar.coordinates', {
              x: fmtNum(coords.x, 2),
              y: fmtNum(coords.y, 2),
            })}
          </span>
        )}

        {activeEngine && (
          <button
            id="grid-status"
            type="button"
            onClick={() => setDialog({ kind: 'grid-options' })}
          >
            <Icon name="grid" />
            <span>{t('statusBar.gridStep', { step: fmtNum(gridStep, 2) })}</span>
          </button>
        )}

        <button
          type="button"
          className="locale-toggle"
          title={t('statusBar.language')}
          aria-label={t('statusBar.language')}
          onClick={toggleLocale}
        >
          {locale === 'en' ? t('statusBar.switchToRu') : t('statusBar.switchToEn')}
        </button>
      </footer>

      {notices.length > 0 && (
        <div id="notice" className="notice-stack" role="status" aria-live="polite">
          {notices.map((n) => (
            <div key={n.id} className={`notice-toast${n.kind === 'error' ? ' error' : ''}`}>
              <span>{n.message}</span>
              <button
                type="button"
                className="quiet icon-button"
                aria-label={t('dialogs.close')}
                onClick={() => dismissNotice(n.id)}
              >
                <Icon name="close" />
              </button>
            </div>
          ))}
        </div>
      )}
    </React.Fragment>
  );
};
