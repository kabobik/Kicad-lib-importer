import React from 'react';
import type { EditorKind, ToolDef, ToolId } from '@kicad-web-gui/protocol';
import { Icon, type IconName } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

function toolIcon(tool: ToolDef, editorKind: EditorKind): IconName {
  if (tool.icon === 'cursor' || tool.id === 'select') return 'cursor';
  if (tool.icon === 'hand' || tool.id === 'pan') return 'hand';
  if (tool.icon === 'route' || tool.id === 'line') return 'route';
  if (tool.icon === 'via' || tool.id === 'via') return 'via';
  if (tool.icon === 'pad') return 'pad';
  if (tool.icon === 'pin') return 'pin';
  if (tool.icon === 'rect' || tool.id === 'rect') return 'rect';
  if (tool.icon === 'circle' || tool.id === 'circle') return 'circle';
  if (tool.icon === 'text' || tool.id === 'text') return 'text';
  if (tool.icon === 'label' || tool.id === 'label') return 'label';
  if (tool.icon === 'zone' || tool.id === 'zone') return 'zone';
  if (tool.icon === 'ruler' || tool.id === 'measure') return 'ruler';
  if (tool.icon === 'fp') return 'fp';
  if (tool.id === 'place') {
    if (editorKind === 'sym') return 'pin';
    if (editorKind === 'fp') return 'pad';
    if (editorKind === 'pcb') return 'fp';
    return 'sym';
  }
  return 'sym';
}

export const ToolDock: React.FC = () => {
  const { t } = useI18n();
  const { activeTab, activeEngine, engineState, setPendingPlacePart } = useWorkbench();

  if (!activeTab || !activeEngine) {
    return null;
  }

  const tools = activeEngine.getAvailableTools();
  const activeTool: ToolId = engineState.status?.activeTool ?? 'select';

  const toolLabel = (tool: ToolDef): string => {
    if (tool.id === 'select') return t('commands.toolSelect');
    if (tool.id === 'pan') return t('commands.toolPan');
    if (tool.id === 'line') {
      if (activeTab.kind === 'pcb') return t('commands.routeTrack');
      if (activeTab.kind === 'sch') return t('commands.drawWire');
      if (activeTab.kind === 'sym') return t('commands.drawPolyline');
      return t('commands.drawLine');
    }
    if (tool.id === 'via') {
      return activeTab.kind === 'sch' ? t('commands.placeJunction') : t('commands.placeVia');
    }
    if (tool.id === 'label') return t('commands.placeLabel');
    if (tool.id === 'rect') return t('commands.drawRectangle');
    if (tool.id === 'circle') return t('commands.drawCircle');
    if (tool.id === 'text') return t('commands.placeText');
    if (tool.id === 'zone') return t('commands.drawZone');
    if (tool.id === 'measure') return t('commands.measureDistance');
    if (tool.id === 'place') {
      if (activeTab.kind === 'sym') return t('commands.placePin');
      if (activeTab.kind === 'fp') return t('commands.placePad');
      if (activeTab.kind === 'pcb') return t('commands.placeFootprint');
      return t('commands.placeSymbol');
    }
    return tool.label;
  };

  return (
    <div id="canvas-tools" className="tool-dock" role="toolbar" aria-label={t('stage.toolsAriaLabel')}>
      {tools.map((tool, idx) => {
        const prevGroup = idx > 0 ? tools[idx - 1].group : tool.group;
        const showDivider = idx > 0 && prevGroup !== tool.group;
        const selected = activeTool === tool.id;
        const label = toolLabel(tool);
        const fullTitle = tool.shortcut ? `${label} (${tool.shortcut})` : label;

        return (
          <React.Fragment key={tool.id}>
            {showDivider && <i className="divider" />}
            <button
              type="button"
              data-tool={tool.id}
              className={selected ? 'selected' : undefined}
              aria-pressed={selected}
              title={fullTitle}
              aria-label={fullTitle}
              onClick={() => {
                if (tool.id !== 'place') {
                  setPendingPlacePart(null);
                }
                void activeEngine.setTool(tool.id);
              }}
            >
              <Icon name={toolIcon(tool, activeTab.kind)} />
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
};
