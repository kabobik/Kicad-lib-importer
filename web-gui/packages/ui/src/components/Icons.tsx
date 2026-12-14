import React from 'react';
import type { EditorKind } from '@kicad-web-gui/protocol';

export type IconName =
  | 'brand'
  | 'board'
  | 'pcb'
  | 'sch'
  | 'sym'
  | 'fp'
  | 'files'
  | 'folder'
  | 'folderPlus'
  | 'project'
  | 'library'
  | 'search'
  | 'panelLeft'
  | 'panelRight'
  | 'menu'
  | 'close'
  | 'chevronDown'
  | 'chevronRight'
  | 'plus'
  | 'minus'
  | 'cursor'
  | 'hand'
  | 'route'
  | 'via'
  | 'pin'
  | 'ruler'
  | 'grid'
  | 'fit'
  | 'eye'
  | 'eyeOff'
  | 'check'
  | 'layers'
  | 'keyboard'
  | 'settings'
  | 'gear'
  | 'angle'
  | 'saved'
  | 'place'
  | 'measure'
  | 'cube'
  | 'rotate'
  | 'flip'
  | 'align'
  | 'move3d'
  | 'scale3d'
  | 'magnet'
  | 'crossProbe';

const ICON_PATHS: Record<IconName, string> = {
  brand: 'M4 5v14 M5 14l9-9 M9 10l8 9 M15 5h4 M17 19h3',
  board: 'M4 4h13l3 3v13H4z M8 8h3v3H8z M13 16h3v-3h2 M7 15v2h2',
  pcb: 'M4 4h13l3 3v13H4z M8 8h3v3H8z M13 16h3v-3h2 M7 15v2h2',
  sch: 'M3 12h4m10 0h4 M7 9h10v6H7z M5 5v3m14 8v3',
  sym: 'M6 6h12v12H6z M3 9h3m-3 6h3m12-6h3m-3 6h3 M9 3v3m6-3v3m-6 12v3m6-3v3',
  fp: 'M7 7h10v10H7z M4 7v2m0 2v2m0 2v2m16-10v2m0 2v2m0 2v2 M7 4h2m2 0h2m2 0h2M7 20h2m2 0h2m2 0h2',
  files: 'M5 6H3v15h12v-2 M8 3h8l4 4v10H8z M16 3v5h4',
  folder: 'M3 7h7l2 2h9v10H3z M3 7V5h7l2 2h6',
  folderPlus: 'M3 7h7l2 2h9v10H3z M3 7V5h7l2 2h6 M12 11v6m-3-3h6',
  project: 'M3 6h7l2 2h9v11H3z M8 12h3v3h4v-3h2',
  library: 'M3 5h4v14H3z M9 5h4v14H9z M15 6l4-1 3 13-4 1z',
  search: 'M16 16l4.5 4.5 M17 10.5a6.5 6.5 0 1 1-13 0a6.5 6.5 0 1 1 13 0',
  panelLeft: 'M3 4h18v16H3z M9 4v16 M5.5 8h1m-1 3h1',
  panelRight: 'M3 4h18v16H3z M15 4v16 M17.5 8h1m-1 3h1',
  menu: 'M3 6h18M3 12h18M3 18h18',
  close: 'M6 6l12 12M18 6L6 18',
  chevronDown: 'M5 9l7 7 7-7',
  chevronRight: 'M9 5l7 7-7 7',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  cursor: 'M5 3l14 10-7 1-3 7z',
  hand:
    'M7 13V7a1.5 1.5 0 0 1 3 0v5-8a1.5 1.5 0 0 1 3 0v8-7a1.5 1.5 0 0 1 3 0v7-5a1.5 1.5 0 0 1 3 0v8q0 5-5 6h-3q-2 0-4-3l-4-5q-1-2 1-2z',
  route: 'M3 17h5l7-10h6 M5 17a2 2 0 1 1-4 0a2 2 0 1 1 4 0 M22 7a2 2 0 1 1-4 0a2 2 0 1 1 4 0',
  via: 'M20 12a8 8 0 1 1-16 0a8 8 0 1 1 16 0 M15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0',
  pin: 'M3 12h14 M21 12a2 2 0 1 1-4 0a2 2 0 1 1 4 0',
  ruler: 'M3 16L16 3l5 5L8 21z M8 12l3 3m0-6 2 2m1-5 3 3',
  measure: 'M3 16L16 3l5 5L8 21z M8 12l3 3m0-6 2 2m1-5 3 3',
  grid: 'M5 3v18m7-18v18m7-18v18M3 5h18M3 12h18M3 19h18',
  fit: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5 M9 9h6v6H9z',
  eye: 'M2 12q10-14 20 0-10 14-20 0z M15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0',
  eyeOff: 'M3 3l18 18 M3 11l-1 1q7 9 14 5 M8 7q8-4 14 5l-3 3',
  check: 'M4 12l5 5L20 6',
  layers: 'M2 8l10-5 10 5-10 5z M3 12l9 5 9-5m-18 5 9 5 9-5',
  keyboard: 'M2 5h20v14H2z M5 9h1m3 0h1m3 0h1m3 0h1 M5 12h1m3 0h1m3 0h1m3 0h1 M7 16h10',
  settings:
    'M4 7h5m4 0h7 M4 17h9m4 0h3 M13 7a2 2 0 1 1-4 0a2 2 0 1 1 4 0 M17 17a2 2 0 1 1-4 0a2 2 0 1 1 4 0',
  gear:
    'M12 15a3 3 0 1 0 0-6a3 3 0 0 0 0 6z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33a1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  angle: 'M4 19h16M4 19L16 5 M12 19q0-4-3-6',
  saved: 'M3 4h14l4 4v12H3z M7 4v6h9V4 M7 20v-6h10v6',
  place: 'M6 6h12v12H6z M3 9h3m-3 6h3m12-6h3m-3 6h3 M9 3v3m6-3v3m-6 12v3m6-3v3',
  cube: 'M12 3l8 4.5v9L12 21l-8-4.5v-9z M4 7.5l8 4.5 8-4.5 M12 12v9',
  rotate: 'M4 12a8 8 0 1 0 3-6.2 M4 4v5h5',
  flip: 'M12 3v18 M8 7H4l4 10H4 M16 7h4l-4 10h4',
  align: 'M4 4v16 M8 7h10v4H8z M8 14h6v4H8z',
  move3d: 'M12 3v18 M3 12h18 M9 6l3-3 3 3 M9 18l3 3 3-3 M6 9l-3 3 3 3 M18 9l3 3-3 3',
  scale3d: 'M4 14v6h6 M20 10V4h-6 M4 20l6-6 M20 4l-6 6',
  magnet: 'M6 4v7a6 6 0 0 0 12 0V4 M6 8h3 M15 8h3',
  crossProbe: 'M12 3v4m0 10v4M3 12h4m10 0h4 M12 12a3 3 0 1 0 0 .01',
};

export interface IconProps {
  name: IconName | string;
  className?: string;
  title?: string;
}

export const Icon: React.FC<IconProps> = ({ name, className, title }) => {
  const d = ICON_PATHS[name as IconName] ?? ICON_PATHS.files;
  const strokeWidth = name === 'brand' ? 2.6 : 1.7;
  return (
    <span className={className} data-icon={name} aria-hidden={title ? undefined : true} title={title}>
      <svg
        className="svg-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={d} />
      </svg>
    </span>
  );
};

export const FileTypeIcon: React.FC<{ kind: EditorKind | 'settings' | 'library' }> = ({ kind }) => {
  if (kind === 'pcb') return <Icon name="board" className="type-board" />;
  if (kind === 'sch') return <Icon name="sch" className="type-sch" />;
  if (kind === 'sym') return <Icon name="sym" className="type-sym" />;
  if (kind === 'fp') return <Icon name="fp" className="type-fp" />;
  if (kind === 'library') return <Icon name="library" className="type-sym" />;
  return <Icon name="settings" />;
};
