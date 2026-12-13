import React from 'react';
import type { DisplayUnits } from '@kicad-web-gui/protocol';
import { useProfileStore, useTaskStore, useWorkspaceStore } from '@kicad-web-gui/core';
import { Icon } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

const UNIT_CYCLE: readonly DisplayUnits[] = ['mm', 'mil', 'in'];

function mmToDisplayUnit(mm: number, units: DisplayUnits): { value: number; decimals: number } {
  if (units === 'mil') {
    return { value: mm / 0.0254, decimals: 1 };
  }
  if (units === 'in') {
    return { value: mm / 25.4, decimals: 4 };
  }
  return { value: mm, decimals: 2 };
}

function unitLabel(units: DisplayUnits, locale: string): string {
  if (units === 'mm') return locale === 'ru' ? 'мм' : 'mm';
  if (units === 'mil') return locale === 'ru' ? 'мил' : 'mil';
  return locale === 'ru' ? 'дюйм' : 'in';
}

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
  const profile = useProfileStore((s) => s.profile);
  const updateProfile = useProfileStore((s) => s.updateProfile);

  const activeProject = activeTab ? projects.get(activeTab.projectId) : null;
  const projectName = activeProject?.descriptor.name ?? t('statusBar.workspace');
  const activeUnits: DisplayUnits = activeTab ? profile.editors[activeTab.kind].units : 'mm';
  const activeUnitText = unitLabel(activeUnits, locale);

  const cycleUnits = () => {
    if (!activeTab) return;
    const idx = UNIT_CYCLE.indexOf(activeUnits);
    const nextUnits = UNIT_CYCLE[(idx + 1) % UNIT_CYCLE.length];
    updateProfile({
      editors: {
        [activeTab.kind]: { units: nextUnits },
      } as Partial<typeof profile.editors>,
    });
  };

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
            {t('statusBar.coordinatesUnits', {
              x: fmtNum(
                mmToDisplayUnit(coords.x, activeUnits).value,
                mmToDisplayUnit(coords.x, activeUnits).decimals,
              ),
              y: fmtNum(
                mmToDisplayUnit(coords.y, activeUnits).value,
                mmToDisplayUnit(coords.y, activeUnits).decimals,
              ),
              unit: activeUnitText,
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
            <span>
              {t('statusBar.gridStepUnits', {
                step: fmtNum(
                  mmToDisplayUnit(gridStep, activeUnits).value,
                  mmToDisplayUnit(gridStep, activeUnits).decimals,
                ),
                unit: activeUnitText,
              })}
            </span>
          </button>
        )}

        {activeTab && (
          <button
            id="units-status"
            type="button"
            className="locale-toggle"
            title={t('statusBar.units')}
            aria-label={t('statusBar.units')}
            onClick={cycleUnits}
          >
            {activeUnitText}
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
