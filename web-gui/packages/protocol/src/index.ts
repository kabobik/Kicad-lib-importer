// ============================================================================
// 4.1 Core Document & Project Types
// ============================================================================

export type EditorKind = 'sch' | 'pcb' | 'sym' | 'fp';
export type ExplorerGroup = 'schematics' | 'boards' | 'libraries' | 'settings';

export interface DocumentRef {
  id: string;
  projectId: string;
  path: string;                 // Project-relative POSIX path, e.g. "sheets/power.kicad_sch"
  name: string;                 // Basename, e.g. "power.kicad_sch"
  kind: EditorKind;
  parentSheetPath?: string;     // For hierarchical sheet instances
  instancePath?: string;        // Unique hierarchical instance path, e.g. "/root/ampli_v/"
  sheetName?: string;           // Human label of sheet instance, e.g. "ampli_ht_vertical"
}

export interface ProjectLibraryEntry {
  name: string;
  uri: string;
  localPath: string | null;
  members: string[];
  entries?: ProjectLibraryEntry[];
  disabled?: boolean;
  status?: 'external' | 'missing' | 'cycle' | 'error' | '';
}

export interface ProjectLibraryTable {
  path: string;
  kind: 'sym' | 'fp' | 'design-block';
  entries: ProjectLibraryEntry[];
  error?: string;
}

export interface ProjectDescriptor {
  id: string;
  name: string;
  manifestPath: string;         // Path to .kicad_pro or standalone file
  rootDocuments: string[];      // Top-level schematics + board
  firstDocument: string | null;
  settingsFiles: string[];      // .kicad_pro, .kicad_dru, .kicad_wks, workbook
  libraryTables: ProjectLibraryTable[];
}

// ============================================================================
// 4.2 Contextual Properties (PropertyContext, PropertyField)
// ============================================================================

export type PropertyTargetKind = 'document' | 'selection' | 'tool';

export type PropertyFieldKind =
  | 'string'
  | 'number'
  | 'unit'
  | 'boolean'
  | 'enum'
  | 'color'
  | 'footprint'
  | 'action';

export interface PropertyField {
  id: string;
  label: string;
  kind: PropertyFieldKind;
  value: unknown;
  mixed?: boolean;              // True on multi-selection when values differ -> renders "Mixed values"
  readonly?: boolean;
  unit?: string;                // e.g. "mm", "°", "mil"
  step?: number;
  min?: number;
  max?: number;
  choices?: Array<{ value: string; label: string }>;
  actionId?: string;            // For kind === 'action'
}

export interface PropertyGroup {
  id: string;
  label: string;
  fields: PropertyField[];
}

export interface PropertyContext {
  target: PropertyTargetKind;
  title: string;                // e.g. "Resistor R1", "Resistors · 2", "Route Track"
  subtitle?: string;            // e.g. "Atlas_Passives:R_10K_0603"
  iconKind?: string;
  alternateTargets: Array<{ target: PropertyTargetKind; label: string }>;
  groups: PropertyGroup[];
}

// ============================================================================
// 4.3 Appearance (AppearanceState — 4 Editor Modes)
// ============================================================================

export type InactiveLayerMode = 'normal' | 'dim' | 'hide';

export interface LayerAppearance {
  id: string;                   // e.g. "F.Cu", "B.Cu", "F.SilkS", "F.CrtYd", "Edge.Cuts"
  name: string;
  color: string;
  visible: boolean;
  active?: boolean;
}

export interface ObjectAppearance {
  id: string;                   // e.g. "tracks", "pads", "vias", "zones", "references", "values", "text", "grid", "hiddenPins", "hiddenFields", "directives", "pinTypes"
  label: string;
  visible: boolean;
  opacity?: number;             // 0..100 when editor supports opacity (e.g., footprint pads)
  group?: string;               // e.g. "ercMarkers"
}

export interface NetAppearance {
  name: string;
  color: string;
  ratsnestVisible: boolean;
}

export interface AppearanceState {
  editorKind: EditorKind;
  supportsLayers: boolean;
  supportsOpacity: boolean;
  supportsNetsTab: boolean;
  layers: LayerAppearance[];
  activeLayerId?: string;
  inactiveLayerMode?: InactiveLayerMode;
  objects: ObjectAppearance[];
  nets: NetAppearance[];
}

