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
  PlaceOptions,
  PropertyContext,
  PropertyField,
  PropertyGroup,
  PropertyTargetKind,
  SheetTreeNode,
  ToolDef,
  ToolId,
  UserProfileV1,
} from '@kicad-web-gui/protocol';
import {
  createAtlasBoardScene,
  createAtlasControlScene,
  createAtlasFootprintScene,
  createAtlasPowerScene,
  createAtlasSymbolScene,
  createComplexHierarchyFallbackScenes,
  createDefaultAppearance,
  decodeUtf8,
  encodeUtf8,
  generateDrcMarkers,
  generateErcMarkers,
  listTag,
  normalizeInstancePath,
  parseFootprintModAst,
  parsePcbAst,
  parseSchematicAst,
  parseSExpr,
  parseSymbolLibAst,
  resolveItemRefForInstance,
  resolveSheetHierarchyFromFiles,
  serializeSceneToSExpr,
  type SExprList,
  type SceneItem,
  type SceneModel,
} from './mock-data';
import { MockViewportRenderer } from './mock-renderer';

export interface MockEngineOptions {
  id?: string;
  kind?: EditorKind;
  demoFallback?: boolean;
  initialProfile?: UserProfileV1;
  getInitialProfile?: () => UserProfileV1 | null;
  buildProfileConfigFiles?: (
    profile: UserProfileV1,
  ) => ReadonlyMap<string, string> | Record<string, string>;
  onGridChanged?: (kind: EditorKind, visible: boolean, stepMm: number) => void;
}

interface HistorySnapshot {
  file: string;
  instancePath: string;
  modelJson: string;
  selectedIds: string[];
}

interface ToolParamsState {
  trackWidthMm: number;
  viaDiameterMm: number;
  viaDrillMm: number;
  routerMode: 'highlight' | 'shove' | 'walkaround';
  lineWidthMm: number;
  padType: 'smd' | 'thru_hole' | 'np_thru_hole';
  padShape: 'rect' | 'roundrect' | 'circle' | 'oval';
  padSizeXMm: number;
  padSizeYMm: number;
  padDrillMm: number;
  padRoundRectRatio: number;
  wireAngleMode: '90' | '45' | 'free';
  defaultTextSizeMm: number;
  wireWidthMm: number;
  pinLengthMm: number;
  pinNameSizeMm: number;
  pinNumberSizeMm: number;
  snapToGrid: boolean;
}

const MAX_UNDO_SNAPSHOTS = 70;

function cloneModel(model: SceneModel): SceneModel {
  return JSON.parse(JSON.stringify(model)) as SceneModel;
}

function modelSignature(model: SceneModel): string {
  return JSON.stringify(model);
}

