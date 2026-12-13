import React from 'react';
import { useLayoutStore, type PanelId } from '@kicad-web-gui/core';
import { Icon, type IconName } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

interface RailItem {
  id: 'files' | 'search' | 'library' | 'properties' | 'appearance' | 'nets';
  panel: PanelId;
  icon: IconName;
  labelKey: string;
}

const RAIL_ITEMS: RailItem[] = [
  { id: 'files', panel: 'files', icon: 'files', labelKey: 'rail.explorer' },
  { id: 'search', panel: 'files', icon: 'search', labelKey: 'rail.search' },
  { id: 'library', panel: 'library', icon: 'library', labelKey: 'rail.library' },
  { id: 'properties', panel: 'properties', icon: 'settings', labelKey: 'rail.properties' },
  { id: 'appearance', panel: 'appearance', icon: 'eye', labelKey: 'rail.appearance' },
  { id: 'nets', panel: 'nets', icon: 'route', labelKey: 'rail.nets' },
];

export const ActivityRail: React.FC = () => {
  const { t } = useI18n();
  const { setDialog } = useWorkbench();

  const leftOpen = useLayoutStore((s) => s.leftOpen);
  const rightOpen = useLayoutStore((s) => s.rightOpen);
  const sideOf = useLayoutStore((s) => s.sideOf);
  const activeLeftPanel = useLayoutStore((s) => s.activeLeftPanel);
  const activeRightPanel = useLayoutStore((s) => s.activeRightPanel);
  const explorerMode = useLayoutStore((s) => s.explorerMode);
  const openPanel = useLayoutStore((s) => s.openPanel);

  const isSelected = (item: RailItem): boolean => {
    const side = sideOf[item.panel];
    const sideOpen = side === 'left' ? leftOpen : rightOpen;
    const activeOnSide = side === 'left' ? activeLeftPanel : activeRightPanel;
    if (!sideOpen || activeOnSide !== item.panel) {
      return false;
    }
    if (item.panel === 'files') {
      return item.id === explorerMode;
    }
    return true;
  };

  return (
    <nav className="rail" aria-label={t('rail.panels')}>
      {RAIL_ITEMS.map((item) => {
        const selected = isSelected(item);
        const label = t(item.labelKey);
        return (
          <button
            key={item.id}
            type="button"
            className={`rail-btn${selected ? ' selected' : ''}`}
            data-mode={item.id}
            title={label}
            aria-label={label}
            aria-pressed={selected}
            onClick={() => {
              if (item.panel === 'files') {
                openPanel('files', undefined, item.id === 'search' ? 'search' : 'files');
              } else {
                openPanel(item.panel);
              }
            }}
          >
            <Icon name={item.icon} />
          </button>
        );
      })}

      <div className="rail-spacer" />

      <button
        type="button"
        className="rail-btn"
        title={`${t('rail.shortcuts')} (F1)`}
        aria-label={t('rail.shortcuts')}
        onClick={() => setDialog({ kind: 'shortcuts' })}
      >
        <Icon name="keyboard" />
      </button>
      <button
        type="button"
        className="rail-btn"
        title={t('rail.preferences')}
        aria-label={t('rail.preferences')}
        onClick={() => setDialog({ kind: 'grid-options' })}
      >
        <Icon name="settings" />
      </button>
      <button
        type="button"
        className="rail-btn"
        data-action="preferences"
        title={`${t('commands.preferences').replace(/…$/, '')} (Ctrl+,)`}
        aria-label={t('dialogs.preferencesTitle')}
        onClick={() => setDialog({ kind: 'preferences' })}
      >
        <Icon name="gear" />
      </button>
    </nav>
  );
};