// ============================================================================
// 4.4 Hierarchy, Nets, Tools, ERC/DRC
// ============================================================================

export interface SheetTreeNode {
  instancePath: string;         // Globally unique within schematic (fixes "/" collision)
  parentInstancePath: string | null;
  sheetUuid: string;
  name: string;                 // Instance name
  file: string;                 // Project-relative .kicad_sch path
  page: string;
  depth: number;
  children: SheetTreeNode[];
}

export interface NetPinRef {
  sheetPath: string;
  sheetName: string;
  itemId: string;
  ref: string;
  pinNumber: string;
  signal?: string;
}

export interface NetItem {
  name: string;
  netClass: string;
  trackLengthMm: number;
  viaCount: number;
  padCount: number;
  pins: NetPinRef[];
}

export type ToolId = 'select' | 'pan' | 'line' | 'via' | 'place' | 'measure';

export interface ToolDef {
  id: ToolId;
  label: string;
  shortcut?: string;
  icon: string;
  group: 'nav' | 'edit' | 'inspect';
  params?: PropertyField[];
}

export interface ErcDrcMarker {
  id: string;
  kind: 'erc' | 'drc';
  severity: 'error' | 'warning' | 'exclusion';
  code: string;
  message: string;
  documentPath: string;
  instancePath?: string;
  itemIds: string[];
  xMm: number;
  yMm: number;
}

// ============================================================================
// 4.5 EngineAdapter Contract (Push-based, Non-blocking)
// ============================================================================

export interface EngineStatus {
  coordinatesMm: { x: number; y: number } | null;
  zoom: number;
  gridVisible: boolean;
  gridStepMm: number;
  hint: string;
  activeTool: ToolId;
  activeLayerId?: string;
}

export interface EngineOutlineItem {
  id: string;
  ref: string;
  value: string;
  kind: string;
  selected: boolean;
}

export interface EngineViewportMount {
  container: HTMLElement;
}

export type ViewportMode = '2d' | '3d';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type PcbAlignMode =
  | 'left'
  | 'right'
  | 'top'
  | 'bottom'
  | 'center-x'
  | 'center-y'
  | 'distribute-x'
  | 'distribute-y';

export interface Pcb3dModelSpec {
  index: number;
  path: string;
  hidden?: boolean;
  offsetMm: Vec3;
  scale: Vec3;
  rotateDeg: Vec3;
}

export interface Pcb3dPadSpec {
  number: string;
  padType: string;       // 'smd' | 'thru_hole' | 'np_thru_hole' | 'connect'
  shape: string;         // 'rect' | 'roundrect' | 'circle' | 'oval' | 'trapezoid' | 'custom'
  xMm: number;           // footprint-local X (mm)
  yMm: number;           // footprint-local Y (mm, KiCad Y-down)
  angleDeg: number;      // pad angle (deg)
  widthMm: number;
  heightMm: number;
  roundrectRatio?: number;
  drillMm: number;
  drillHeightMm?: number;
  layers: string[];
  netName?: string;
}

export interface Pcb3dGraphic {
  kind: 'line' | 'rect' | 'circle' | 'arc' | 'poly';
  layer: string;
  widthMm: number;
  fill?: boolean;
  pointsMm: Array<[number, number]>; // line: [start, end]; rect: [start, end]; circle: [center, edge]; arc: [start, mid, end]; poly: vertices
}

export interface Pcb3dFootprint {
  id: string;            // UUID (matches EngineOutlineItem.id)
  ref: string;
  value: string;
  footprintLibId: string;
  schematicPath?: string;
  xMm: number;
  yMm: number;
  angleDeg: number;
  layer: 'F.Cu' | 'B.Cu';
  locked?: boolean;
  dnp?: boolean;
  excludeFromBom?: boolean;
  boundsLocalMm: { minX: number; minY: number; maxX: number; maxY: number };
  pads: Pcb3dPadSpec[];
  graphics: Pcb3dGraphic[];
  models: Pcb3dModelSpec[];
}

export interface Pcb3dTrack {
  id: string;
  startMm: [number, number];
  endMm: [number, number];
  widthMm: number;
  layer: string;
  netName?: string;
}

export interface Pcb3dVia {
  id: string;
  xMm: number;
  yMm: number;
  sizeMm: number;
  drillMm: number;
  layers: string[];
  netName?: string;
}

