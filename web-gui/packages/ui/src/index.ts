export { WorkbenchShell, type WorkbenchShellProps } from './components/WorkbenchShell';
export { MenuBar } from './components/MenuBar';
export { ActivityRail } from './components/ActivityRail';
export { TabBar } from './components/TabBar';
export { BreadcrumbBar } from './components/BreadcrumbBar';
export { ExplorerPanel, type ExplorerPanelProps } from './components/ExplorerPanel';
export { PropertiesPanel } from './components/PropertiesPanel';
export {
  Dialogs,
  ModalFrame,
  PreferencesDialog,
  type PreferencesDialogProps,
  type PreferencesTabId,
} from './components/Dialogs';
export {
  LibraryManagerDialog,
  type LibraryFormatFilter,
  type LibraryManagerDialogProps,
} from './components/LibraryManagerDialog';
export { LibraryPanel, type LibraryPanelProps } from './components/LibraryPanel';
export { AppearancePanel } from './components/AppearancePanel';
export { NetsPanel } from './components/NetsPanel';
export { EditorStage, type EditorStageProps } from './components/EditorStage';
export { ToolDock } from './components/ToolDock';
export { StatusBar } from './components/StatusBar';
export { CommandPalette } from './components/CommandPalette';
export { Icon, FileTypeIcon, type IconName, type IconProps } from './components/Icons';
export {
  WorkbenchContext,
  useWorkbench,
  useI18n,
  PanelHeader,
  enrichLibraryPayload,
  type DialogState,
  type PreferencesDialogTab,
  type WorkbenchContextValue,
  type ActiveEngineSnapshot,
} from './workbench-context';
