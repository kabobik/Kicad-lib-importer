import type {
  AppearanceState,
  EditorKind,
  EngineAdapter,
  EngineEventMap,
  EngineOutlineItem,
  EngineStatus,
  EngineViewportMount,
  ErcDrcMarker,
  FileDelta,
  InactiveLayerMode,
  KiCadLibraryPayload,
  NetAppearance,
  NetItem,
  Pcb3dSceneSnapshot,
  PcbAlignMode,
  PcbFootprintTransformOp,
  PcbModelTransformUpdate,
  PropertyContext,
  PropertyField,
  PropertyTargetKind,
  SheetTreeNode,
  ToolDef,
  ToolId,
  UserProfileV1,
} from '@kicad-web-gui/protocol';
import {
  WASM_BRIDGE_PROTOCOL_VERSION,
  WasmRuntimeUnavailableError,
  type WasmBridgeModule,
} from './wasm-bridge';

export interface WasmBridgeHostHandle {
  bridge: WasmBridgeModule;
  canvasId?: string;
  iframe?: HTMLIFrameElement;
  dispose(): void;
}

export interface WasmBridgeLoadRequest {
  adapterId: string;
  kind: EditorKind;
  wasmUrl: string;
  hostPageUrl: string;
  container: HTMLElement | null;
  profileInit?: {
    profileJson?: string;
    configFilesJson?: string;
  };
  signal?: AbortSignal;
}

export type WasmBridgeLoader = (request: WasmBridgeLoadRequest) => Promise<WasmBridgeHostHandle>;

export interface WasmEngineOptions {
  kind?: EditorKind;
  wasmUrl?: string;
  hostPageUrl?: string;
  bridgeLoader?: WasmBridgeLoader;
  initialProfile?: UserProfileV1;
  getInitialProfile?: () => UserProfileV1 | null;
  buildProfileConfigFiles?: (
    profile: UserProfileV1,
  ) => ReadonlyMap<string, string> | Record<string, string>;
  onGridChanged?: (kind: EditorKind, visible: boolean, stepMm: number) => void;
}

interface IframeHostWindow extends Window {
  KiCadWebHost?: {
    load(
      wasmUrl: string,
      kind: EditorKind,
      profileInit?: { profileJson?: string; configFilesJson?: string },
    ): Promise<WasmBridgeModule>;
    dispose?(): void;
  };
}

let wasmAdapterSequence = 0;

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function defaultStatus(): EngineStatus {
  return {
    coordinatesMm: null,
    zoom: 1,
    gridVisible: true,
    gridStepMm: 0.5,
    hint: '',
    activeTool: 'select',
  };
}

function serializeProfileInit(
  profile: UserProfileV1 | null | undefined,
  buildConfigFiles?: (
    profile: UserProfileV1,
  ) => ReadonlyMap<string, string> | Record<string, string>,
): { profileJson: string; configFilesJson?: string } | undefined {
  if (!profile) return undefined;
  const profileJson = JSON.stringify(profile);
  if (!buildConfigFiles) {
    return { profileJson };
  }
  const built = buildConfigFiles(profile);
  const record: Record<string, string> =
    built instanceof Map ? Object.fromEntries(built.entries()) : { ...built };
  return {
    profileJson,
    configFilesJson: JSON.stringify(record),
  };
}

function checkSameOriginUrl(url: string): string {
  if (typeof window === 'undefined' || !window.location?.origin) {
    return url;
  }
  const parsed = new URL(url, window.location.href);
  if (parsed.origin !== window.location.origin) {
    throw new Error(`KiCad WASM runtime must be served same-origin: ${url}`);
  }
  return parsed.href;
}

