import type {
  AppearanceState,
  EditorKind,
  EngineAdapter,
  EngineOutlineItem,
  EngineStatus,
  ErcDrcMarker,
  InactiveLayerMode,
  KiCadLibraryPayload,
  NetAppearance,
  NetItem,
  PropertyContext,
  PropertyField,
  PropertyTargetKind,
  SheetTreeNode,
  ToolDef,
  ToolId,
  UserProfileV1,
} from '@kicad-web-gui/protocol';
import { MockEngineAdapter, type MockEngineOptions } from './mock-engine';
import {
  WasmEngineAdapter,
  type WasmBridgeLoader,
  type WasmEngineOptions,
} from './wasm-engine';

export const WASM_BRIDGE_PROTOCOL_VERSION = 1 as const;

export type WasmBridgeEventHandler = (eventName: string, payloadJson: string) => void;

export class WasmRuntimeUnavailableError extends Error {
  readonly code = 'WASM_RUNTIME_UNAVAILABLE';

  constructor(
    message = 'KiCad 10.0.8 WebAssembly runtime is not bundled in this standalone build. Use "mock" engine mode or configure an external KiCad WASM bridge v1 artifact.',
  ) {
    super(message);
    this.name = 'WasmRuntimeUnavailableError';
  }
}

/**
 * Embind bridge v1 interface expected from a future KiCad 10.0.8 WebAssembly module.
 * All methods operate on JSON-serializable payloads or typed buffers across the JS/WASM boundary.
 */
export interface WasmBridgeModule {
  readonly bridgeVersion: number;

  // Push event callback from C++ to JS (eliminates polling)
  setEventHandler?(handler: WasmBridgeEventHandler | null): void;

  // Virtual filesystem mounted into WASM runtime
  writeFile(path: string, bytes: Uint8Array): void;
  writeTransientFile?(path: string, bytes: Uint8Array): void;
  readFile(path: string): Uint8Array | null;
  deleteFile(path: string): void;

  // Profile & project local state
  setInitialProfile?(profileJson: string, configFilesJson?: string): void;
  applyUserProfile?(profileJson: string): boolean;
  getProjectLocalStateJson?(): string | null;

  // Document lifecycle
  openDocument(entryPath: string, kind: EditorKind, projectManifestPath?: string): Promise<boolean>;
  closeDocument(): void;
  isBusy(): boolean;
  setChromeVisible(visible: boolean): void;

  // Viewport & coordinates
  attachCanvas(canvasId: string, width: number, height: number, dpr: number): void;
  resizeViewport(width: number, height: number, dpr: number): void;
  screenToWorldMm(viewportX: number, viewportY: number): { x: number; y: number } | null;
  zoomBy(factor: number): void;
  zoomFit(): void;
  setGrid(visible: boolean, stepMm?: number): void;
  getStatusJson(): string; // JSON -> EngineStatus

  // Hierarchy
  getSheetTreeJson(): string; // JSON -> SheetTreeNode[]
  enterSheet(instancePath: string): Promise<boolean>;

  // Selection & Properties
  select(idsJson: string): void;
  getOutlineJson(): string; // JSON -> EngineOutlineItem[]
  getPropertiesJson(preferredTarget?: PropertyTargetKind): string; // JSON -> PropertyContext
  setPropertyJson(fieldId: string, valueJson: string, target?: PropertyTargetKind): boolean;
  getToolParamsJson(): string; // JSON -> PropertyField[]
  setToolParamJson(fieldId: string, valueJson: string): boolean;

  // Appearance
  getAppearanceJson(): string; // JSON -> AppearanceState
  setLayerVisible(layerId: string, visible: boolean): void;
  setActiveLayer(layerId: string): void;
  setInactiveLayerMode(mode: InactiveLayerMode): void;
  setObjectVisible(objectId: string, visible: boolean): void;
  setObjectOpacity(objectId: string, opacity: number): void;
  setNetAppearanceJson(
    netName: string,
    patchJson: string, // JSON -> Partial<Pick<NetAppearance, 'color' | 'ratsnestVisible'>>
  ): void;

  // Tools & Placement
  getAvailableToolsJson(): string; // JSON -> ToolDef[]
  setTool(toolId: ToolId): void;
  cancelTool(): void;
  runAction(actionId: string): boolean;
  placeSymbolJson(payloadJson: string, positionOrX?: string | number, yMm?: number): boolean;
  placeFootprintJson(payloadJson: string, positionOrX?: string | number, yMm?: number): boolean;

  // Nets & Checks
  getNetsJson(): string; // JSON -> NetItem[]
  highlightNet(netName: string | null): void;
  resolveCrossProbeIds?(itemIdsJson: string): string;
  runERCJson(): Promise<string>; // JSON -> ErcDrcMarker[]
  runDRCJson(): Promise<string>; // JSON -> ErcDrcMarker[]
  getMarkersJson(): string; // JSON -> ErcDrcMarker[]
  focusMarker(markerId: string): void;
  exportNetlist(): string;
  updateBoardFromNetlist?(netlistSexpr: string): string;

  // History & Save
  isDirty(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  undo(): boolean;
  redo(): boolean;
  saveModifiedPathsJson(): Promise<string>; // JSON -> string[]

  // Optional 3D PCB Layout extensions (bridge v1+)
  getPcb3dSceneJson?(): string;
  moveItemsJson?(movesJson: string): boolean;
  transformFootprintsJson?(opsJson: string): boolean;
  alignFootprintsJson?(paramsJson: string): boolean;
  setModelTransformJson?(updateJson: string): boolean;
}

export type WasmBridgeParsedShapes = {
  status: EngineStatus;
  outline: EngineOutlineItem[];
  sheets: SheetTreeNode[];
  properties: PropertyContext;
  toolParams: PropertyField[];
  appearance: AppearanceState;
  tools: ToolDef[];
  nets: NetItem[];
  markers: ErcDrcMarker[];
  netPatch: Partial<Pick<NetAppearance, 'color' | 'ratsnestVisible'>>;
  payload: KiCadLibraryPayload;
};

export interface EngineCreateOptions extends MockEngineOptions, WasmEngineOptions {
  wasmUrl?: string;
  bridgeLoader?: WasmBridgeLoader;
}

export function createEngineAdapter(
  mode: 'mock' | 'wasm',
  options?: EngineCreateOptions,
): EngineAdapter {
  if (mode === 'wasm') {
    if (!options?.wasmUrl && !options?.bridgeLoader) {
      throw new WasmRuntimeUnavailableError();
    }
    return new WasmEngineAdapter({
      kind: options.kind,
      wasmUrl: options.wasmUrl,
      hostPageUrl: options.hostPageUrl,
      bridgeLoader: options.bridgeLoader,
      initialProfile: options.initialProfile,
      getInitialProfile: options.getInitialProfile,
      buildProfileConfigFiles: options.buildProfileConfigFiles,
      onGridChanged: options.onGridChanged,
    });
  }
  return new MockEngineAdapter(options);
}