export interface Pcb3dZone {
  id: string;
  layer: string;
  netName: string;
  pointsMm: Array<[number, number]>;
}

export interface Pcb3dEmbeddedFile {
  name: string;
  type: string;
  dataRaw: string; // raw |...| block or decoded text/bytes marker
}

export interface Pcb3dSceneSnapshot {
  documentPath: string;
  boardThicknessMm: number;
  boardOutlineMm: Array<[number, number]>; // closed polygon in mm; derived from Edge.Cuts or fallback bounding box
  hasExplicitOutline: boolean;
  footprints: Pcb3dFootprint[];
  tracks: Pcb3dTrack[];
  vias: Pcb3dVia[];
  zones: Pcb3dZone[];
  boardGraphics: Pcb3dGraphic[];
  embeddedFiles: Pcb3dEmbeddedFile[];
  selectedIds: string[];
  highlightedNetName: string | null;
  crossProbedIds: string[];
  gridVisible: boolean;
  gridStepMm: number;
}

export interface PcbFootprintTransformOp {
  id: string;
  xMm?: number;
  yMm?: number;
  angleDeg?: number;
  deltaAngleDeg?: number;
  flipSide?: boolean;
}

export interface PcbModelTransformUpdate {
  footprintId: string;
  modelIndex: number;
  offsetMm?: Partial<Vec3>;
  rotateDeg?: Partial<Vec3>;
  scale?: Partial<Vec3>;
}

export interface EngineEventMap {
  ready: { documentPath: string };
  busy: { busy: boolean; label?: string };
  fatalError: { message: string };
  sheetChanged: { instancePath: string; file: string };
  hierarchyChanged: { roots: SheetTreeNode[] };
  selectionChanged: { ids: string[] };
  propertiesChanged: { context: PropertyContext };
  appearanceChanged: { state: AppearanceState };
  toolChanged: { tool: ToolId; hint: string };
  statusChanged: EngineStatus;
  dirtyChanged: { dirty: boolean };
  historyChanged: { canUndo: boolean; canRedo: boolean };
  crossProbe: { targetKind: EditorKind; documentPath?: string; itemIds: string[]; netName?: string };
  outlineChanged: { items: EngineOutlineItem[] };
  markersChanged: { markers: ErcDrcMarker[] };
  pcb3dSceneChanged: { scene: Pcb3dSceneSnapshot };
  viewportFocus: { xMm: number; yMm: number; itemIds?: string[] };
}

export interface EngineAdapter {
  readonly id: string;
  readonly kind: EditorKind;
  readonly ready: boolean;

  // Lifecycle & mounting
  boot(
    files: ReadonlyMap<string, Uint8Array>,
    entryPath: string,
    kind: EditorKind,
    projectManifestPath?: string,
    signal?: AbortSignal,
  ): Promise<void>;
  mountViewport(mount: EngineViewportMount): () => void;
  resize(width: number, height: number): void;
  dispose(): void;

  // Events (push-based; returns unsubscribe)
  on<K extends keyof EngineEventMap>(
    event: K,
    listener: (payload: EngineEventMap[K]) => void,
  ): () => void;

  // Hierarchy
  getSheetTree(): Promise<SheetTreeNode[]>;
  enterSheet(instancePath: string): Promise<void>;

  // Selection & Contextual Properties
  select(ids: string[]): Promise<void>;
  getOutline(): EngineOutlineItem[];
  getProperties(preferredTarget?: PropertyTargetKind): Promise<PropertyContext>;
  setProperty(fieldId: string, value: unknown, target?: PropertyTargetKind): Promise<void>;
  getToolParams(): Promise<PropertyField[]>;
  setToolParam(fieldId: string, value: unknown): Promise<void>;

  // Appearance
  getAppearance(): Promise<AppearanceState>;
  setLayerVisible(layerId: string, visible: boolean): Promise<void>;
  setActiveLayer(layerId: string): Promise<void>;
  setInactiveLayerMode(mode: InactiveLayerMode): Promise<void>;
  setObjectVisible(objectId: string, visible: boolean): Promise<void>;
  setObjectOpacity(objectId: string, opacity: number): Promise<void>;
  setNetAppearance(
    netName: string,
    patch: Partial<Pick<NetAppearance, 'color' | 'ratsnestVisible'>>,
  ): Promise<void>;