async function defaultIframeLoader(req: WasmBridgeLoadRequest): Promise<WasmBridgeHostHandle> {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    throw new WasmRuntimeUnavailableError('Browser DOM is required to boot KiCad WASM.');
  }
  const wasmApi = (globalThis as { WebAssembly?: { Suspending?: unknown } }).WebAssembly;
  if (!window.crossOriginIsolated || typeof wasmApi?.Suspending !== 'function') {
    throw new WasmRuntimeUnavailableError(
      'KiCad 10.0.8 WASM requires crossOriginIsolated (COOP/COEP) and WebAssembly JSPI support.',
    );
  }

  const hostUrl = checkSameOriginUrl(req.hostPageUrl);
  const wasmHref = checkSameOriginUrl(req.wasmUrl);

  const iframe = document.createElement('iframe');
  iframe.className = 'kicad-wasm-frame';
  iframe.dataset.adapterId = req.adapterId;
  iframe.title = `KiCad 10.0.8 (${req.kind})`;
  // Keep permanently attached to document.body (never reparented, which would reload WASM).
  // Position is synced to the active viewport container via syncFrameBounds().
  iframe.style.position = 'fixed';
  iframe.style.border = '0';
  iframe.style.margin = '0';
  iframe.style.zIndex = '2';
  iframe.style.background = '#10161b';
  if (req.container) {
    const rect = req.container.getBoundingClientRect();
    iframe.style.left = `${rect.left}px`;
    iframe.style.top = `${rect.top}px`;
    iframe.style.width = `${Math.max(1, rect.width)}px`;
    iframe.style.height = `${Math.max(1, rect.height)}px`;
    iframe.style.visibility = 'visible';
    iframe.style.pointerEvents = 'auto';
  } else {
    iframe.style.left = '-99999px';
    iframe.style.top = '0px';
    iframe.style.width = '1024px';
    iframe.style.height = '768px';
    iframe.style.visibility = 'hidden';
    iframe.style.pointerEvents = 'none';
  }

  const loaded = new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    req.signal?.addEventListener('abort', onAbort, { once: true });
    iframe.onload = () => {
      req.signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    iframe.onerror = () => {
      req.signal?.removeEventListener('abort', onAbort);
      reject(new WasmRuntimeUnavailableError(`Failed to load engine host page: ${hostUrl}`));
    };
  });

  iframe.src = hostUrl;
  document.body.appendChild(iframe);

  try {
    await loaded;
    const hostWin = iframe.contentWindow as IframeHostWindow | null;
    if (!hostWin?.KiCadWebHost) {
      throw new WasmRuntimeUnavailableError('Engine host page did not expose KiCadWebHost.');
    }
    const bridge = await hostWin.KiCadWebHost.load(wasmHref, req.kind, req.profileInit);
    return {
      bridge,
      canvasId: 'kicad-gal-canvas',
      iframe,
      dispose: () => {
        try {
          hostWin.KiCadWebHost?.dispose?.();
        } catch {
          // ignore cleanup failures from torn-down wasm runtime
        }
        iframe.remove();
      },
    };
  } catch (err) {
    iframe.remove();
    throw err;
  }
}

/**
 * Real KiCad 10.0.8 WebAssembly EngineAdapter backed by Embind Bridge v1.
 * Communicates strictly through WasmBridgeModule (push events + typed JSON payloads),
 * keeps native wxWidgets chrome disabled, and cleanly releases iframe/WebGL resources on dispose().
 */
export class WasmEngineAdapter implements EngineAdapter {
  readonly id: string;
  private _kind: EditorKind;
  private _ready = false;
  private disposed = false;

  private readonly wasmUrl: string;
  private readonly hostPageUrl: string;
  private readonly loader: WasmBridgeLoader;
  private readonly initialProfile?: UserProfileV1;
  private readonly getInitialProfile?: () => UserProfileV1 | null;
  private readonly buildProfileConfigFiles?: (
    profile: UserProfileV1,
  ) => ReadonlyMap<string, string> | Record<string, string>;
  private readonly onGridChanged?: (kind: EditorKind, visible: boolean, stepMm: number) => void;
  private transientProjectPaths = new Set<string>();

  private hostHandle: WasmBridgeHostHandle | null = null;
  private bridge: WasmBridgeModule | null = null;
  private mountedContainer: HTMLElement | null = null;
  private pendingViewportSize: { width: number; height: number } | null = null;

  private cachedStatus: EngineStatus = defaultStatus();
  private cachedOutline: EngineOutlineItem[] = [];
  private cachedTools: ToolDef[] = [];
  private cachedMarkers: ErcDrcMarker[] = [];
  private bridgePushCount = 0;

  private readonly listeners = new Map<
    keyof EngineEventMap,
    Set<(payload: unknown) => void>
  >();

  constructor(options: WasmEngineOptions = {}) {
    this.id = `wasm-engine-${++wasmAdapterSequence}`;
    this._kind = options.kind ?? 'sch';
    this.wasmUrl = options.wasmUrl ?? 'engine/kicad_engine.js';
    this.hostPageUrl = options.hostPageUrl ?? 'engine-host.html';
    this.loader = options.bridgeLoader ?? defaultIframeLoader;
    this.initialProfile = options.initialProfile;
    this.getInitialProfile = options.getInitialProfile;
    this.buildProfileConfigFiles = options.buildProfileConfigFiles;
    this.onGridChanged = options.onGridChanged;
  }