function basename(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function nextUniqueRef(items: SceneItem[], prefix: string): string {
  const cleanPrefix = prefix || 'U';
  let idx = 1;
  while (items.some((it) => it.ref === `${cleanPrefix}${idx}`)) {
    idx++;
  }
  return `${cleanPrefix}${idx}`;
}

function flattenSheetTree(nodes: SheetTreeNode[]): SheetTreeNode[] {
  const out: SheetTreeNode[] = [];
  const visit = (list: SheetTreeNode[]) => {
    for (const n of list) {
      out.push(n);
      visit(n.children);
    }
  };
  visit(nodes);
  return out;
}

function pluralizeKind(kind: string, count: number): string {
  if (count <= 1) return kind;
  if (kind.endsWith('s') || kind.endsWith('x') || kind.endsWith('ch')) return `${kind}es`;
  return `${kind}s`;
}

export class MockEngineAdapter implements EngineAdapter {
  readonly id: string;
  private _kind: EditorKind;
  private _ready = false;
  private readonly demoFallback: boolean;

  private files = new Map<string, Uint8Array>();
  private rawAstByFile = new Map<string, SExprList>();
  private modelByFile = new Map<string, SceneModel>();
  private savedSigByFile = new Map<string, string>();
  private modifiedFiles = new Set<string>();
  private lastModifiedInstancePathByFile = new Map<string, string>();

  private entryPath = '';
  private projectManifestPath?: string;
  private activeFile = '';
  private activeInstancePath = '/';
  private sheetTree: SheetTreeNode[] = [];

  private selectedIds: string[] = [];
  private highlightedNetName: string | null = null;
  private crossProbedIds: string[] = [];
  private markers: ErcDrcMarker[] = [];
  private nets: NetItem[] = [];
  private appearance: AppearanceState = createDefaultAppearance('sch');

  private activeTool: ToolId = 'select';
  private pendingPlaceLabel = '';
  private gridVisible = true;
  private gridStepMm = 0.5;
  private coordinatesMm: { x: number; y: number } | null = null;
  private hint = 'Select';
  private chromeVisible = false;

  private toolParams: ToolParamsState = {
    trackWidthMm: 0.25,
    viaDiameterMm: 0.6,
    viaDrillMm: 0.3,
    routerMode: 'walkaround',
    lineWidthMm: 0.16,
    padType: 'smd',
    padShape: 'roundrect',
    padSizeXMm: 1.5,
    padSizeYMm: 0.8,
    padDrillMm: 0,
    padRoundRectRatio: 25,
    wireAngleMode: '90',
    defaultTextSizeMm: 1.27,
    wireWidthMm: 0.16,
    pinLengthMm: 2.54,
    pinNameSizeMm: 1.27,
    pinNumberSizeMm: 1.27,
    snapToGrid: true,
  };

  private undoStack: HistorySnapshot[] = [];
  private redoStack: HistorySnapshot[] = [];

  private listeners = new Map<keyof EngineEventMap, Set<(payload: never) => void>>();
  private renderer: MockViewportRenderer;
  private readonly initialProfile?: UserProfileV1;
  private readonly getInitialProfile?: () => UserProfileV1 | null;
  private readonly buildProfileConfigFiles?: (
    profile: UserProfileV1,
  ) => ReadonlyMap<string, string> | Record<string, string>;
  private readonly onGridChanged?: (kind: EditorKind, visible: boolean, stepMm: number) => void;
  private transientProjectPaths = new Set<string>();

  constructor(options: MockEngineOptions = {}) {
    this.id =
      options.id ??
      `mock-engine-${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2, 10)}`;
    this._kind = options.kind ?? 'sch';
    this.demoFallback = Boolean(options.demoFallback);
    this.initialProfile = options.initialProfile;
    this.getInitialProfile = options.getInitialProfile;
    this.buildProfileConfigFiles = options.buildProfileConfigFiles;
    this.onGridChanged = options.onGridChanged;

    this.renderer = new MockViewportRenderer({
      getState: () => ({
        kind: this._kind,
        model: this.currentModel(),
        selectedIds: this.selectedIds,
        highlightedNetName: this.highlightedNetName,
        crossProbedIds: this.crossProbedIds,
        markers: this.markers,
        appearance: this.appearance,
        tool: this.activeTool,
        gridVisible: this.gridVisible,
        gridStepMm: this.gridStepMm,
        zoom: this.renderer.getZoom(),
        activeLayerId: this.appearance.activeLayerId ?? 'F.Cu',
      }),
      onSelect: (ids) => {
        void this.select(ids);
      },
      onMoveItems: (deltas) => {
        this.applyMutation(() => {
          const model = this.currentModel();
          for (const d of deltas) {
            const target = model.items.find((it) => it.id === d.id);
            if (target) {
              target.xMm = d.xMm;
              target.yMm = d.yMm;
            }
          }
        });
      },
      onAddLine: (pointsMm) => {
        this.applyMutation(() => {
          const model = this.currentModel();
          model.lines.push({
            id: `user-${this._kind === 'pcb' ? 'track' : 'wire'}-${Date.now().toString(36)}-${model.lines.length}`,
            pointsMm,
            layer: this._kind === 'pcb' ? (this.appearance.activeLayerId ?? 'F.Cu') : null,
            widthMm: this._kind === 'pcb' ? this.toolParams.trackWidthMm : this.toolParams.wireWidthMm,
            kind: this._kind === 'pcb' ? 'track' : 'wire',
          });
        });
      },
      onPlaceAt: (tool, pointMm) => {
        if (tool === 'via' && this._kind === 'pcb') {
          this.placeViaAt(pointMm);
        } else if (tool === 'place') {
          const refPrefix = this._kind === 'sym' ? 'P' : this._kind === 'fp' ? '' : 'R';
          const value = this._kind === 'sym' ? 'Pin' : this._kind === 'fp' ? 'SMD' : '10 kΩ';
          const payload: KiCadLibraryPayload = {
            recordId: `quick:${value}`,
            name: value,
            refPrefix,
            fields: {},
          };
          if (this._kind === 'pcb' || this._kind === 'fp') {
            void this.placeFootprint(payload, pointMm);
          } else {
            void this.placeSymbol(payload, pointMm);
          }
        }
      },
      onCoordinates: (pt) => {
        this.coordinatesMm = pt;
        this.emit('statusChanged', this.getStatus());
      },
      onZoomChanged: () => {
        this.emit('statusChanged', this.getStatus());
      },
      onHint: (text) => {
        this.hint = text || this.defaultToolHint(this.activeTool);
        this.emit('statusChanged', this.getStatus());
      },
    });
  }

  get kind(): EditorKind {
    return this._kind;
  }

  get ready(): boolean {
    return this._ready;
  }

  // ==========================================================================
  // Event Bus
  // ==========================================================================

  on<K extends keyof EngineEventMap>(
    event: K,
    listener: (payload: EngineEventMap[K]) => void,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as (payload: never) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  private emit<K extends keyof EngineEventMap>(event: K, payload: EngineEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      (listener as (p: EngineEventMap[K]) => void)(payload);
    }
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  async boot(
    files: ReadonlyMap<string, Uint8Array>,
    entryPath: string,
    kind: EditorKind,
    projectManifestPath?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw new Error('Engine boot aborted');
    }

    this._kind = kind;
    this.entryPath = entryPath;
    this.projectManifestPath = projectManifestPath;
    this.activeFile = entryPath;
    this.activeInstancePath = '/';
    this.selectedIds = [];
    this.highlightedNetName = null;
    this.crossProbedIds = [];
    this.markers = [];
    this.undoStack = [];
    this.redoStack = [];
    this.modifiedFiles.clear();
    this.rawAstByFile.clear();
    this.modelByFile.clear();
    this.savedSigByFile.clear();
    this.files = new Map();
    for (const [k, v] of files.entries()) {
      this.files.set(k, new Uint8Array(v));
    }

    this.emit('busy', { busy: true, label: entryPath });

    try {
      if (signal?.aborted) {
        throw new Error('Engine boot aborted');
      }

      this.loadInitialScene();

      const profile = this.getInitialProfile?.() ?? this.initialProfile ?? null;
      if (profile && this.buildProfileConfigFiles) {
        void this.buildProfileConfigFiles(profile);
      }
      const editorProfile = profile?.editors?.[this._kind];
      if (editorProfile?.grid) {
        this.gridVisible = Boolean(editorProfile.grid.visible);
        if (
          typeof editorProfile.grid.stepMm === 'number' &&
          Number.isFinite(editorProfile.grid.stepMm) &&
          editorProfile.grid.stepMm > 0
        ) {
          this.gridStepMm = editorProfile.grid.stepMm;
        }
        const gridObj = this.appearance.objects.find((o) => o.id === 'grid');
        if (gridObj) {
          gridObj.visible = this.gridVisible;
        }
      }

      // Default select first item if any exist (except keep empty if 0 items)
      const activeItems = this.currentModel().items;
      if (activeItems.length > 0 && this._kind !== 'sym') {
        this.selectedIds = [activeItems[0].id];
      }

      this.activeTool = 'select';
      this.hint = this.defaultToolHint('select');
      this._ready = true;

      this.emit('busy', { busy: false });
      this.emit('ready', { documentPath: this.activeFile });
      this.emit('hierarchyChanged', { roots: this.sheetTree });
      this.emit('sheetChanged', { instancePath: this.activeInstancePath, file: this.activeFile });
      this.emit('appearanceChanged', { state: this.cloneAppearance() });
      this.emit('outlineChanged', { items: this.getOutline() });
      this.emit('selectionChanged', { ids: [...this.selectedIds] });
      this.emit('propertiesChanged', { context: await this.getProperties() });
      this.emit('toolChanged', { tool: this.activeTool, hint: this.hint });
      this.emit('statusChanged', this.getStatus());
      this.emit('dirtyChanged', { dirty: false });
      this.emit('historyChanged', { canUndo: false, canRedo: false });
      this.renderer.zoomFit();
      this.renderer.schedulePaint();
    } catch (error) {
      this.emit('busy', { busy: false });
      const msg = error instanceof Error ? error.message : String(error);
      this.emit('fatalError', { message: msg });
      throw error;
    }
  }

  private loadInitialScene(): void {
    const hasFile = this.files.has(this.entryPath);
    const baseName = basename(this.entryPath);

    if (this._kind === 'sch') {
      if (hasFile) {
        const text = decodeUtf8(this.files.get(this.entryPath)!);
        const ast = parseSExpr(text);
        if (ast && listTag(ast) === 'kicad_sch') {
          const parsed = parseSchematicAst(ast);
          if (parsed.demoTag) {
            this.loadBuiltInDemoScene(parsed.demoTag);
            return;
          }
          // Strict Parse-Over-Fallback: valid KiCad S-expression ALWAYS renders parsed items ONLY
          const hierarchy = resolveSheetHierarchyFromFiles(
            this.files,
            this.entryPath,
            this.projectManifestPath,
          );
          this.sheetTree = hierarchy.roots;
          for (const [f, fAst] of hierarchy.parsedAstByFile) {
            this.rawAstByFile.set(f, fAst);
          }
          for (const [f, fParsed] of hierarchy.parsedSheetsByFile) {
            this.modelByFile.set(f, fParsed.model);
            this.savedSigByFile.set(f, modelSignature(fParsed.model));
          }
          const flat = flattenSheetTree(this.sheetTree);
          const entryNode = flat.find((n) => n.file === this.entryPath) ?? flat[0];
          if (entryNode) {
            this.activeInstancePath = entryNode.instancePath;
            this.activeFile = entryNode.file;
          } else {
            this.rawAstByFile.set(this.entryPath, ast);
            this.modelByFile.set(this.entryPath, parsed.model);
            this.savedSigByFile.set(this.entryPath, modelSignature(parsed.model));
            this.sheetTree = [
              {
                instancePath: '/' + (parsed.model.meta.rootUuid || 'root'),
                parentInstancePath: null,
                sheetUuid: parsed.model.meta.rootUuid || 'root',
                name: baseName,
                file: this.entryPath,
                page: '1',
                depth: 0,
                children: [],
              },
            ];
            this.activeInstancePath = this.sheetTree[0].instancePath;
            this.activeFile = this.entryPath;
          }
          this.nets = this.extractNetsFromLoadedFiles();
          this.appearance = createDefaultAppearance('sch', this.nets.map((n) => n.name));
          return;
        }
      }

      // Only fallback to built-in demo when file is absent (or explicitly demoFallback with non-S-expr)
      if (!hasFile && this.isKnownDemoEntry(baseName)) {
        this.loadBuiltInDemoScene(baseName);
        return;
      }
      if (this.demoFallback && this.isKnownDemoEntry(baseName)) {
        this.loadBuiltInDemoScene(baseName);
        return;
      }

      // Empty schematic fallback
      const emptyModel = this.createEmptyModel();
      this.modelByFile.set(this.entryPath, emptyModel);
      this.savedSigByFile.set(this.entryPath, modelSignature(emptyModel));
      this.sheetTree = [
        {
          instancePath: '/root',
          parentInstancePath: null,
          sheetUuid: 'root',
          name: baseName,
          file: this.entryPath,
          page: '1',
          depth: 0,
          children: [],
        },
      ];
      this.activeInstancePath = '/root';
      this.nets = [];
      this.appearance = createDefaultAppearance('sch', []);
      return;
    }

    if (this._kind === 'pcb') {
      if (hasFile) {
        const text = decodeUtf8(this.files.get(this.entryPath)!);
        const ast = parseSExpr(text);
        if (ast && listTag(ast) === 'kicad_pcb') {
          const parsed = parsePcbAst(ast);
          if (parsed.demoTag) {
            this.loadBuiltInDemoScene(parsed.demoTag);
            return;
          }
          this.rawAstByFile.set(this.entryPath, ast);
          this.modelByFile.set(this.entryPath, parsed.model);
          this.savedSigByFile.set(this.entryPath, modelSignature(parsed.model));
          this.nets = this.extractNetsFromLoadedFiles(parsed.netNames, parsed.model);
          this.appearance = createDefaultAppearance('pcb', this.nets.map((n) => n.name));
          return;
        }
      }

      if ((!hasFile || this.demoFallback) && (baseName === 'atlas.kicad_pcb' || this.demoFallback)) {
        this.loadBuiltInDemoScene(baseName === 'atlas.kicad_pcb' ? 'atlas.kicad_pcb' : 'atlas-board');
        return;
      }

      const emptyModel = this.createEmptyModel();
      this.modelByFile.set(this.entryPath, emptyModel);
      this.savedSigByFile.set(this.entryPath, modelSignature(emptyModel));
      this.nets = [];
      this.appearance = createDefaultAppearance('pcb', []);
      return;
    }

    if (this._kind === 'sym') {
      if (hasFile) {
        const text = decodeUtf8(this.files.get(this.entryPath)!);
        const ast = parseSExpr(text);
        if (ast && listTag(ast) === 'kicad_symbol_lib') {
          const parsed = parseSymbolLibAst(ast);
          if (parsed.demoTag) {
            this.loadBuiltInDemoScene(parsed.demoTag);
            return;
          }
          this.rawAstByFile.set(this.entryPath, ast);
          this.modelByFile.set(this.entryPath, parsed.model);
          this.savedSigByFile.set(this.entryPath, modelSignature(parsed.model));
          this.appearance = createDefaultAppearance('sym', []);
          return;
        }
      }

      if ((!hasFile || this.demoFallback) && baseName === 'MCU.kicad_sym') {
        this.loadBuiltInDemoScene('MCU.kicad_sym');
        return;
      }

      const emptyModel = this.createEmptyModel();
      this.modelByFile.set(this.entryPath, emptyModel);
      this.savedSigByFile.set(this.entryPath, modelSignature(emptyModel));
      this.appearance = createDefaultAppearance('sym', []);
      return;
    }

    // 'fp'
    if (hasFile) {
      const text = decodeUtf8(this.files.get(this.entryPath)!);
      const ast = parseSExpr(text);
      if (ast && (listTag(ast) === 'footprint' || listTag(ast) === 'module')) {
        const parsed = parseFootprintModAst(ast);
        if (parsed.demoTag) {
          this.loadBuiltInDemoScene(parsed.demoTag);
          return;
        }
        this.rawAstByFile.set(this.entryPath, ast);
        this.modelByFile.set(this.entryPath, parsed.model);
        this.savedSigByFile.set(this.entryPath, modelSignature(parsed.model));
        this.appearance = createDefaultAppearance('fp', []);
        return;
      }
    }

    if ((!hasFile || this.demoFallback) && baseName === 'LQFP-48.kicad_mod') {
      this.loadBuiltInDemoScene('LQFP-48.kicad_mod');
      return;
    }

    const emptyModel = this.createEmptyModel();
    this.modelByFile.set(this.entryPath, emptyModel);
    this.savedSigByFile.set(this.entryPath, modelSignature(emptyModel));
    this.appearance = createDefaultAppearance('fp', []);
  }

  private isKnownDemoEntry(baseName: string): boolean {
    return [
      'power.kicad_sch',
      'control.kicad_sch',
      'atlas.kicad_pcb',
      'MCU.kicad_sym',
      'LQFP-48.kicad_mod',
      'complex_hierarchy.kicad_sch',
      'ampli_ht.kicad_sch',
    ].includes(baseName);
  }

  private loadBuiltInDemoScene(tag: string): void {
    const baseName = basename(this.entryPath);
    const atlasBoard = createAtlasBoardScene();

    if (tag === 'atlas-board' || tag === 'atlas.kicad_pcb' || baseName === 'atlas.kicad_pcb') {
      this.modelByFile.set(this.entryPath, atlasBoard.model);
      this.savedSigByFile.set(this.entryPath, modelSignature(atlasBoard.model));
      this.nets = atlasBoard.nets;
      this.appearance = createDefaultAppearance('pcb', this.nets.map((n) => n.name));
      return;
    }

    if (tag === 'atlas-power' || tag === 'power.kicad_sch' || tag === 'atlas-control' || tag === 'control.kicad_sch') {
      const power = createAtlasPowerScene();
      const control = createAtlasControlScene();
      const controlPath = this.entryPath.replace(/power\.kicad_sch$/, 'control.kicad_sch');
      const powerPath = this.entryPath.replace(/control\.kicad_sch$/, 'power.kicad_sch');
      this.modelByFile.set(controlPath, control);
      this.savedSigByFile.set(controlPath, modelSignature(control));
      this.modelByFile.set(powerPath, power);
      this.savedSigByFile.set(powerPath, modelSignature(power));

      const controlNode: SheetTreeNode = {
        instancePath: '/atlas-control',
        parentInstancePath: null,
        sheetUuid: 'atlas-control',
        name: 'control.kicad_sch',
        file: controlPath,
        page: '1',
        depth: 0,
        children: [
          {
            instancePath: '/atlas-control/atlas-power',
            parentInstancePath: '/atlas-control',
            sheetUuid: 'atlas-power',
            name: 'power.kicad_sch',
            file: powerPath,
            page: '2',
            depth: 1,
            children: [],
          },
        ],
      };
      this.sheetTree = [controlNode];
      this.activeFile = this.entryPath;
      this.activeInstancePath =
        baseName === 'power.kicad_sch' ? '/atlas-control/atlas-power' : '/atlas-control';
      this.nets = atlasBoard.nets;
      this.appearance = createDefaultAppearance('sch', this.nets.map((n) => n.name));
      return;
    }

    if (tag === 'atlas-sym' || tag === 'MCU.kicad_sym') {
      const sym = createAtlasSymbolScene();
      this.modelByFile.set(this.entryPath, sym);
      this.savedSigByFile.set(this.entryPath, modelSignature(sym));
      this.appearance = createDefaultAppearance('sym', []);
      return;
    }

    if (tag === 'atlas-fp' || tag === 'LQFP-48.kicad_mod') {
      const fp = createAtlasFootprintScene();
      this.modelByFile.set(this.entryPath, fp);
      this.savedSigByFile.set(this.entryPath, modelSignature(fp));
      this.appearance = createDefaultAppearance('fp', []);
      return;
    }

    // Complex hierarchy fallback
    const ch = createComplexHierarchyFallbackScenes();
    const rootPath = this.entryPath.replace(/ampli_ht\.kicad_sch$/, 'complex_hierarchy.kicad_sch');
    const ampliPath = this.entryPath.endsWith('ampli_ht.kicad_sch')
      ? this.entryPath
      : this.entryPath.replace(/[^/]+$/, 'ampli_ht.kicad_sch');
    this.modelByFile.set(rootPath, ch.root);
    this.savedSigByFile.set(rootPath, modelSignature(ch.root));
    this.modelByFile.set(ampliPath, ch.ampli);
    this.savedSigByFile.set(ampliPath, modelSignature(ch.ampli));
    this.sheetTree = [
      {
        instancePath: '/root',
        parentInstancePath: null,
        sheetUuid: 'root',
        name: basename(rootPath),
        file: rootPath,
        page: '1',
        depth: 0,
        children: [
          {
            instancePath: '/root/ampli_ht_vertical',
            parentInstancePath: '/root',
            sheetUuid: 'ampli_ht_vertical',
            name: 'ampli_ht_vertical',
            file: ampliPath,
            page: '2',
            depth: 1,
            children: [],
          },
          {
            instancePath: '/root/ampli_ht_horizontal',
            parentInstancePath: '/root',
            sheetUuid: 'ampli_ht_horizontal',
            name: 'ampli_ht_horizontal',
            file: ampliPath,
            page: '3',
            depth: 1,
            children: [],
          },
        ],
      },
    ];
    this.activeFile = this.entryPath;
    this.activeInstancePath = baseName === 'ampli_ht.kicad_sch' ? '/root/ampli_ht_vertical' : '/root';
    this.nets = [];
    this.appearance = createDefaultAppearance('sch', []);
  }

  private createEmptyModel(): SceneModel {
    return {
      items: [],
      lines: [],
      labels: [],
      circles: [],
      rects: [],
      zones: [],
      boardOutlineMm: null,
      meta: {
        title: '',
        revision: '',
        date: '',
        company: '',
        paper: 'A4',
        boardThicknessMm: 1.6,
        rootUuid: '',
      },
    };
  }

  private extractNetsFromLoadedFiles(
    explicitNetNames: string[] = [],
    pcbModel?: SceneModel,
  ): NetItem[] {
    const netMap = new Map<string, NetItem>();
    const ensureNet = (name: string): NetItem => {
      let entry = netMap.get(name);
      if (!entry) {
        entry = {
          name,
          netClass: name.startsWith('+') || name === 'GND' || name === 'VBUS' ? 'Power' : 'Default',
          trackLengthMm: 0,
          viaCount: 0,
          padCount: 0,
          pins: [],
        };
        netMap.set(name, entry);
      }
      return entry;
    };

    for (const n of explicitNetNames) ensureNet(n);

    if (pcbModel) {
      for (const ln of pcbModel.lines) {
        if (ln.kind === 'track' && ln.netName && ln.pointsMm.length >= 2) {
          const entry = ensureNet(ln.netName);
          for (let i = 0; i < ln.pointsMm.length - 1; i++) {
            const [x1, y1] = ln.pointsMm[i];
            const [x2, y2] = ln.pointsMm[i + 1];
            entry.trackLengthMm = Number((entry.trackLengthMm + Math.hypot(x2 - x1, y2 - y1)).toFixed(2));
          }
        }
      }
      for (const it of pcbModel.items) {
        if (it.shape === 'via' && it.netName) {
          ensureNet(it.netName).viaCount++;
        }
        if (it.pads) {
          for (const pad of it.pads) {
            if (pad.netName) {
              ensureNet(pad.netName).padCount++;
            }
          }
        }
      }
    }

    // Collect schematic labels & pins
    for (const [filePath, model] of this.modelByFile.entries()) {
      const sheetName = basename(filePath);
      for (const lbl of model.labels) {
        if (lbl.kind === 'local' || lbl.kind === 'global' || lbl.kind === 'hierarchical') {
          const entry = ensureNet(lbl.text);
          const nearItem = model.items.find((it) => it.shape !== 'power' && it.shape !== 'sheetBox');
          if (nearItem && !entry.pins.some((p) => p.sheetPath === filePath && p.itemId === nearItem.id)) {
            entry.pins.push({
              sheetPath: filePath,
              sheetName,
              itemId: nearItem.id,
              ref: nearItem.ref,
              pinNumber: '1',
              signal: lbl.text,
            });
          }
        }
      }
    }

    return [...netMap.values()];
  }

  mountViewport(mount: EngineViewportMount): () => void {
    return this.renderer.mount(mount.container);
  }

  resize(width: number, height: number): void {
    this.renderer.resize(width, height);
  }

  dispose(): void {
    this.renderer.unmount();
    this.listeners.clear();
    this._ready = false;
  }

  // ==========================================================================
  // Internal State Helpers
  // ==========================================================================

  private currentModel(): SceneModel {
    let model = this.modelByFile.get(this.activeFile);
    if (!model) {
      model = this.createEmptyModel();
      this.modelByFile.set(this.activeFile, model);
    }
    return model;
  }

  private currentNode(): SheetTreeNode | undefined {
    const norm = normalizeInstancePath(this.activeInstancePath);
    return flattenSheetTree(this.sheetTree).find(
      (n) => normalizeInstancePath(n.instancePath) === norm,
    );
  }

  private resolvedRef(item: SceneItem): string {
    return resolveItemRefForInstance(item, this.activeInstancePath, this.currentNode());
  }

  private cloneAppearance(): AppearanceState {
    return JSON.parse(JSON.stringify(this.appearance)) as AppearanceState;
  }

  private defaultToolHint(tool: ToolId): string {
    switch (tool) {
      case 'select': return 'Select';
      case 'pan': return 'Pan';
      case 'line':
        if (this._kind === 'pcb') return 'Route Track';
        if (this._kind === 'sym') return 'Draw Polyline';
        if (this._kind === 'fp') return 'Draw Line';
        return 'Draw Wire';
      case 'via': return this._kind === 'sch' ? 'Junction' : 'Place Via';
      case 'place':
        if (this.pendingPlaceLabel) return this.pendingPlaceLabel;
        if (this._kind === 'sym') return 'Add Pin';
        if (this._kind === 'fp') return 'Add Pad';
        if (this._kind === 'pcb') return 'Place Footprint';
        return 'Place Symbol';
      case 'rect': return 'Draw Rectangle';
      case 'circle': return 'Draw Circle';
      case 'text': return this._kind === 'sym' || this._kind === 'fp' ? 'Add Text' : 'Text';
      case 'label': return 'Net Label';
      case 'zone': return 'Filled Zone';
      case 'measure': return 'Measure Distance';
    }
  }

  private applyMutation(mutator: () => void): void {
    const before: HistorySnapshot = {
      file: this.activeFile,
      instancePath: this.activeInstancePath,
      modelJson: modelSignature(this.currentModel()),
      selectedIds: [...this.selectedIds],
    };

    mutator();

    const afterJson = modelSignature(this.currentModel());
    if (afterJson === before.modelJson) return;

    this.undoStack.push(before);
    if (this.undoStack.length > MAX_UNDO_SNAPSHOTS) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;

    if (afterJson === this.savedSigByFile.get(this.activeFile)) {
      this.modifiedFiles.delete(this.activeFile);
    } else {
      this.modifiedFiles.add(this.activeFile);
      this.lastModifiedInstancePathByFile.set(this.activeFile, this.activeInstancePath);
    }

    this.emitAfterMutation();
  }

  private emitAfterMutation(): void {
    this.emit('outlineChanged', { items: this.getOutline() });
    this.emit('selectionChanged', { ids: [...this.selectedIds] });
    void this.getProperties().then((context) => {
      this.emit('propertiesChanged', { context });
    });
    this.emit('dirtyChanged', { dirty: this.isDirty() });
    this.emit('historyChanged', { canUndo: this.canUndo(), canRedo: this.canRedo() });
    this.renderer.schedulePaint();
  }

  // ==========================================================================
  // Hierarchy
  // ==========================================================================

  async getSheetTree(): Promise<SheetTreeNode[]> {
    return JSON.parse(JSON.stringify(this.sheetTree)) as SheetTreeNode[];
  }

  async enterSheet(instancePath: string): Promise<void> {
    const flat = flattenSheetTree(this.sheetTree);
    const normTarget = normalizeInstancePath(instancePath);
    let node = flat.find((n) => normalizeInstancePath(n.instancePath) === normTarget);
    if (!node) {
      node = flat.find(
        (n) =>
          normalizeInstancePath(n.instancePath).endsWith(normTarget) ||
          n.name === instancePath.replace(/^\/+|\/+$/g, ''),
      );
    }
    if (!node) {
      throw new Error(`Sheet instance not found: ${instancePath}`);
    }

    this.activeInstancePath = node.instancePath;
    this.activeFile = node.file;

    // Ensure model for target sheet is loaded
    if (!this.modelByFile.has(node.file)) {
      const bytes = this.files.get(node.file);
      if (bytes) {
        const ast = parseSExpr(decodeUtf8(bytes));
        if (ast && listTag(ast) === 'kicad_sch') {
          this.rawAstByFile.set(node.file, ast);
          const parsed = parseSchematicAst(ast);
          this.modelByFile.set(node.file, parsed.model);
          this.savedSigByFile.set(node.file, modelSignature(parsed.model));
        }
      }
      if (!this.modelByFile.has(node.file)) {
        const empty = this.createEmptyModel();
        this.modelByFile.set(node.file, empty);
        this.savedSigByFile.set(node.file, modelSignature(empty));
      }
    }

    // Keep selection only if IDs exist in target sheet
    const targetIds = new Set(this.currentModel().items.map((i) => i.id));
    this.selectedIds = this.selectedIds.filter((id) => targetIds.has(id));
    if (this.selectedIds.length === 0 && this.currentModel().items.length > 0) {
      this.selectedIds = [this.currentModel().items[0].id];
    }

    this.emit('sheetChanged', { instancePath: this.activeInstancePath, file: this.activeFile });
    this.emit('outlineChanged', { items: this.getOutline() });
    this.emit('selectionChanged', { ids: [...this.selectedIds] });
    this.emit('propertiesChanged', { context: await this.getProperties() });
    this.renderer.zoomFit();
    this.renderer.schedulePaint();
  }

  // ==========================================================================
  // Selection & Contextual Properties
  // ==========================================================================

  async select(ids: string[]): Promise<void> {
    const valid = new Set(this.currentModel().items.map((i) => i.id));
    const next = [...new Set(ids)].filter((id) => valid.has(id));
    this.selectedIds = next;
    this.emit('selectionChanged', { ids: [...this.selectedIds] });
    this.emit('outlineChanged', { items: this.getOutline() });
    this.emit('propertiesChanged', { context: await this.getProperties() });
    this.renderer.schedulePaint();
  }

  getOutline(): EngineOutlineItem[] {
    const model = this.currentModel();
    const node = this.currentNode();
    if (this._kind === 'sym') {
      const out: EngineOutlineItem[] = model.items.map((it) => ({
        id: it.id,
        ref: resolveItemRefForInstance(it, this.activeInstancePath, node),
        value: it.value,
        kind: it.shape === 'pin' ? 'pin' : it.shape === 'symbolBody' ? 'field' : it.kind,
        selected: this.selectedIds.includes(it.id),
      }));
      for (const lbl of model.labels) {
        out.push({
          id: lbl.id,
          ref: lbl.layer || 'Text',
          value: lbl.text,
          kind: 'text',
          selected: this.selectedIds.includes(lbl.id),
        });
      }
      return out;
    }
    if (this._kind === 'fp') {
      const out: EngineOutlineItem[] = model.items.map((it) => ({
        id: it.id,
        ref: resolveItemRefForInstance(it, this.activeInstancePath, node),
        value: it.value,
        kind: it.shape === 'pad' ? 'pad' : it.kind,
        selected: this.selectedIds.includes(it.id),
      }));
      for (const lbl of model.labels) {
        out.push({
          id: lbl.id,
          ref: lbl.id === 'fp-ref' ? 'Reference' : lbl.id === 'fp-val' ? 'Value' : (lbl.layer || 'Text'),
          value: lbl.text,
          kind: lbl.id === 'fp-ref' || lbl.id === 'fp-val' ? 'field' : 'text',
          selected: this.selectedIds.includes(lbl.id),
        });
      }
      return out;
    }
    return model.items.map((it) => ({
      id: it.id,
      ref: resolveItemRefForInstance(it, this.activeInstancePath, node),
      value: it.value,
      kind: it.kind,
      selected: this.selectedIds.includes(it.id),
    }));
  }

  async getProperties(preferredTarget?: PropertyTargetKind): Promise<PropertyContext> {
    const model = this.currentModel();
    const selectedItems = model.items.filter((i) => this.selectedIds.includes(i.id));
    const docName = basename(this.activeFile);

    const alternateTargets: Array<{ target: PropertyTargetKind; label: string }> = [
      { target: 'document', label: docName },
    ];

    let selectionLabel = '';
    if (selectedItems.length === 1) {
      const it = selectedItems[0];
      selectionLabel = `${it.kind} ${this.resolvedRef(it)}`;
      alternateTargets.push({ target: 'selection', label: selectionLabel });
    } else if (selectedItems.length > 1) {
      const firstKind = selectedItems[0].kind;
      const allSameKind = selectedItems.every((i) => i.kind === firstKind);
      selectionLabel = `${allSameKind ? pluralizeKind(firstKind, selectedItems.length) : 'Items'} · ${selectedItems.length}`;
      alternateTargets.push({ target: 'selection', label: selectionLabel });
    }

    const toolActive = this.activeTool !== 'select' && this.activeTool !== 'pan';
    if (toolActive) {
      alternateTargets.push({ target: 'tool', label: this.defaultToolHint(this.activeTool) });
    }

    let resolvedTarget: PropertyTargetKind =
      preferredTarget && alternateTargets.some((t) => t.target === preferredTarget)
        ? preferredTarget
        : toolActive && !preferredTarget
          ? 'tool'
          : selectedItems.length > 0
            ? 'selection'
            : 'document';

    if (preferredTarget === 'selection' && selectedItems.length === 0) {
      resolvedTarget = 'document';
    }

    if (resolvedTarget === 'document') {
      const fields: PropertyField[] = [
        { id: 'title', label: 'Title', kind: 'string', value: model.meta.title },
        { id: 'revision', label: 'Revision', kind: 'string', value: model.meta.revision },
        {
          id: 'paper',
          label: 'Paper Size',
          kind: 'enum',
          value: model.meta.paper || 'A4',
          choices: [
            { value: 'A4', label: 'A4 (297 × 210 mm)' },
            { value: 'A3', label: 'A3 (420 × 297 mm)' },
            { value: 'A5', label: 'A5 (210 × 148 mm)' },
            { value: 'USLetter', label: 'US Letter' },
          ],
        },
        { id: 'date', label: 'Date', kind: 'string', value: model.meta.date },
        { id: 'company', label: 'Company', kind: 'string', value: model.meta.company },
      ];
      if (this._kind === 'pcb') {
        fields.push({
          id: 'boardThicknessMm',
          label: 'Board Thickness',
          kind: 'unit',
          value: model.meta.boardThicknessMm,
          unit: 'mm',
          step: 0.1,
          min: 0.2,
          max: 10,
        });
      }
      return {
        target: 'document',
        title: docName,
        subtitle: this.entryPath,
        iconKind: this._kind,
        alternateTargets,
        groups: [{ id: 'document', label: 'Document', fields }],
      };
    }

    if (resolvedTarget === 'tool') {
      return {
        target: 'tool',
        title: this.defaultToolHint(this.activeTool),
        subtitle: docName,
        iconKind: this.activeTool,
        alternateTargets,
        groups: [
          {
            id: 'tool',
            label: 'Tool Parameters',
            fields: await this.getToolParams(),
          },
        ],
      };
    }

    // Selection target (single or multi)
    if (selectedItems.length === 1) {
      const it = selectedItems[0];
      const ref = this.resolvedRef(it);
      const generalFields: PropertyField[] = [
        { id: 'ref', label: it.shape === 'pad' ? 'Pad Number' : 'Reference', kind: 'string', value: ref },
        { id: 'value', label: 'Value', kind: 'string', value: it.value },
      ];
      if (this._kind === 'sch' || this._kind === 'pcb') {
        generalFields.push({
          id: 'footprint',
          label: 'Footprint',
          kind: 'footprint',
          value: it.footprint ?? '',
        });
      }
      if (it.datasheet !== undefined || this._kind === 'sch') {
        generalFields.push({
          id: 'datasheet',
          label: 'Datasheet',
          kind: 'string',
          value: it.datasheet ?? '',
        });
      }

      const positionFields: PropertyField[] = [
        { id: 'x', label: 'X', kind: 'unit', value: it.xMm, unit: 'mm', step: 0.1 },
        { id: 'y', label: 'Y', kind: 'unit', value: it.yMm, unit: 'mm', step: 0.1 },
        { id: 'angle', label: 'Orientation', kind: 'unit', value: it.angle, unit: '°', step: 15 },
      ];
      if (this._kind === 'pcb' || this._kind === 'fp') {
        positionFields.push({
          id: 'layer',
          label: 'Layer',
          kind: 'enum',
          value: it.layer || 'F.Cu',
          choices: this.appearance.layers.map((l) => ({ value: l.id, label: l.id })),
        });
        positionFields.push({
          id: 'width',
          label: 'Width',
          kind: 'unit',
          value: it.widthMm,
          unit: 'mm',
          step: 0.05,
        });
      }

      const attributeFields: PropertyField[] = [
        { id: 'dnp', label: 'Do Not Populate', kind: 'boolean', value: Boolean(it.dnp) },
        { id: 'excludeFromBom', label: 'Exclude from BOM', kind: 'boolean', value: Boolean(it.excludeFromBom) },
      ];

      const groups: PropertyGroup[] = [
        { id: 'properties', label: 'Properties', fields: generalFields },
        { id: 'position', label: 'Position', fields: positionFields },
        { id: 'attributes', label: 'Attributes', fields: attributeFields },
      ];

      if (it.userFields && Object.keys(it.userFields).length > 0) {
        groups.splice(1, 0, {
          id: 'userFields',
          label: 'User Fields',
          fields: Object.entries(it.userFields).map(([k, v]) => ({
            id: `field:${k}`,
            label: k,
            kind: 'string',
            value: v,
          })),
        });
      }

      return {
        target: 'selection',
        title: selectionLabel,
        subtitle: it.libraryId || it.footprint || undefined,
        iconKind: it.kind,
        alternateTargets,
        groups,
      };
    }

    // Multi-selection with mixed detection
    const isMixed = <T>(getter: (it: SceneItem) => T): boolean => {
      const first = getter(selectedItems[0]);
      return selectedItems.some((it) => getter(it) !== first);
    };
    const commonOrEmpty = <T>(getter: (it: SceneItem) => T, emptyVal: T): { value: T; mixed: boolean } => {
      const mixed = isMixed(getter);
      return { value: mixed ? emptyVal : getter(selectedItems[0]), mixed };
    };

    const valState = commonOrEmpty((i) => i.value, '');
    const fpState = commonOrEmpty((i) => i.footprint ?? '', '');
    const xState = commonOrEmpty((i) => i.xMm, 0);
    const yState = commonOrEmpty((i) => i.yMm, 0);
    const angleState = commonOrEmpty((i) => i.angle, 0);
    const layerState = commonOrEmpty((i) => i.layer || 'F.Cu', '');
    const widthState = commonOrEmpty((i) => i.widthMm, 0);
    const dnpState = commonOrEmpty((i) => Boolean(i.dnp), false);
    const bomState = commonOrEmpty((i) => Boolean(i.excludeFromBom), false);

    const multiProps: PropertyField[] = [
      { id: 'value', label: 'Value', kind: 'string', value: valState.value, mixed: valState.mixed },
      { id: 'footprint', label: 'Footprint', kind: 'footprint', value: fpState.value, mixed: fpState.mixed },
    ];
    const multiPos: PropertyField[] = [
      { id: 'x', label: 'X', kind: 'unit', value: xState.value, mixed: xState.mixed, unit: 'mm', step: 0.1 },
      { id: 'y', label: 'Y', kind: 'unit', value: yState.value, mixed: yState.mixed, unit: 'mm', step: 0.1 },
      { id: 'angle', label: 'Orientation', kind: 'unit', value: angleState.value, mixed: angleState.mixed, unit: '°', step: 15 },
      { id: 'layer', label: 'Layer', kind: 'enum', value: layerState.value, mixed: layerState.mixed, choices: (this.appearance.layers.length ? this.appearance.layers : [{ id: 'F.Cu', name: 'F.Cu', color: '#e17e73', visible: true }]).map((l) => ({ value: l.id, label: l.id })) },
      { id: 'width', label: 'Width', kind: 'unit', value: widthState.value, mixed: widthState.mixed, unit: 'mm', step: 0.05 },
    ];
    const multiAttrs: PropertyField[] = [
      { id: 'dnp', label: 'Do Not Populate', kind: 'boolean', value: dnpState.value, mixed: dnpState.mixed },
      { id: 'excludeFromBom', label: 'Exclude from BOM', kind: 'boolean', value: bomState.value, mixed: bomState.mixed },
    ];

    return {
      target: 'selection',
      title: selectionLabel,
      subtitle: selectedItems.map((i) => this.resolvedRef(i)).join(', '),
      iconKind: selectedItems[0].kind,
      alternateTargets,
      groups: [
        { id: 'properties', label: 'Properties', fields: multiProps },
        { id: 'position', label: 'Position', fields: multiPos },
        { id: 'attributes', label: 'Attributes', fields: multiAttrs },
      ],
    };
  }

  async setProperty(
    fieldId: string,
    value: unknown,
    target?: PropertyTargetKind,
  ): Promise<void> {
    const resolvedTarget: PropertyTargetKind =
      target ?? (this.selectedIds.length > 0 ? 'selection' : 'document');

    if (resolvedTarget === 'tool') {
      await this.setToolParam(fieldId, value);
      return;
    }

    if (resolvedTarget === 'document') {
      this.applyMutation(() => {
        const meta = this.currentModel().meta;
        if (fieldId === 'title') meta.title = String(value ?? '');
        else if (fieldId === 'revision') meta.revision = String(value ?? '');
        else if (fieldId === 'paper') meta.paper = String(value ?? 'A4');
        else if (fieldId === 'date') meta.date = String(value ?? '');
        else if (fieldId === 'company') meta.company = String(value ?? '');
        else if (fieldId === 'boardThicknessMm') {
          const n = Number(value);
          if (Number.isFinite(n) && n > 0) meta.boardThicknessMm = n;
        }
      });
      return;
    }

    if (this.selectedIds.length === 0) return;

    this.applyMutation(() => {
      const model = this.currentModel();
      const targets = model.items.filter((i) => this.selectedIds.includes(i.id));
      const normPath = normalizeInstancePath(this.activeInstancePath);
      for (const it of targets) {
        if (fieldId === 'ref' && targets.length === 1) {
          const refStr = String(value ?? '').trim();
          if (refStr) {
            it.ref = refStr;
            if (it.instanceRefs) {
              it.instanceRefs[normPath] = refStr;
            }
          }
        } else if (fieldId === 'value') {
          it.value = String(value ?? '');
        } else if (fieldId === 'footprint') {
          it.footprint = String(value ?? '');
        } else if (fieldId === 'datasheet') {
          it.datasheet = String(value ?? '');
        } else if (fieldId === 'description') {
          it.description = String(value ?? '');
        } else if (fieldId === 'x') {
          const n = Number(value);
          if (Number.isFinite(n)) it.xMm = n;
        } else if (fieldId === 'y') {
          const n = Number(value);
          if (Number.isFinite(n)) it.yMm = n;
        } else if (fieldId === 'angle') {
          const n = Number(value);
          if (Number.isFinite(n)) it.angle = ((n % 360) + 360) % 360;
        } else if (fieldId === 'layer') {
          it.layer = String(value ?? 'F.Cu');
        } else if (fieldId === 'width') {
          const n = Number(value);
          if (Number.isFinite(n) && n > 0) it.widthMm = n;
        } else if (fieldId === 'dnp') {
          it.dnp = Boolean(value);
        } else if (fieldId === 'excludeFromBom') {
          it.excludeFromBom = Boolean(value);
        } else if (fieldId.startsWith('field:')) {
          const k = fieldId.slice(6);
          if (!it.userFields) it.userFields = {};
          it.userFields[k] = String(value ?? '');
        }
      }
    });
  }

  async getToolParams(): Promise<PropertyField[]> {
    if (this.activeTool === 'select' || this.activeTool === 'pan') {
      return [];
    }
    const fields: PropertyField[] = [];
    if (this._kind === 'pcb') {
      fields.push(
        {
          id: 'activeLayerId',
          label: 'Active Layer',
          kind: 'enum',
          value: this.appearance.activeLayerId ?? 'F.Cu',
          choices: this.appearance.layers.map((l) => ({ value: l.id, label: `${l.id} · ${l.name}` })),
        },
        {
          id: 'trackWidthMm',
          label: 'Track Width',
          kind: 'unit',
          value: this.toolParams.trackWidthMm,
          unit: 'mm',
          step: 0.05,
          min: 0.05,
          max: 10,
        },
        {
          id: 'viaDiameterMm',
          label: 'Via Diameter',
          kind: 'unit',
          value: this.toolParams.viaDiameterMm,
          unit: 'mm',
          step: 0.05,
          min: 0.1,
          max: 10,
        },
        {
          id: 'viaDrillMm',
          label: 'Via Drill',
          kind: 'unit',
          value: this.toolParams.viaDrillMm,
          unit: 'mm',
          step: 0.05,
          min: 0.05,
          max: 9.5,
        },
        {
          id: 'routerMode',
          label: 'Router Mode',
          kind: 'enum',
          value: this.toolParams.routerMode,
          choices: [
            { value: 'highlight', label: 'Highlight Collisions' },
            { value: 'shove', label: 'Shove' },
            { value: 'walkaround', label: 'Walk Around' },
          ],
        },
        {
          id: 'lineWidthMm',
          label: 'Line Width',
          kind: 'unit',
          value: this.toolParams.lineWidthMm,
          unit: 'mm',
          step: 0.05,
          min: 0.01,
          max: 5,
        },
      );
    } else if (this._kind === 'fp') {
      fields.push(
        {
          id: 'activeLayerId',
          label: 'Active Layer',
          kind: 'enum',
          value: this.appearance.activeLayerId ?? 'F.Cu',
          choices: this.appearance.layers.map((l) => ({ value: l.id, label: `${l.id} · ${l.name}` })),
        },
        {
          id: 'padType',
          label: 'Pad Type',
          kind: 'enum',
          value: this.toolParams.padType,
          choices: [
            { value: 'smd', label: 'SMD' },
            { value: 'thru_hole', label: 'Through-Hole' },
            { value: 'np_thru_hole', label: 'NPTH' },
          ],
        },
        {
          id: 'padShape',
          label: 'Pad Shape',
          kind: 'enum',
          value: this.toolParams.padShape,
          choices: [
            { value: 'rect', label: 'Rectangle' },
            { value: 'roundrect', label: 'Rounded Rectangle' },
            { value: 'circle', label: 'Circle' },
            { value: 'oval', label: 'Oval' },
          ],
        },
        {
          id: 'padSizeXMm',
          label: 'Pad Size X',
          kind: 'unit',
          value: this.toolParams.padSizeXMm,
          unit: 'mm',
          step: 0.05,
          min: 0.05,
          max: 50,
        },
        {
          id: 'padSizeYMm',
          label: 'Pad Size Y',
          kind: 'unit',
          value: this.toolParams.padSizeYMm,
          unit: 'mm',
          step: 0.05,
          min: 0.05,
          max: 50,
        },
        {
          id: 'padDrillMm',
          label: 'Pad Drill',
          kind: 'unit',
          value: this.toolParams.padDrillMm,
          unit: 'mm',
          step: 0.05,
          min: 0,
          max: 50,
        },
        {
          id: 'padRoundRectRatio',
          label: 'RoundRect Radius',
          kind: 'number',
          value: this.toolParams.padRoundRectRatio,
          unit: '%',
          step: 1,
          min: 0,
          max: 50,
        },
        {
          id: 'lineWidthMm',
          label: 'Line Width',
          kind: 'unit',
          value: this.toolParams.lineWidthMm,
          unit: 'mm',
          step: 0.05,
          min: 0.01,
          max: 5,
        },
      );
    } else if (this._kind === 'sym') {
      fields.push(
        {
          id: 'pinLengthMm',
          label: 'Pin Length',
          kind: 'unit',
          value: this.toolParams.pinLengthMm,
          unit: 'mm',
          step: 0.25,
          min: 0.25,
          max: 25,
        },
        {
          id: 'pinNameSizeMm',
          label: 'Pin Name Size',
          kind: 'unit',
          value: this.toolParams.pinNameSizeMm,
          unit: 'mm',
          step: 0.1,
          min: 0.2,
          max: 10,
        },
        {
          id: 'pinNumberSizeMm',
          label: 'Pin Number Size',
          kind: 'unit',
          value: this.toolParams.pinNumberSizeMm,
          unit: 'mm',
          step: 0.1,
          min: 0.2,
          max: 10,
        },
        {
          id: 'lineWidthMm',
          label: 'Line Width',
          kind: 'unit',
          value: this.toolParams.lineWidthMm,
          unit: 'mm',
          step: 0.05,
          min: 0,
          max: 5,
        },
        {
          id: 'defaultTextSizeMm',
          label: 'Default Text Size',
          kind: 'unit',
          value: this.toolParams.defaultTextSizeMm,
          unit: 'mm',
          step: 0.1,
          min: 0.2,
          max: 20,
        },
      );
    } else {
      // 'sch'
      fields.push(
        {
          id: 'wireAngleMode',
          label: 'Wire Angle Mode',
          kind: 'enum',
          value: this.toolParams.wireAngleMode,
          choices: [
            { value: '90', label: '90°' },
            { value: '45', label: '45°' },
            { value: 'free', label: 'Free Angle' },
          ],
        },
        {
          id: 'defaultTextSizeMm',
          label: 'Default Text Size',
          kind: 'unit',
          value: this.toolParams.defaultTextSizeMm,
          unit: 'mm',
          step: 0.1,
          min: 0.2,
          max: 20,
        },
        {
          id: 'lineWidthMm',
          label: 'Line Width',
          kind: 'unit',
          value: this.toolParams.lineWidthMm,
          unit: 'mm',
          step: 0.05,
          min: 0.05,
          max: 5,
        },
        {
          id: 'wireWidthMm',
          label: 'Wire Thickness',
          kind: 'unit',
          value: this.toolParams.wireWidthMm,
          unit: 'mm',
          step: 0.05,
          min: 0.05,
          max: 5,
        },
      );
    }
    fields.push(
      {
        id: 'gridStepMm',
        label: 'Grid Step',
        kind: 'unit',
        value: this.gridStepMm,
        unit: 'mm',
        step: 0.05,
        min: this._kind === 'sch' || this._kind === 'sym' ? 0.05 : 0.01,
        max: 25,
      },
      {
        id: 'gridVisible',
        label: 'Show Grid',
        kind: 'boolean',
        value: this.gridVisible,
      },
    );
    return fields;
  }

  async setToolParam(fieldId: string, value: unknown): Promise<void> {
    if (fieldId === 'activeLayerId') {
      await this.setActiveLayer(String(value));
      this.emit('propertiesChanged', { context: await this.getProperties('tool') });
      return;
    }
    if (fieldId === 'gridVisible') {
      this.setGrid(Boolean(value), this.gridStepMm);
      this.emit('propertiesChanged', { context: await this.getProperties('tool') });
      return;
    }
    if (fieldId === 'gridStepMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) {
        this.setGrid(this.gridVisible, n);
      }
      this.emit('propertiesChanged', { context: await this.getProperties('tool') });
      return;
    }
    if (fieldId === 'trackWidthMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) this.toolParams.trackWidthMm = n;
    } else if (fieldId === 'viaDiameterMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) this.toolParams.viaDiameterMm = n;
    } else if (fieldId === 'viaDrillMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) this.toolParams.viaDrillMm = n;
    } else if (fieldId === 'routerMode') {
      const mode = String(value);
      if (mode === 'highlight' || mode === 'shove' || mode === 'walkaround') {
        this.toolParams.routerMode = mode;
      }
    } else if (fieldId === 'lineWidthMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) {
        this.toolParams.lineWidthMm = n;
        if (this._kind === 'sch' && n > 0) this.toolParams.wireWidthMm = n;
      }
    } else if (fieldId === 'wireWidthMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) {
        this.toolParams.wireWidthMm = n;
        this.toolParams.lineWidthMm = n;
      }
    } else if (fieldId === 'padType') {
      const pt = String(value);
      if (pt === 'smd' || pt === 'thru_hole' || pt === 'np_thru_hole') {
        this.toolParams.padType = pt;
        if (pt === 'smd') {
          this.toolParams.padDrillMm = 0;
        } else if (this.toolParams.padDrillMm <= 0) {
          this.toolParams.padDrillMm = 0.8;
        }
      }
    } else if (fieldId === 'padShape') {
      const ps = String(value);
      if (ps === 'rect' || ps === 'roundrect' || ps === 'circle' || ps === 'oval') {
        this.toolParams.padShape = ps;
      }
    } else if (fieldId === 'padSizeXMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) this.toolParams.padSizeXMm = n;
    } else if (fieldId === 'padSizeYMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) this.toolParams.padSizeYMm = n;
    } else if (fieldId === 'padDrillMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) this.toolParams.padDrillMm = n;
    } else if (fieldId === 'padRoundRectRatio') {
      const n = Number(value);
      if (Number.isFinite(n)) {
        this.toolParams.padRoundRectRatio = Math.max(0, Math.min(50, n));
      }
    } else if (fieldId === 'wireAngleMode') {
      const wm = String(value);
      if (wm === '90' || wm === '45' || wm === 'free') {
        this.toolParams.wireAngleMode = wm;
      }
    } else if (fieldId === 'defaultTextSizeMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) this.toolParams.defaultTextSizeMm = n;
    } else if (fieldId === 'pinLengthMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) this.toolParams.pinLengthMm = n;
    } else if (fieldId === 'pinNameSizeMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) this.toolParams.pinNameSizeMm = n;
    } else if (fieldId === 'pinNumberSizeMm') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) this.toolParams.pinNumberSizeMm = n;
    } else if (fieldId === 'snapToGrid') {
      this.toolParams.snapToGrid = Boolean(value);
    }
    this.emit('propertiesChanged', { context: await this.getProperties('tool') });
  }

  // ==========================================================================
  // Appearance
  // ==========================================================================

  async getAppearance(): Promise<AppearanceState> {
    return this.cloneAppearance();
  }

  async setLayerVisible(layerId: string, visible: boolean): Promise<void> {
    const layer = this.appearance.layers.find((l) => l.id === layerId);
    if (!layer) return;
    layer.visible = visible;
    this.emit('appearanceChanged', { state: this.cloneAppearance() });
    this.renderer.schedulePaint();
  }

  async setActiveLayer(layerId: string): Promise<void> {
    if (!this.appearance.supportsLayers) return;
    const exists = this.appearance.layers.some((l) => l.id === layerId);
    if (!exists) return;
    this.appearance.activeLayerId = layerId;
    for (const l of this.appearance.layers) {
      l.active = l.id === layerId;
      if (l.id === layerId) l.visible = true;
    }
    this.emit('appearanceChanged', { state: this.cloneAppearance() });
    this.emit('statusChanged', this.getStatus());
    this.renderer.schedulePaint();
  }

  async setInactiveLayerMode(mode: InactiveLayerMode): Promise<void> {
    if (!this.appearance.supportsLayers) return;
    this.appearance.inactiveLayerMode = mode;
    this.emit('appearanceChanged', { state: this.cloneAppearance() });
    this.renderer.schedulePaint();
  }

  async setObjectVisible(objectId: string, visible: boolean): Promise<void> {
    const obj = this.appearance.objects.find((o) => o.id === objectId);
    if (!obj) return;
    obj.visible = visible;
    if (objectId === 'grid') {
      this.gridVisible = visible;
      this.emit('statusChanged', this.getStatus());
    }
    this.emit('appearanceChanged', { state: this.cloneAppearance() });
    this.renderer.schedulePaint();
  }

  async setObjectOpacity(objectId: string, opacity: number): Promise<void> {
    const obj = this.appearance.objects.find((o) => o.id === objectId);
    if (!obj) return;
    obj.opacity = Math.max(0, Math.min(100, Math.round(opacity)));
    this.emit('appearanceChanged', { state: this.cloneAppearance() });
    this.renderer.schedulePaint();
  }

  async setNetAppearance(
    netName: string,
    patch: Partial<Pick<NetAppearance, 'color' | 'ratsnestVisible'>>,
  ): Promise<void> {
    let net = this.appearance.nets.find((n) => n.name === netName);
    if (!net) {
      net = { name: netName, color: '#81e1bf', ratsnestVisible: true };
      this.appearance.nets.push(net);
    }
    if (patch.color !== undefined) net.color = patch.color;
    if (patch.ratsnestVisible !== undefined) net.ratsnestVisible = patch.ratsnestVisible;
    this.emit('appearanceChanged', { state: this.cloneAppearance() });
    this.renderer.schedulePaint();
  }

  // ==========================================================================
  // Tools, Navigation & Placement
  // ==========================================================================

  getAvailableTools(): ToolDef[] {
    const nav: ToolDef[] = [
      { id: 'select', label: 'Select', shortcut: 'Esc', icon: 'cursor', group: 'nav' },
      { id: 'pan', label: 'Pan', shortcut: 'H', icon: 'hand', group: 'nav' },
    ];
    if (this._kind === 'sch') {
      return [
        ...nav,
        { id: 'line', label: 'Draw Wire', shortcut: 'W', icon: 'route', group: 'edit' },
        { id: 'via', label: 'Junction', shortcut: 'J', icon: 'via', group: 'edit' },
        { id: 'label', label: 'Net Label', shortcut: 'L', icon: 'label', group: 'edit' },
        { id: 'place', label: 'Place Symbol', shortcut: 'A', icon: 'sym', group: 'edit' },
        { id: 'text', label: 'Text', shortcut: 'T', icon: 'text', group: 'edit' },
        { id: 'measure', label: 'Measure', shortcut: 'Ctrl+Shift+M', icon: 'ruler', group: 'inspect' },
      ];
    }
    if (this._kind === 'pcb') {
      return [
        ...nav,
        { id: 'line', label: 'Route Track', shortcut: 'X', icon: 'route', group: 'edit' },
        { id: 'via', label: 'Place Via', shortcut: 'V', icon: 'via', group: 'edit' },
        { id: 'zone', label: 'Filled Zone', shortcut: 'Ctrl+Shift+Z', icon: 'zone', group: 'edit' },
        { id: 'place', label: 'Place Footprint', shortcut: 'A', icon: 'fp', group: 'edit' },
        { id: 'text', label: 'Text', shortcut: 'Ctrl+Shift+T', icon: 'text', group: 'edit' },
        { id: 'measure', label: 'Measure', shortcut: 'Ctrl+Shift+M', icon: 'ruler', group: 'inspect' },
      ];
    }
    if (this._kind === 'sym') {
      return [
        ...nav,
        { id: 'place', label: 'Add Pin', shortcut: 'P', icon: 'pin', group: 'edit' },
        { id: 'line', label: 'Draw Polyline', shortcut: 'L', icon: 'route', group: 'edit' },
        { id: 'rect', label: 'Draw Rectangle', icon: 'rect', group: 'edit' },
        { id: 'circle', label: 'Draw Circle', icon: 'circle', group: 'edit' },
        { id: 'text', label: 'Add Text', shortcut: 'T', icon: 'text', group: 'edit' },
        { id: 'measure', label: 'Measure', shortcut: 'Ctrl+Shift+M', icon: 'ruler', group: 'inspect' },
      ];
    }
    // 'fp'
    return [
      ...nav,
      { id: 'place', label: 'Add Pad', shortcut: 'P', icon: 'pad', group: 'edit' },
      { id: 'line', label: 'Draw Line', shortcut: 'L', icon: 'route', group: 'edit' },
      { id: 'rect', label: 'Draw Rectangle', icon: 'rect', group: 'edit' },
      { id: 'circle', label: 'Draw Circle', icon: 'circle', group: 'edit' },
      { id: 'text', label: 'Add Text', shortcut: 'T', icon: 'text', group: 'edit' },
      { id: 'measure', label: 'Measure', shortcut: 'Ctrl+Shift+M', icon: 'ruler', group: 'inspect' },
    ];
  }

  async setTool(toolId: ToolId): Promise<void> {
    this.activeTool = toolId;
    if (toolId !== 'place') this.pendingPlaceLabel = '';
    this.renderer.cancelInteraction();
    this.hint = this.defaultToolHint(toolId);
    this.emit('toolChanged', { tool: toolId, hint: this.hint });
    this.emit('statusChanged', this.getStatus());
    this.emit('propertiesChanged', { context: await this.getProperties() });
    this.renderer.schedulePaint();
  }

  async cancelTool(): Promise<void> {
    await this.setTool('select');
  }

  async runAction(actionId: string): Promise<void> {
    switch (actionId) {
      case 'undo':
        await this.undo();
        break;
      case 'redo':
        await this.redo();
        break;
      case 'rotate':
        if (this.selectedIds.length > 0) {
          this.applyMutation(() => {
            for (const it of this.currentModel().items) {
              if (this.selectedIds.includes(it.id)) {
                it.angle = (it.angle + 90) % 360;
              }
            }
          });
        }
        break;
      case 'remove':
      case 'delete':
        if (this.selectedIds.length > 0) {
          this.applyMutation(() => {
            const model = this.currentModel();
            const drop = new Set(this.selectedIds);
            model.items = model.items.filter((it) => !drop.has(it.id));
            this.selectedIds = [];
          });
        }
        break;
      case 'select-all':
        await this.select(this.currentModel().items.map((i) => i.id));
        break;
      case 'fit':
        this.zoomFit();
        break;
      case 'zoom-in':
        this.zoomBy(1.25);
        break;
      case 'zoom-out':
        this.zoomBy(0.8);
        break;
      case 'grid':
        this.setGrid(!this.gridVisible);
        break;
      case 'erc':
        await this.runERC();
        break;
      case 'drc':
        await this.runDRC();
        break;
      default:
        break;
    }
  }

  focusViewport(_viewportX?: number, _viewportY?: number): void {}

  screenToWorldMm(viewportX: number, viewportY: number): { x: number; y: number } | null {
    return this.renderer.screenToWorldMm(viewportX, viewportY);
  }

  async placeSymbol(
    payload: KiCadLibraryPayload,
    positionMm?: { x: number; y: number },
    _options?: PlaceOptions,
  ): Promise<void> {
    const pos = positionMm ?? { x: 25, y: 15 };
    const snappedX = this.toolParams.snapToGrid
      ? Number((Math.round(pos.x / this.gridStepMm) * this.gridStepMm).toFixed(3))
      : pos.x;
    const snappedY = this.toolParams.snapToGrid
      ? Number((Math.round(pos.y / this.gridStepMm) * this.gridStepMm).toFixed(3))
      : pos.y;

    const id = `item-${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 6)}`;
    const prefix = payload.refPrefix || 'U';

    this.applyMutation(() => {
      const model = this.currentModel();
      const ref = nextUniqueRef(model.items, prefix);
      const isPin = this._kind === 'sym';
      const newItem: SceneItem = {
        id,
        uuid: id,
        shape: isPin
          ? 'pin'
          : prefix === 'R'
            ? 'schRes'
            : prefix === 'C'
              ? 'schCap'
              : prefix === 'D'
                ? 'schDiode'
                : prefix === 'Y'
                  ? 'schCrystal'
                  : 'symbolBody',
        kind: isPin
          ? 'Pin'
          : prefix === 'R'
            ? 'Resistor'
            : prefix === 'C'
              ? 'Capacitor'
              : prefix === 'D'
                ? 'Diode'
                : 'Component',
        ref,
        value: payload.name || 'Part',
        xMm: snappedX,
        yMm: snappedY,
        angle: 0,
        layer: '',
        widthMm: isPin ? 3.5 : 4.0,
        heightMm: isPin ? 1.2 : 4.2,
        footprint: payload.footprintLibId,
        libraryId: payload.symbolLibId || payload.recordId,
        datasheet: payload.fields?.['Datasheet'],
        description: payload.fields?.['Description'],
        userFields: Object.keys(payload.fields || {}).length ? { ...payload.fields } : undefined,
      };
      model.items.push(newItem);
      this.selectedIds = [id];
    });

    if (this.activeTool === 'place') {
      await this.setTool('select');
    }
  }

  async placeFootprint(
    payload: KiCadLibraryPayload,
    positionMm?: { x: number; y: number },
    _options?: PlaceOptions,
  ): Promise<void> {
    const pos = positionMm ?? { x: 25, y: 15 };
    const snappedX = this.toolParams.snapToGrid
      ? Number((Math.round(pos.x / this.gridStepMm) * this.gridStepMm).toFixed(3))
      : pos.x;
    const snappedY = this.toolParams.snapToGrid
      ? Number((Math.round(pos.y / this.gridStepMm) * this.gridStepMm).toFixed(3))
      : pos.y;

    const id = `item-${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 6)}`;
    const prefix = payload.refPrefix || 'U';

    this.applyMutation(() => {
      const model = this.currentModel();
      const isPad = this._kind === 'fp';
      const ref = isPad ? String(model.items.filter((i) => i.shape === 'pad').length + 1) : nextUniqueRef(model.items, prefix);
      const newItem: SceneItem = {
        id,
        uuid: id,
        shape: isPad
          ? 'pad'
          : prefix === 'R'
            ? 'res'
            : prefix === 'C'
              ? 'cap'
              : prefix === 'D'
                ? 'diodeSot'
                : 'ic',
        kind: isPad ? 'Pad' : 'Footprint',
        ref,
        value: isPad ? 'SMD' : payload.name || payload.footprintLibId?.split(':').at(-1) || 'Footprint',
        xMm: snappedX,
        yMm: snappedY,
        angle: 0,
        layer: this.appearance.activeLayerId ?? 'F.Cu',
        widthMm: isPad ? 2.4 : 3.2,
        heightMm: isPad ? 0.85 : 2.0,
        footprint: payload.footprintLibId || payload.recordId,
        libraryId: payload.footprintLibId || payload.recordId,
      };
      model.items.push(newItem);
      this.selectedIds = [id];
    });

    if (this.activeTool === 'place') {
      await this.setTool('select');
    }
  }

  private placeViaAt(pos: { x: number; y: number }): void {
    const id = `via-${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36)}`;
    this.applyMutation(() => {
      const model = this.currentModel();
      const ref = nextUniqueRef(model.items, 'V');
      model.items.push({
        id,
        uuid: id,
        shape: 'via',
        kind: 'Via',
        ref,
        value: `${this.toolParams.viaDiameterMm} / ${this.toolParams.viaDrillMm} mm`,
        xMm: pos.x,
        yMm: pos.y,
        angle: 0,
        layer: 'F.Cu',
        widthMm: this.toolParams.viaDiameterMm,
        heightMm: this.toolParams.viaDiameterMm,
        drillMm: this.toolParams.viaDrillMm,
      });
      this.selectedIds = [id];
    });
  }

  zoomBy(factor: number): void {
    this.renderer.zoomBy(factor);
    this.emit('statusChanged', this.getStatus());
  }

  zoomFit(): void {
    this.renderer.zoomFit();
    this.emit('statusChanged', this.getStatus());
  }

  setGrid(visible: boolean, stepMm?: number): void {
    this.gridVisible = visible;
    if (stepMm !== undefined && Number.isFinite(stepMm) && stepMm > 0) {
      this.gridStepMm = stepMm;
    }
    const gridObj = this.appearance.objects.find((o) => o.id === 'grid');
    if (gridObj) {
      gridObj.visible = visible;
      this.emit('appearanceChanged', { state: this.cloneAppearance() });
    }
    this.emit('statusChanged', this.getStatus());
    this.renderer.schedulePaint();
    this.onGridChanged?.(this._kind, Boolean(visible), this.gridStepMm);
  }

  getStatus(): EngineStatus {
    return {
      coordinatesMm: this.coordinatesMm,
      zoom: this.renderer.getZoom(),
      gridVisible: this.gridVisible,
      gridStepMm: this.gridStepMm,
      hint: this.hint,
      activeTool: this.activeTool,
      activeLayerId: this.appearance.activeLayerId,
    };
  }

  async setChrome(visible: boolean): Promise<void> {
    this.chromeVisible = visible;
    void this.chromeVisible;
  }

  async exportNetlist(): Promise<string> {
    const lines = [
      '(export (version "E")',
      `  (design (source "${this.activeFile}"))`,
      '  (components',
    ];
    for (const it of this.currentModel().items) {
      if (it.shape === 'sheetBox' || it.shape === 'via' || it.shape === 'pad') continue;
      lines.push(`    (comp (ref "${this.resolvedRef(it)}") (value "${it.value}") (footprint "${it.footprint ?? ''}"))`);
    }
    lines.push('  )', '  (nets');
    this.nets.forEach((n, idx) => {
      lines.push(`    (net (code "${idx + 1}") (name "${n.name}"))`);
    });
    lines.push('  )', ')');
    return lines.join('\n');
  }

  // ==========================================================================
  // Nets, ERC/DRC & Cross-Probing
  // ==========================================================================

  async getNets(): Promise<NetItem[]> {
    return JSON.parse(JSON.stringify(this.nets)) as NetItem[];
  }

  async highlightNet(netName: string | null): Promise<void> {
    this.highlightedNetName = netName;
    if (netName) {
      const net = this.nets.find((n) => n.name === netName);
      if (net) {
        const currentIds = new Set(this.currentModel().items.map((i) => i.id));
        this.crossProbedIds = net.pins
          .filter((p) => currentIds.has(p.itemId))
          .map((p) => p.itemId);
      } else {
        this.crossProbedIds = [];
      }
    } else {
      this.crossProbedIds = [];
    }
    this.renderer.schedulePaint();
  }

  async crossProbeToCounterpart(itemIds: string[], netName?: string): Promise<void> {
    const targetKind: EditorKind = this._kind === 'pcb' ? 'sch' : 'pcb';
    const matchingDocs = [...this.files.keys()].filter((p) =>
      targetKind === 'pcb' ? p.endsWith('.kicad_pcb') : p.endsWith('.kicad_sch'),
    );
    this.emit('crossProbe', {
      targetKind,
      documentPath: matchingDocs[0],
      itemIds: [...itemIds],
      netName,
    });
  }

  async runERC(): Promise<ErcDrcMarker[]> {
    const model = this.currentModel();
    this.markers = generateErcMarkers(this.activeFile, this.activeInstancePath, model.items);
    this.emit('markersChanged', { markers: [...this.markers] });
    this.renderer.schedulePaint();
    return [...this.markers];
  }

  async runDRC(): Promise<ErcDrcMarker[]> {
    const model = this.currentModel();
    this.markers = generateDrcMarkers(this.activeFile, model.items);
    this.emit('markersChanged', { markers: [...this.markers] });
    this.renderer.schedulePaint();
    return [...this.markers];
  }

  getMarkers(): ErcDrcMarker[] {
    return [...this.markers];
  }

  async focusMarker(markerId: string): Promise<void> {
    const marker = this.markers.find((m) => m.id === markerId);
    if (!marker) return;
    if (marker.instancePath && marker.instancePath !== this.activeInstancePath) {
      await this.enterSheet(marker.instancePath);
    }
    if (marker.itemIds.length > 0) {
      await this.select(marker.itemIds);
    }
    this.renderer.focusPointMm(marker.xMm, marker.yMm);
    this.renderer.schedulePaint();
  }

  // ==========================================================================
  // Files, VFS Sync & History
  // ==========================================================================

  isDirty(): boolean {
    return this.modifiedFiles.size > 0;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  async undo(): Promise<void> {
    const snap = this.undoStack.pop();
    if (!snap) return;

    this.redoStack.push({
      file: this.activeFile,
      instancePath: this.activeInstancePath,
      modelJson: modelSignature(this.currentModel()),
      selectedIds: [...this.selectedIds],
    });

    if (snap.instancePath !== this.activeInstancePath && this._kind === 'sch') {
      this.activeInstancePath = snap.instancePath;
      this.activeFile = snap.file;
      this.emit('sheetChanged', { instancePath: this.activeInstancePath, file: this.activeFile });
    }

    const restored = JSON.parse(snap.modelJson) as SceneModel;
    this.modelByFile.set(snap.file, restored);
    this.selectedIds = [...snap.selectedIds];

    if (snap.modelJson === this.savedSigByFile.get(snap.file)) {
      this.modifiedFiles.delete(snap.file);
    } else {
      this.modifiedFiles.add(snap.file);
    }

    this.emitAfterMutation();
  }

  async redo(): Promise<void> {
    const snap = this.redoStack.pop();
    if (!snap) return;

    this.undoStack.push({
      file: this.activeFile,
      instancePath: this.activeInstancePath,
      modelJson: modelSignature(this.currentModel()),
      selectedIds: [...this.selectedIds],
    });

    if (snap.instancePath !== this.activeInstancePath && this._kind === 'sch') {
      this.activeInstancePath = snap.instancePath;
      this.activeFile = snap.file;
      this.emit('sheetChanged', { instancePath: this.activeInstancePath, file: this.activeFile });
    }

    const restored = JSON.parse(snap.modelJson) as SceneModel;
    this.modelByFile.set(snap.file, restored);
    this.selectedIds = [...snap.selectedIds];

    if (snap.modelJson === this.savedSigByFile.get(snap.file)) {
      this.modifiedFiles.delete(snap.file);
    } else {
      this.modifiedFiles.add(snap.file);
    }

    this.emitAfterMutation();
  }

  async save(): Promise<FileDelta[]> {
    const deltas: FileDelta[] = [];
    for (const filePath of [...this.modifiedFiles]) {
      if (this.transientProjectPaths.has(filePath)) continue;
      const model = this.modelByFile.get(filePath);
      if (!model) continue;
      const baseAst = this.rawAstByFile.get(filePath) ?? null;
      const serialized = serializeSceneToSExpr(
        this._kind,
        model,
        baseAst,
        this.lastModifiedInstancePathByFile.get(filePath) ?? this.activeInstancePath,
      );
      this.files.set(filePath, serialized);
      const updatedAst = parseSExpr(decodeUtf8(serialized));
      if (updatedAst) this.rawAstByFile.set(filePath, updatedAst);
      this.savedSigByFile.set(filePath, modelSignature(model));
      deltas.push({ path: filePath, bytes: serialized });
    }
    this.modifiedFiles.clear();
    this.emit('dirtyChanged', { dirty: false });
    return deltas;
  }

  async syncFile(path: string, bytes: Uint8Array | null): Promise<void> {
    if (bytes === null) {
      this.files.delete(path);
      this.rawAstByFile.delete(path);
      this.modelByFile.delete(path);
      this.savedSigByFile.delete(path);
      this.modifiedFiles.delete(path);
      return;
    }

    this.files.set(path, new Uint8Array(bytes));
    if (path.endsWith('.kicad_pro')) {
      this.projectManifestPath = path;
      return;
    }

    // Update AST/model baseline for non-dirty file without clobbering unrelated undo history
    if (!this.modifiedFiles.has(path)) {
      const ast = parseSExpr(decodeUtf8(bytes));
      if (ast) {
        this.rawAstByFile.set(path, ast);
        if (path === this.activeFile) {
          if (this._kind === 'sch' && listTag(ast) === 'kicad_sch') {
            const parsed = parseSchematicAst(ast);
            this.modelByFile.set(path, parsed.model);
            this.savedSigByFile.set(path, modelSignature(parsed.model));
          } else if (this._kind === 'pcb' && listTag(ast) === 'kicad_pcb') {
            const parsed = parsePcbAst(ast);
            this.modelByFile.set(path, parsed.model);
            this.savedSigByFile.set(path, modelSignature(parsed.model));
          } else if (this._kind === 'sym' && listTag(ast) === 'kicad_symbol_lib') {
            const parsed = parseSymbolLibAst(ast);
            this.modelByFile.set(path, parsed.model);
            this.savedSigByFile.set(path, modelSignature(parsed.model));
          } else if (this._kind === 'fp' && (listTag(ast) === 'footprint' || listTag(ast) === 'module')) {
            const parsed = parseFootprintModAst(ast);
            this.modelByFile.set(path, parsed.model);
            this.savedSigByFile.set(path, modelSignature(parsed.model));
          }
          this.emit('outlineChanged', { items: this.getOutline() });
          this.renderer.schedulePaint();
        } else {
          // Invalidate cached non-active sheet/file model so enterSheet() reloads fresh bytes
          this.modelByFile.delete(path);
          this.savedSigByFile.delete(path);
        }
      } else {
        this.rawAstByFile.delete(path);
        if (path !== this.activeFile) {
          this.modelByFile.delete(path);
          this.savedSigByFile.delete(path);
        }
      }

      if (this._kind === 'sch' && path.endsWith('.kicad_sch') && this.files.has(this.entryPath)) {
        const hierarchy = resolveSheetHierarchyFromFiles(
          this.files,
          this.entryPath,
          this.projectManifestPath,
        );
        const entryParsed = hierarchy.parsedSheetsByFile.get(this.entryPath);
        if (hierarchy.roots.length > 0 && !entryParsed?.demoTag) {
          this.sheetTree = hierarchy.roots;
          this.emit('hierarchyChanged', { roots: this.sheetTree });
          this.nets = this.extractNetsFromLoadedFiles();
        }
      }
    }
  }

  setTransientProjectPaths(paths: ReadonlyArray<string>): void {
    this.transientProjectPaths = new Set(paths);
  }

  async applyUserProfile(profile: UserProfileV1): Promise<void> {
    if (!this._ready) return;
    const editorProfile = profile.editors?.[this._kind];
    if (editorProfile?.grid) {
      this.gridVisible = Boolean(editorProfile.grid.visible);
      if (
        typeof editorProfile.grid.stepMm === 'number' &&
        Number.isFinite(editorProfile.grid.stepMm) &&
        editorProfile.grid.stepMm > 0
      ) {
        this.gridStepMm = editorProfile.grid.stepMm;
      }
      const gridObj = this.appearance.objects.find((o) => o.id === 'grid');
      if (gridObj) {
        gridObj.visible = this.gridVisible;
      }
    }
    this.emit('statusChanged', this.getStatus());
    this.emit('appearanceChanged', { state: this.cloneAppearance() });
    this.renderer.schedulePaint();
  }

  getProjectLocalStateSync(): { path: string; json: string } | null {
    const candidates = [...this.files.keys()]
      .filter((p) => /\.kicad_prl$/i.test(p))
      .sort();
    if (candidates.length === 0) return null;
    const refSource = this.projectManifestPath || this.entryPath || '';
    const refBase = basename(refSource);
    const stem = refBase.replace(/\.[^.]+$/, '');
    const preferred = stem ? `${stem}.kicad_prl`.toLowerCase() : '';
    const ordered = preferred
      ? [
          ...candidates.filter((p) => basename(p).toLowerCase() === preferred),
          ...candidates.filter((p) => basename(p).toLowerCase() !== preferred),
        ]
      : candidates;
    for (const filePath of ordered) {
      const bytes = this.files.get(filePath);
      if (!bytes) continue;
      const text = decodeUtf8(bytes);
      if (!text.trim()) continue;
      try {
        JSON.parse(text);
      } catch {
        continue;
      }
      return { path: filePath, json: text };
    }
    return null;
  }

  async getProjectLocalState(): Promise<{ path: string; json: string } | null> {
    return this.getProjectLocalStateSync();
  }
}