  // Tools, Navigation & Placement
  getAvailableTools(): ToolDef[];
  setTool(toolId: ToolId): Promise<void>;
  cancelTool(): Promise<void>;
  runAction(actionId: string): Promise<void>;
  screenToWorldMm?(viewportX: number, viewportY: number): { x: number; y: number } | null;
  placeSymbol(payload: KiCadLibraryPayload, positionMm?: { x: number; y: number }): Promise<void>;
  placeFootprint(payload: KiCadLibraryPayload, positionMm?: { x: number; y: number }): Promise<void>;
  zoomBy(factor: number): void;
  zoomFit(): void;
  setGrid(visible: boolean, stepMm?: number): void;
  getStatus(): EngineStatus;
  setChrome?(visible: boolean): Promise<void>;
  exportNetlist?(): Promise<string>;
  updateFromNetlist?(netlistSexpr: string): Promise<{ ok: boolean; summary?: string; warnings?: string[] }>;

  // Nets, ERC/DRC & Cross-Probing
  getNets(): Promise<NetItem[]>;
  highlightNet(netName: string | null): Promise<void>;
  crossProbeToCounterpart(itemIds: string[], netName?: string): Promise<void>;
  runERC(): Promise<ErcDrcMarker[]>;
  runDRC(): Promise<ErcDrcMarker[]>;
  getMarkers(): ErcDrcMarker[];
  focusMarker(markerId: string): Promise<void>;