  get kind(): EditorKind {
    return this._kind;
  }

  get ready(): boolean {
    return this._ready && !this.disposed;
  }

  on<K extends keyof EngineEventMap>(
    event: K,
    listener: (payload: EngineEventMap[K]) => void,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as (payload: unknown) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  private emit<K extends keyof EngineEventMap>(event: K, payload: EngineEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(payload);
      } catch {
        // isolate listener exceptions from bridge callbacks
      }
    }
  }

  private requireBridge(): WasmBridgeModule {
    if (this.disposed || !this.bridge) {
      throw new Error('KiCad WASM engine is not booted.');
    }
    return this.bridge;
  }

  private handleBridgePush = (eventName: string, payloadJson: string): void => {
    if (this.disposed) return;
    const payload = parseJson<unknown>(payloadJson, null);
    if (payload === null && payloadJson !== 'null') return;

    switch (eventName) {
      case 'ready':
      case 'busy':
      case 'fatalError':
      case 'sheetChanged':
      case 'hierarchyChanged':
      case 'selectionChanged':
      case 'propertiesChanged':
      case 'appearanceChanged':
        this.bridgePushCount += 1;
        this.emit(eventName, payload as EngineEventMap[typeof eventName]);
        break;
      case 'toolChanged':
      case 'historyChanged':
      case 'crossProbe':
      case 'pcb3dSceneChanged':
      case 'viewportFocus':
        this.emit(eventName, payload as EngineEventMap[typeof eventName]);
        break;
      case 'dirtyChanged': {
        this.bridgePushCount += 1;
        this.emit('dirtyChanged', payload as EngineEventMap['dirtyChanged']);
        if (this.bridge) {
          this.emit('historyChanged', {
            canUndo: this.bridge.canUndo(),
            canRedo: this.bridge.canRedo(),
          });
        }
        break;
      }
      case 'statusChanged': {
        const status = payload as EngineStatus;
        this.cachedStatus = status;
        this.emit('statusChanged', status);
        break;
      }
      case 'outlineChanged': {
        const out = payload as { items: EngineOutlineItem[] };
        if (Array.isArray(out?.items)) {
          this.bridgePushCount += 1;
          this.cachedOutline = out.items;
          this.emit('outlineChanged', out);
        }
        break;
      }
      case 'markersChanged': {
        const mk = payload as { markers: ErcDrcMarker[] };
        if (Array.isArray(mk?.markers)) {
          this.cachedMarkers = mk.markers;
          this.emit('markersChanged', mk);
        }
        break;
      }
      default:
        break;
    }
  };

  async boot(
    files: ReadonlyMap<string, Uint8Array>,
    entryPath: string,
    kind: EditorKind,
    projectManifestPath?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed) {
      throw new Error('Cannot boot a disposed WasmEngineAdapter.');
    }
    this._kind = kind;
    this.emit('busy', { busy: true, label: `Loading KiCad 10.0.8 (${entryPath})` });

    try {
      const profile = this.getInitialProfile?.() ?? this.initialProfile ?? null;
      const profileInit = serializeProfileInit(profile, this.buildProfileConfigFiles);

      const handle = await this.loader({
        adapterId: this.id,
        kind,
        wasmUrl: this.wasmUrl,
        hostPageUrl: this.hostPageUrl,
        container: this.mountedContainer,
        profileInit,
        signal,
      });

      if (signal?.aborted || this.disposed) {
        handle.dispose();
        throw new DOMException('Aborted', 'AbortError');
      }

      if (handle.bridge.bridgeVersion !== WASM_BRIDGE_PROTOCOL_VERSION) {
        handle.dispose();
        throw new WasmRuntimeUnavailableError(
          `Unsupported KiCad WASM bridge version ${handle.bridge.bridgeVersion} (expected ${WASM_BRIDGE_PROTOCOL_VERSION}).`,
        );
      }

      this.hostHandle = handle;
      this.bridge = handle.bridge;
      this.syncFrameBounds();
      this.bridge.setEventHandler?.(this.handleBridgePush);

      if (profileInit) {
        this.bridge.setInitialProfile?.(profileInit.profileJson, profileInit.configFilesJson);
      }

      // Hide native wxWidgets chrome immediately so only our Web GUI is visible
      this.bridge.setChromeVisible(false);

      // Mount full project snapshot into WASM virtual filesystem
      for (const [path, bytes] of files) {
        if (this.transientProjectPaths.has(path) && typeof this.bridge.writeTransientFile === 'function') {
          this.bridge.writeTransientFile(path, bytes);
        } else {
          this.bridge.writeFile(path, bytes);
        }
      }

      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const w = this.pendingViewportSize?.width ?? this.mountedContainer?.clientWidth ?? 1024;
      const h = this.pendingViewportSize?.height ?? this.mountedContainer?.clientHeight ?? 768;
      if (handle.canvasId) {
        this.bridge.attachCanvas(handle.canvasId, Math.max(1, w), Math.max(1, h), dpr);
      }

      const opened = await this.bridge.openDocument(entryPath, kind, projectManifestPath);
      if (!opened) {
        throw new Error(`KiCad WASM engine failed to open ${entryPath}`);
      }

      this._ready = true;
      this.refreshCaches();
      this.emit('ready', { documentPath: entryPath });
      this.emit('statusChanged', this.cachedStatus);
      this.emit('outlineChanged', { items: this.cachedOutline });
      this.emit('markersChanged', { markers: this.cachedMarkers });
      this.emit('historyChanged', {
        canUndo: this.bridge.canUndo(),
        canRedo: this.bridge.canRedo(),
      });
      this.emit('dirtyChanged', { dirty: this.bridge.isDirty() });
      this.emitPcb3dSceneIfPcb();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emit('fatalError', { message });
      throw err;
    } finally {
      this.emit('busy', { busy: false });
    }
  }

  private emitPcb3dSceneIfPcb(): void {
    const scene = this.getPcb3dScene();
    if (scene) {
      this.emit('pcb3dSceneChanged', { scene });
    }
  }

  private refreshCaches(): void {
    if (!this.bridge) return;
    this.cachedStatus = parseJson<EngineStatus>(this.bridge.getStatusJson(), defaultStatus());
    this.cachedOutline = parseJson<EngineOutlineItem[]>(this.bridge.getOutlineJson(), []);
    this.cachedTools = parseJson<ToolDef[]>(this.bridge.getAvailableToolsJson(), []);
    this.cachedMarkers = parseJson<ErcDrcMarker[]>(this.bridge.getMarkersJson(), []);
  }

  private syncFrameBounds(): void {
    const iframe = this.hostHandle?.iframe;
    if (!iframe) return;
    if (!this.mountedContainer) {
      iframe.style.visibility = 'hidden';
      iframe.style.pointerEvents = 'none';
      return;
    }
    const rect = this.mountedContainer.getBoundingClientRect();
    iframe.style.left = `${rect.left}px`;
    iframe.style.top = `${rect.top}px`;
    iframe.style.width = `${Math.max(1, rect.width)}px`;
    iframe.style.height = `${Math.max(1, rect.height)}px`;
    iframe.style.visibility = 'visible';
    iframe.style.pointerEvents = 'auto';
  }

  mountViewport(mount: EngineViewportMount): () => void {
    this.mountedContainer = mount.container;
    this.syncFrameBounds();

    const onWindowResize = () => this.syncFrameBounds();
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', onWindowResize);
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', onWindowResize);
      }
      if (this.mountedContainer === mount.container) {
        this.mountedContainer = null;
        this.syncFrameBounds();
      }
    };
  }

  resize(width: number, height: number): void {
    this.pendingViewportSize = { width, height };
    this.syncFrameBounds();
    if (!this.bridge || this.disposed) return;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    this.bridge.resizeViewport(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)), dpr);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this._ready = false;
    try {
      this.bridge?.setEventHandler?.(null);
      this.bridge?.closeDocument();
    } catch {
      // ignore teardown errors
    }
    try {
      this.hostHandle?.dispose();
    } catch {
      // ignore iframe cleanup errors
    }
    this.bridge = null;
    this.hostHandle = null;
    this.mountedContainer = null;
    this.listeners.clear();
  }

  async getSheetTree(): Promise<SheetTreeNode[]> {
    return parseJson<SheetTreeNode[]>(this.requireBridge().getSheetTreeJson(), []);
  }

  async enterSheet(instancePath: string): Promise<void> {
    const ok = await this.requireBridge().enterSheet(instancePath);
    if (!ok) {
      throw new Error(`KiCad could not enter sheet instance: ${instancePath}`);
    }
    this.refreshCaches();
    this.emit('outlineChanged', { items: this.cachedOutline });
    this.emitPcb3dSceneIfPcb();
  }

  async select(ids: string[]): Promise<void> {
    this.requireBridge().select(JSON.stringify(ids));
    this.refreshCaches();
    this.emit('selectionChanged', { ids });
    this.emit('propertiesChanged', { context: await this.getProperties('selection') });
    this.emit('outlineChanged', { items: this.cachedOutline });
    this.emitPcb3dSceneIfPcb();
  }

  getOutline(): EngineOutlineItem[] {
    return this.cachedOutline;
  }

  async getProperties(preferredTarget?: PropertyTargetKind): Promise<PropertyContext> {
    const raw = this.requireBridge().getPropertiesJson(preferredTarget);
    return parseJson<PropertyContext>(raw, {
      target: preferredTarget ?? 'document',
      title: '',
      alternateTargets: [],
      groups: [],
    });
  }

  async setProperty(
    fieldId: string,
    value: unknown,
    target?: PropertyTargetKind,
  ): Promise<void> {
    const bridge = this.requireBridge();
    const ok = bridge.setPropertyJson(fieldId, JSON.stringify(value), target);
    if (!ok) {
      throw new Error(`KiCad rejected property update for "${fieldId}".`);
    }
    this.refreshCaches();
    this.emit('propertiesChanged', { context: await this.getProperties(target) });
    this.emit('outlineChanged', { items: this.cachedOutline });
    this.emit('dirtyChanged', { dirty: bridge.isDirty() });
    this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
    this.emitPcb3dSceneIfPcb();
  }

  async getToolParams(): Promise<PropertyField[]> {
    return parseJson<PropertyField[]>(this.requireBridge().getToolParamsJson(), []);
  }

  async setToolParam(fieldId: string, value: unknown): Promise<void> {
    const ok = this.requireBridge().setToolParamJson(fieldId, JSON.stringify(value));
    if (!ok) {
      throw new Error(`KiCad rejected tool parameter update for "${fieldId}".`);
    }
    this.emit('propertiesChanged', { context: await this.getProperties('tool') });
  }

  async getAppearance(): Promise<AppearanceState> {
    return parseJson<AppearanceState>(this.requireBridge().getAppearanceJson(), {
      editorKind: this._kind,
      supportsLayers: this._kind === 'pcb' || this._kind === 'fp',
      supportsOpacity: this._kind === 'pcb' || this._kind === 'fp',
      supportsNetsTab: this._kind === 'pcb' || this._kind === 'sch',
      layers: [],
      objects: [],
      nets: [],
    });
  }

  async setLayerVisible(layerId: string, visible: boolean): Promise<void> {
    this.requireBridge().setLayerVisible(layerId, visible);
    this.emit('appearanceChanged', { state: await this.getAppearance() });
  }

  async setActiveLayer(layerId: string): Promise<void> {
    this.requireBridge().setActiveLayer(layerId);
    this.refreshCaches();
    this.emit('appearanceChanged', { state: await this.getAppearance() });
    this.emit('statusChanged', this.cachedStatus);
  }

  async setInactiveLayerMode(mode: InactiveLayerMode): Promise<void> {
    this.requireBridge().setInactiveLayerMode(mode);
    this.emit('appearanceChanged', { state: await this.getAppearance() });
  }

  async setObjectVisible(objectId: string, visible: boolean): Promise<void> {
    this.requireBridge().setObjectVisible(objectId, visible);
    if (objectId === 'grid') {
      this.refreshCaches();
      this.emit('statusChanged', this.cachedStatus);
    }
    this.emit('appearanceChanged', { state: await this.getAppearance() });
  }

  async setObjectOpacity(objectId: string, opacity: number): Promise<void> {
    this.requireBridge().setObjectOpacity(objectId, opacity);
    this.emit('appearanceChanged', { state: await this.getAppearance() });
  }

  async setNetAppearance(
    netName: string,
    patch: Partial<Pick<NetAppearance, 'color' | 'ratsnestVisible'>>,
  ): Promise<void> {
    this.requireBridge().setNetAppearanceJson(netName, JSON.stringify(patch));
    this.emit('appearanceChanged', { state: await this.getAppearance() });
  }

  getAvailableTools(): ToolDef[] {
    return this.cachedTools;
  }

  async setTool(toolId: ToolId): Promise<void> {
    this.requireBridge().setTool(toolId);
    this.refreshCaches();
    this.emit('toolChanged', { tool: this.cachedStatus.activeTool, hint: this.cachedStatus.hint });
    this.emit('statusChanged', this.cachedStatus);
  }

  async cancelTool(): Promise<void> {
    this.requireBridge().cancelTool();
    this.refreshCaches();
    this.emit('toolChanged', { tool: this.cachedStatus.activeTool, hint: this.cachedStatus.hint });
    this.emit('statusChanged', this.cachedStatus);
  }

  async runAction(actionId: string): Promise<void> {
    const bridge = this.requireBridge();
    const ok = bridge.runAction(actionId);
    if (!ok) {
      throw new Error(`KiCad action unavailable: ${actionId}`);
    }
    this.refreshCaches();
    this.emit('dirtyChanged', { dirty: bridge.isDirty() });
    this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
    this.emitPcb3dSceneIfPcb();
  }

  screenToWorldMm(viewportX: number, viewportY: number): { x: number; y: number } | null {
    if (!this.bridge || this.disposed) return null;
    try {
      return this.bridge.screenToWorldMm(viewportX, viewportY) ?? null;
    } catch {
      return null;
    }
  }

  async placeSymbol(
    payload: KiCadLibraryPayload,
    positionMm?: { x: number; y: number },
  ): Promise<void> {
    const bridge = this.requireBridge();
    const wasDirty = bridge.isDirty();
    const pushCountBefore = this.bridgePushCount;
    const positionJson =
      positionMm && Number.isFinite(positionMm.x) && Number.isFinite(positionMm.y)
        ? JSON.stringify({ x: positionMm.x, y: positionMm.y })
        : '';
    const ok = bridge.placeSymbolJson(JSON.stringify(payload), positionJson);
    if (!ok) {
      throw new Error(`KiCad could not place symbol ${payload.recordId}`);
    }
    if (this.bridgePushCount === pushCountBefore && !wasDirty && bridge.isDirty()) {
      this.refreshCaches();
      this.emit('outlineChanged', { items: this.cachedOutline });
      this.emit('dirtyChanged', { dirty: bridge.isDirty() });
      this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
    }
  }

  async placeFootprint(
    payload: KiCadLibraryPayload,
    positionMm?: { x: number; y: number },
  ): Promise<void> {
    const bridge = this.requireBridge();
    const wasDirty = bridge.isDirty();
    const pushCountBefore = this.bridgePushCount;
    const positionJson =
      positionMm && Number.isFinite(positionMm.x) && Number.isFinite(positionMm.y)
        ? JSON.stringify({ x: positionMm.x, y: positionMm.y })
        : '';
    const ok = bridge.placeFootprintJson(JSON.stringify(payload), positionJson);
    if (!ok) {
      throw new Error(`KiCad could not place footprint ${payload.recordId}`);
    }
    if (this.bridgePushCount === pushCountBefore && !wasDirty && bridge.isDirty()) {
      this.refreshCaches();
      this.emit('outlineChanged', { items: this.cachedOutline });
      this.emit('dirtyChanged', { dirty: bridge.isDirty() });
      this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
    }
  }

  zoomBy(factor: number): void {
    if (!this.bridge || this.disposed) return;
    this.bridge.zoomBy(factor);
    this.refreshCaches();
    this.emit('statusChanged', this.cachedStatus);
  }

  zoomFit(): void {
    if (!this.bridge || this.disposed) return;
    this.bridge.zoomFit();
    this.refreshCaches();
    this.emit('statusChanged', this.cachedStatus);
  }

  setGrid(visible: boolean, stepMm?: number): void {
    if (!this.bridge || this.disposed) return;
    this.bridge.setGrid(visible, stepMm);
    this.refreshCaches();
    this.emit('statusChanged', this.cachedStatus);
    this.emitPcb3dSceneIfPcb();
    const nextStepMm =
      typeof stepMm === 'number' && Number.isFinite(stepMm) && stepMm > 0
        ? stepMm
        : this.cachedStatus.gridStepMm;
    this.onGridChanged?.(this._kind, Boolean(visible), nextStepMm);
  }

  getStatus(): EngineStatus {
    return this.cachedStatus;
  }

  async setChrome(visible: boolean): Promise<void> {
    this.requireBridge().setChromeVisible(visible);
  }

  async exportNetlist(): Promise<string> {
    return this.requireBridge().exportNetlist();
  }

  async updateFromNetlist(
    netlistSexpr: string,
  ): Promise<{ ok: boolean; summary?: string; warnings?: string[] }> {
    const bridge = this.requireBridge();
    if (typeof bridge.updateBoardFromNetlist !== 'function') {
      return { ok: false, summary: 'Bridge does not support updateBoardFromNetlist.' };
    }
    const pushCountBefore = this.bridgePushCount;
    const raw = bridge.updateBoardFromNetlist(netlistSexpr);
    const parsed = parseJson<{
      ok?: boolean;
      changed?: boolean;
      summary?: string;
      error?: string;
      warnings?: string[];
    }>(raw, { ok: false, error: 'Invalid netlist update response' });
    const ok = Boolean(parsed.ok);
    if (ok) {
      this.refreshCaches();
      if (parsed.changed !== false && this.bridgePushCount === pushCountBefore) {
        this.emit('outlineChanged', { items: this.cachedOutline });
        this.emit('appearanceChanged', { state: await this.getAppearance() });
        this.emit('dirtyChanged', { dirty: bridge.isDirty() });
        this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
      }
    }
    return {
      ok,
      summary: parsed.summary ?? parsed.error,
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings : undefined,
    };
  }

  async getNets(): Promise<NetItem[]> {
    return parseJson<NetItem[]>(this.requireBridge().getNetsJson(), []);
  }

  async highlightNet(netName: string | null): Promise<void> {
    this.requireBridge().highlightNet(netName);
    this.emitPcb3dSceneIfPcb();
  }

  async crossProbeToCounterpart(itemIds: string[], netName?: string): Promise<void> {
    const targetKind: EditorKind = this._kind === 'pcb' ? 'sch' : 'pcb';
    let mappedIds = itemIds;
    if (this.bridge?.resolveCrossProbeIds && itemIds.length > 0) {
      const parsed = parseJson<string[]>(
        this.bridge.resolveCrossProbeIds(JSON.stringify(itemIds)),
        itemIds,
      );
      if (Array.isArray(parsed)) {
        mappedIds = parsed;
      }
    }
    this.emit('crossProbe', { targetKind, itemIds: mappedIds, netName });
  }

  async runERC(): Promise<ErcDrcMarker[]> {
    const markers = parseJson<ErcDrcMarker[]>(await this.requireBridge().runERCJson(), []);
    this.cachedMarkers = markers;
    this.emit('markersChanged', { markers });
    return markers;
  }

  async runDRC(): Promise<ErcDrcMarker[]> {
    const markers = parseJson<ErcDrcMarker[]>(await this.requireBridge().runDRCJson(), []);
    this.cachedMarkers = markers;
    this.emit('markersChanged', { markers });
    return markers;
  }

  getMarkers(): ErcDrcMarker[] {
    return this.cachedMarkers;
  }

  async focusMarker(markerId: string): Promise<void> {
    this.requireBridge().focusMarker(markerId);
    this.refreshCaches();
    this.emit('statusChanged', this.cachedStatus);
    this.emit('outlineChanged', { items: this.cachedOutline });
    const selectedIds = this.cachedOutline
      .filter((item) => item.selected)
      .map((item) => item.id);
    if (selectedIds.length > 0) {
      this.emit('selectionChanged', { ids: selectedIds });
    }
  }

  isDirty(): boolean {
    return this.bridge ? this.bridge.isDirty() : false;
  }

  canUndo(): boolean {
    return this.bridge ? this.bridge.canUndo() : false;
  }

  canRedo(): boolean {
    return this.bridge ? this.bridge.canRedo() : false;
  }

  async undo(): Promise<void> {
    const bridge = this.requireBridge();
    bridge.undo();
    this.refreshCaches();
    this.emit('outlineChanged', { items: this.cachedOutline });
    this.emit('dirtyChanged', { dirty: bridge.isDirty() });
    this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
    this.emitPcb3dSceneIfPcb();
  }

  async redo(): Promise<void> {
    const bridge = this.requireBridge();
    bridge.redo();
    this.refreshCaches();
    this.emit('outlineChanged', { items: this.cachedOutline });
    this.emit('dirtyChanged', { dirty: bridge.isDirty() });
    this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
    this.emitPcb3dSceneIfPcb();
  }

  async save(): Promise<FileDelta[]> {
    const bridge = this.requireBridge();
    const modifiedPaths = parseJson<string[]>(await bridge.saveModifiedPathsJson(), []);
    const deltas: FileDelta[] = modifiedPaths.map((path) => ({
      path,
      bytes: bridge.readFile(path),
    }));
    this.emit('dirtyChanged', { dirty: bridge.isDirty() });
    return deltas;
  }

  async syncFile(path: string, bytes: Uint8Array | null): Promise<void> {
    const bridge = this.requireBridge();
    if (bytes === null) {
      bridge.deleteFile(path);
    } else {
      bridge.writeFile(path, bytes);
    }
  }

  setTransientProjectPaths(paths: ReadonlyArray<string>): void {
    this.transientProjectPaths = new Set(paths);
  }

  async applyUserProfile(profile: UserProfileV1): Promise<void> {
    if (!this._ready || this.disposed || !this.bridge) return;
    this.bridge.applyUserProfile?.(JSON.stringify(profile));
    if (this.disposed || !this.bridge) return;
    this.refreshCaches();
    this.emit('statusChanged', this.cachedStatus);
    this.emit('appearanceChanged', { state: await this.getAppearance() });
  }

  getProjectLocalStateSync(): { path: string; json: string } | null {
    if (this.disposed || !this.bridge || typeof this.bridge.getProjectLocalStateJson !== 'function') {
      return null;
    }
    const raw = this.bridge.getProjectLocalStateJson();
    if (!raw) return null;
    const parsed = parseJson<{ path?: unknown; json?: unknown } | null>(raw, null);
    if (!parsed || typeof parsed.path !== 'string' || typeof parsed.json !== 'string') {
      return null;
    }
    try {
      JSON.parse(parsed.json);
    } catch {
      return null;
    }
    return { path: parsed.path, json: parsed.json };
  }

  async getProjectLocalState(): Promise<{ path: string; json: string } | null> {
    return this.getProjectLocalStateSync();
  }

  getPcb3dScene(): Pcb3dSceneSnapshot | null {
    if (this._kind !== 'pcb' || this.disposed || !this.bridge) return null;
    if (typeof this.bridge.getPcb3dSceneJson !== 'function') return null;
    const raw = this.bridge.getPcb3dSceneJson();
    if (!raw) return null;
    return parseJson<Pcb3dSceneSnapshot | null>(raw, null);
  }

  async moveItems(moves: Array<{ id: string; xMm: number; yMm: number }>): Promise<void> {
    const bridge = this.requireBridge();
    if (typeof bridge.moveItemsJson !== 'function') return;
    if (bridge.moveItemsJson(JSON.stringify(moves))) {
      this.refreshCaches();
      this.emit('outlineChanged', { items: this.cachedOutline });
      this.emit('dirtyChanged', { dirty: bridge.isDirty() });
      this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
      const scene = this.getPcb3dScene();
      if (scene) this.emit('pcb3dSceneChanged', { scene });
    }
  }

  async transformFootprints(ops: PcbFootprintTransformOp[]): Promise<void> {
    const bridge = this.requireBridge();
    if (typeof bridge.transformFootprintsJson !== 'function') return;
    if (bridge.transformFootprintsJson(JSON.stringify(ops))) {
      this.refreshCaches();
      this.emit('outlineChanged', { items: this.cachedOutline });
      this.emit('dirtyChanged', { dirty: bridge.isDirty() });
      this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
      const scene = this.getPcb3dScene();
      if (scene) this.emit('pcb3dSceneChanged', { scene });
    }
  }

  async alignFootprints(params: { ids: string[]; mode: PcbAlignMode }): Promise<void> {
    const bridge = this.requireBridge();
    if (typeof bridge.alignFootprintsJson !== 'function') return;
    if (bridge.alignFootprintsJson(JSON.stringify(params))) {
      this.refreshCaches();
      this.emit('outlineChanged', { items: this.cachedOutline });
      this.emit('dirtyChanged', { dirty: bridge.isDirty() });
      this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
      const scene = this.getPcb3dScene();
      if (scene) this.emit('pcb3dSceneChanged', { scene });
    }
  }

  async setModelTransform(update: PcbModelTransformUpdate): Promise<void> {
    const bridge = this.requireBridge();
    if (typeof bridge.setModelTransformJson !== 'function') return;
    if (bridge.setModelTransformJson(JSON.stringify(update))) {
      this.refreshCaches();
      this.emit('dirtyChanged', { dirty: bridge.isDirty() });
      this.emit('historyChanged', { canUndo: bridge.canUndo(), canRedo: bridge.canRedo() });
      const scene = this.getPcb3dScene();
      if (scene) this.emit('pcb3dSceneChanged', { scene });
    }
  }

  async focusItems(itemIds: string[]): Promise<void> {
    if (itemIds.length === 0) return;
    const scene = this.getPcb3dScene();
    if (!scene) return;
    const idSet = new Set(itemIds);
    const fps = scene.footprints.filter((fp) => idSet.has(fp.id));
    if (fps.length === 0) return;
    const xMm = fps.reduce((acc, fp) => acc + fp.xMm, 0) / fps.length;
    const yMm = fps.reduce((acc, fp) => acc + fp.yMm, 0) / fps.length;
    this.emit('viewportFocus', { xMm, yMm, itemIds: fps.map((fp) => fp.id) });
  }
}