  // Files, VFS Sync & History
  isDirty(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  undo(): Promise<void>;
  redo(): Promise<void>;
  save(): Promise<FileDelta[]>;
  syncFile(path: string, bytes: Uint8Array | null): Promise<void>;

  // Profile & Project Local State
  applyUserProfile?(profile: UserProfileV1): Promise<void>;
  getProjectLocalState?(): Promise<{ path: string; json: string } | null>;
  getProjectLocalStateSync?(): { path: string; json: string } | null;
  setTransientProjectPaths?(paths: ReadonlyArray<string>): void;

  // Interactive 3D PCB Layout Extensions
  getPcb3dScene?(): Pcb3dSceneSnapshot | null;
  moveItems?(moves: Array<{ id: string; xMm: number; yMm: number }>): Promise<void>;
  transformFootprints?(ops: PcbFootprintTransformOp[]): Promise<void>;
  alignFootprints?(params: { ids: string[]; mode: PcbAlignMode }): Promise<void>;
  setModelTransform?(update: PcbModelTransformUpdate): Promise<void>;
  focusItems?(itemIds: string[]): Promise<void>;
}

// ============================================================================
// 4.6 ProjectVFS, WorkspaceProvider, LibraryProvider, HostConfig, CommandRegistry
// ============================================================================

export interface FileDelta {
  path: string;
  bytes: Uint8Array | null;     // null = deleted
}

export interface ProjectVFS {
  readonly projectId: string;
  getFile(path: string): Uint8Array | undefined;
  listFiles(): string[];
  snapshot(): Map<string, Uint8Array>;
  applyChanges(sourceId: string, deltas: FileDelta[]): void;
  isDirty(path?: string): boolean;
  markSaved(paths?: string[]): void;
  subscribe(listener: (changedPaths: string[]) => void): () => void;
}

export interface ProjectRef {
  providerId: string;
  id: string;
  name: string;
  manifestPath?: string;
}

export interface ProjectSummary extends ProjectRef {
  hint?: string;
}

export interface ProjectSnapshot {
  ref: ProjectRef;
  files: Map<string, Uint8Array>;
  lazyFiles?: string[];         // Heavy 3D models deferred from initial download
  readOnly?: boolean;
}

export type WorkspaceInputKind = 'catalog' | 'directory-picker' | 'files' | 'instant';

export interface WorkspaceProvider {
  readonly id: string;
  readonly labelKey: string;    // i18n key
  readonly inputKind?: WorkspaceInputKind;
  readonly capabilities: {
    canBrowse: boolean;
    canSaveInPlace: boolean;
    canCreateProject: boolean;
    isHostIntegration?: boolean;
  };
  listProjects?(signal?: AbortSignal): Promise<ProjectSummary[]>;
  openProject(ref: ProjectRef, signal?: AbortSignal): Promise<ProjectSnapshot>;
  openFromPicker?(signal?: AbortSignal): Promise<ProjectSnapshot>;
  openFromFiles?(files: File | FileList, signal?: AbortSignal): Promise<ProjectSnapshot>;
  saveProject?(
    ref: ProjectRef,
    changes: FileDelta[],
    allFiles: ReadonlyMap<string, Uint8Array>,
    signal?: AbortSignal,
  ): Promise<void>;
  readLazyFile?(ref: ProjectRef, path: string, signal?: AbortSignal): Promise<Uint8Array>;
}

export interface ProjectArchiveExporter {
  exportZip(files: ReadonlyMap<string, Uint8Array>): Uint8Array;
}

export type EngineFactory = (kind: EditorKind) => EngineAdapter;

export type LibrarySourceKind =
  | 'kicad_sym'
  | 'kicad_lib'
  | 'kicad_pretty'
  | 'folder'
  | 'sqlite_dbl'
  | 'http';

export type LibrarySourceFormat =
  | 'kicad_sym'
  | 'kicad_lib'
  | 'kicad_sch_embedded'
  | 'kicad_pretty'
  | 'kicad_mod'
  | 'sqlite_dbl'
  | 'sqlite_auto'
  | 'postgres_dbl'
  | 'mysql_dbl'
  | 'odbc_dbl'
  | 'http'
  | 'httplib'
  | 'sym_lib_table'
  | 'fp_lib_table'
  | 'folder';

export type LibrarySourceScope = 'project' | 'global';

export type LibrarySourceStatus =
  | 'ready'
  | 'needs_reconnect'
  | 'needs_db'
  | 'needs_bridge'
  | 'missing_local'
  | 'indexing'
  | 'error'
  | 'disabled';

export interface LibrarySourceConfig {
  id: string;
  name: string;
  kind: LibrarySourceKind;
  scope: LibrarySourceScope;
  enabled: boolean;
  format?: LibrarySourceFormat;
  location?: string;
  description?: string;
  itemCount?: number;
  updatedAt?: string;
  status?: LibrarySourceStatus;
  error?: string;
  readonly?: boolean;
  hasToken?: boolean;
  hasCredentials?: boolean;
  embedded?: boolean;
}

export interface LibraryImportSummary {
  addedSources: LibrarySourceConfig[];
  totalSources: number;
  totalItems: number;
  countsByKind: Partial<Record<LibrarySourceKind, number>>;
  warnings: string[];
  skippedFiles: string[];
  timestamp: string;
}

export interface LibraryHttpSourceInput {
  name?: string;
  url: string;
  token?: string;
  authScheme?: 'Token' | 'Bearer';
}

export interface BaseLibraryResolver {
  resolveSymbolSexpr(libId: string): Promise<string | null>;
  resolveFootprintSexpr(libId: string): Promise<string | null>;
  resolveSymbolSexprWithTier?(
    libId: string,
  ): Promise<{ sexpr: string; tier: 'project' | 'global' | 'standard' } | null>;
  resolveFootprintSexprWithTier?(
    libId: string,
  ): Promise<{ sexpr: string; tier: 'project' | 'global' | 'standard' } | null>;
}

export interface LibraryManagerService {
  getSources(): LibrarySourceConfig[];
  subscribe?(listener: () => void): () => void;
  addFolderFromPicker?(): Promise<LibrarySourceConfig[]>;
  addFilesFromPicker?(): Promise<LibrarySourceConfig[]>;
  addFilesFromInput?(files: FileList | File[]): Promise<LibrarySourceConfig[]>;
  addDirectoryHandle?(dirHandle: unknown): Promise<LibrarySourceConfig[]>;
  addSqliteFromInput?(
    files: FileList | File[],
    options?: { nickname?: string; attachToSourceId?: string },
  ): Promise<LibrarySourceConfig[]>;
  attachSqliteToSource?(
    sourceId: string,
    files: FileList | File[],
  ): Promise<LibrarySourceConfig | null>;
  addHttpSource?(config: LibraryHttpSourceInput): Promise<LibrarySourceConfig>;
  syncHttpSource?(id: string): Promise<LibrarySourceConfig | null>;
  renameSource?(id: string, nextName: string): Promise<void>;
  setSourceEnabled(id: string, enabled: boolean): Promise<void>;
  removeSource(id: string): Promise<void>;
  reindexSource(id: string): Promise<void>;
  getLastImportSummary?(): LibraryImportSummary | null;
  clearLastImportSummary?(): void;
}

export interface WorkspaceServices {
  engineFactory: EngineFactory;
  archiveExporter?: ProjectArchiveExporter;
  workspaceProviders: WorkspaceProvider[];
  libraryProviders: LibraryProvider[];
  baseLibraryResolver?: BaseLibraryResolver;
  libraryManager?: LibraryManagerService;
  profileProvider?: ProfileProvider;
  connectLocalProfileDir?: () => Promise<void>;
}

export interface LibraryFieldDef {
  id: string;
  label: string;
  groupable?: boolean;
  defaultVisible?: boolean;
}

export interface LibraryRecord {
  id: string;                   // e.g. "LibSql:MBRD835LG"
  providerId: string;
  name: string;
  refPrefix: string;
  symbolLibId?: string;
  footprintLibId?: string;
  fields: Record<string, string>;
  scope?: 'project' | 'global' | 'standard' | 'host';
  sourceId?: string;
  sourceName?: string;
  itemKind?: 'symbol' | 'footprint' | 'part';
  symbolSexpr?: string;
  footprintSexpr?: string;
}

export type LibraryItem = LibraryRecord;
export type LibraryPart = LibraryRecord;

export interface KiCadLibraryPayload {
  recordId: string;
  name: string;
  refPrefix: string;
  symbolLibId?: string;
  footprintLibId?: string;
  fields: Record<string, string>;
  symbolData?: string;
  footprintData?: string;
}

export interface LibraryProvider {
  readonly id: string;
  readonly label: string;
  readonly scope: 'global' | 'project' | 'remote';
  listFields(): Promise<LibraryFieldDef[]>;
  query(
    params: { search?: string; filters?: Record<string, string>; limit?: number },
    signal?: AbortSignal,
  ): Promise<LibraryRecord[]>;
  getPreview?(
    recordId: string,
    signal?: AbortSignal,
  ): Promise<{ symbolSvg?: string; footprintSvg?: string }>;
  resolvePayload(recordId: string, signal?: AbortSignal): Promise<KiCadLibraryPayload>;
}

export interface HostConfig {
  appName?: string;             // Optional branding override; default standalone = "KiCad"
  dblBridgeUrl?: string;        // Optional override (e.g. "/api/dbl"); defaults to "/api/dbl"
  engine?: {
    mode?: 'auto' | 'wasm' | 'mock';
    wasmUrl?: string;           // Same-origin relative path, e.g. "engine/kicad_engine.js"
  };
  edaCore?: {
    catalog: string;            // Same-origin relative path e.g. "/kicad/api/workspaces"
    files: string;              // Same-origin relative path template with "/0/"
    raw: string;                // Same-origin relative path template with "/0/"
    viewer?: string;
    libraryQuery?: string;
  };
  profile?: HostProfileConfig;
}

export interface CommandDef {
  id: string;
  labelKey: string;
  shortcut?: string;
  category?: string;
  isEnabled?: () => boolean;
  isChecked?: () => boolean;
  run: () => void | Promise<void>;
}

export interface BackgroundTask {
  id: string;
  label: string;
  progress?: number;            // 0..1 indeterminate if undefined
  cancellable: boolean;
  cancel: () => void;
}

// ============================================================================
// 4.7 UserProfile v1, ProfileProvider & HostProfileConfig
// ============================================================================

export type GridStyle = 'dots' | 'lines' | 'small_crosses';
export type DisplayUnits = 'mm' | 'mil' | 'in';
export type CursorStyle = 'small_cross' | 'full_cross';
export type RoutingMode = 'highlight' | 'shove' | 'walkaround';
export type MagneticOption = 'off' | 'routing' | 'always';
export type ProfileProviderKind = 'indexeddb' | 'local-dir' | 'http' | 'memory';

export interface EditorGridSettings {
  visible: boolean;
  stepMm: number;
  presetsMm: number[];
  style: GridStyle;
  minSpacingPx: number;
  overridesEnabled: boolean;
}

export interface EditorProfileSettings {
  grid: EditorGridSettings;
  units: DisplayUnits;
  cursorStyle: CursorStyle;
  // Optional PCB / Footprint display fields
  trackFill?: boolean;
  viaFill?: boolean;
  padFill?: boolean;
  padNumbers?: boolean;
  padClearance?: boolean;
  ratsnestGlobal?: boolean;
  ratsnestFootprint?: boolean;
  showPageBorders?: boolean;
  // Optional Schematic / Symbol display fields
  showHiddenPins?: boolean;
  showHiddenFields?: boolean;
  showDirectiveLabels?: boolean;
  showErcErrors?: boolean;
  showErcWarnings?: boolean;
  showErcExclusions?: boolean;
  showPinElectricalType?: boolean;
}

export interface InputProfileSettings {
  centerOnZoom: boolean;
  zoomAcceleration: boolean;
  reverseScrollZoom: boolean;
  autoPan: boolean;
  horizontalPan: boolean;
  reverseScrollPanH: boolean;
}

export interface RoutingProfileSettings {
  mode: RoutingMode;
  magneticPads: MagneticOption;
  magneticTracks: MagneticOption;
  showClearance: MagneticOption;
}

export interface AppearanceProfileSettings {
  colorTheme: string;
  hicontrastDimmingFactor: number;
  customColors?: Record<string, string>;
}

export type MenuBarMode = 'compact' | 'classic';
export type LibraryScopeFilter = 'all' | 'project' | 'global';

export interface LibraryUiProfileSettings {
  visibleFields?: string[];
  columnOrder?: string[];
  groupBy?: string[];
  scopeFilter?: LibraryScopeFilter;
}

export interface UiProfileSettings {
  locale?: 'en' | 'ru';
  menuBarMode?: MenuBarMode;
  layout?: {
    leftOpen?: boolean;
    rightOpen?: boolean;
    leftWidth?: number;
    rightWidth?: number;
  };
  libraryColumns?: Record<string, boolean>;
  library?: LibraryUiProfileSettings;
}

export interface UserProfileV1 {
  schemaVersion: 1;
  updatedAt: string; // ISO-8601
  editors: {
    sch: EditorProfileSettings;
    pcb: EditorProfileSettings;
    sym: EditorProfileSettings;
    fp: EditorProfileSettings;
  };
  input: InputProfileSettings;
  routing: RoutingProfileSettings;
  appearance: AppearanceProfileSettings;
  hotkeys: Record<string, string>;
  ui: UiProfileSettings;
  libraries: LibrarySourceConfig[];
}

export interface ProfileImportReport {
  importedSections: string[];
  importedFiles: string[];
  skippedItems: string[];
  warnings: string[];
}

export interface ProfileProvider {
  readonly id: string;
  readonly label: string;
  readonly kind: ProfileProviderKind;
  loadProfile(signal?: AbortSignal): Promise<UserProfileV1 | null>;
  saveProfile(profile: UserProfileV1, signal?: AbortSignal): Promise<void>;
  loadProjectLocalState(projectKey: string, signal?: AbortSignal): Promise<string | null>;
  saveProjectLocalState(
    projectKey: string,
    prlJson: string,
    signal?: AbortSignal,
  ): Promise<void>;
  resetProfile?(signal?: AbortSignal): Promise<void>;
}

export interface HostProfileConfig {
  endpoint: string;
  headers?: Record<string, string>;
  withCredentials?: boolean;
}

// ============================================================================
// 4.8 DBL Bridge Wire Protocol (PostgreSQL / MySQL Sidecar)
// ============================================================================

export interface DblBridgeLibraryQuerySpec {
  name: string;
  table: string;
  key?: string;
  symbols?: string;
  footprints?: string;
  fields?: Array<{ column: string; name?: string }>;
  properties?: Record<string, string>;
}

export interface DblBridgeQueryRequest {
  connectionString: string;
  libraries: DblBridgeLibraryQuerySpec[];
  limitPerTable?: number;
}

export interface DblBridgeTableResult {
  name: string;
  table: string;
  rowCount: number;
  rows: Array<Record<string, unknown>>;
}

export interface DblBridgeQueryResponse {
  ok: true;
  driver: 'postgres' | 'mysql';
  host: string;
  port: number;
  database: string;
  tables: DblBridgeTableResult[];
  warnings: string[];
}
