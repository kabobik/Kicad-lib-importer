import type {
  AppearanceState,
  EditorKind,
  ErcDrcMarker,
  LayerAppearance,
  NetAppearance,
  NetItem,
  NetPinRef,
  ObjectAppearance,
  Pcb3dEmbeddedFile,
  Pcb3dGraphic,
  Pcb3dModelSpec,
  SheetTreeNode,
} from '@kicad-web-gui/protocol';
import { computeFootprintLocalBounds, roundMm } from './pcb3d-ops';

// ============================================================================
// S-Expression AST & Parser / Serializer
// ============================================================================

export interface SExprAtom {
  type: 'atom';
  value: string;
  quoted: boolean;
}

export interface SExprList {
  type: 'list';
  items: SExprNode[];
}

export type SExprNode = SExprAtom | SExprList;

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function encodeUtf8(text: string): Uint8Array {
  return textEncoder.encode(text);
}

export function parseSExpr(source: string): SExprList | null {
  const stack: SExprList[] = [];
  let root: SExprList | null = null;
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source.charCodeAt(i);
    // Whitespace
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++;
      continue;
    }
    // Comment ';' until newline
    if (ch === 59) {
      while (i < len && source.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (ch === 40) {
      // '('
      const list: SExprList = { type: 'list', items: [] };
      if (stack.length > 0) {
        stack[stack.length - 1].items.push(list);
      } else {
        if (root !== null) return null; // Multiple roots
        root = list;
      }
      stack.push(list);
      i++;
      continue;
    }
    if (ch === 41) {
      // ')'
      if (stack.length === 0) return null;
      stack.pop();
      i++;
      continue;
    }
    if (stack.length === 0) {
      return null;
    }
    if (ch === 34) {
      // '"' quoted string
      i++;
      let value = '';
      let closed = false;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 && i + 1 < len) {
          const next = source.charAt(i + 1);
          if (next === 'n') value += '\n';
          else if (next === 'r') value += '\r';
          else if (next === 't') value += '\t';
          else value += next;
          i += 2;
          continue;
        }
        if (c === 34) {
          closed = true;
          i++;
          break;
        }
        value += source.charAt(i);
        i++;
      }
      if (!closed) return null;
      stack[stack.length - 1].items.push({ type: 'atom', value, quoted: true });
      continue;
    }
    // Bare atom
    const start = i;
    while (i < len) {
      const c = source.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 40 || c === 41 || c === 34) {
        break;
      }
      i++;
    }
    stack[stack.length - 1].items.push({
      type: 'atom',
      value: source.slice(start, i),
      quoted: false,
    });
  }

  if (stack.length !== 0 || root === null) return null;
  return root;
}

function escapeSExprString(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t');
}

export function serializeSExpr(node: SExprNode, depth = 0): string {
  if (node.type === 'atom') {
    if (node.quoted || node.value === '' || /[\s()"\\;]/.test(node.value)) {
      return `"${escapeSExprString(node.value)}"`;
    }
    return node.value;
  }
  if (node.items.length === 0) return '()';
  const hasChildList = node.items.some((it) => it.type === 'list');
  if (!hasChildList) {
    return `(${node.items.map((it) => serializeSExpr(it, depth)).join(' ')})`;
  }
  const indent = '\t'.repeat(depth);
  const childIndent = '\t'.repeat(depth + 1);
  const parts: string[] = [];
  let inlineHead = true;
  for (let idx = 0; idx < node.items.length; idx++) {
    const child = node.items[idx];
    if (child.type === 'atom' && inlineHead) {
      if (idx === 0) {
        parts.push(`(${serializeSExpr(child, depth)}`);
      } else {
        parts.push(` ${serializeSExpr(child, depth)}`);
      }
    } else {
      inlineHead = false;
      if (idx === 0) {
        parts.push(`(\n${childIndent}${serializeSExpr(child, depth + 1)}`);
      } else {
        parts.push(`\n${childIndent}${serializeSExpr(child, depth + 1)}`);
      }
    }
  }
  parts.push(`\n${indent})`);
  return parts.join('');
}

export function listTag(node: SExprNode | undefined): string | null {
  if (!node || node.type !== 'list' || node.items.length === 0) return null;
  const head = node.items[0];
  return head.type === 'atom' ? head.value : null;
}

export function atomVal(node: SExprNode | undefined): string | null {
  return node && node.type === 'atom' ? node.value : null;
}

export function numVal(node: SExprNode | undefined, fallback = 0): number {
  const raw = atomVal(node);
  if (raw === null) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function childLists(parent: SExprList, tag?: string): SExprList[] {
  const result: SExprList[] = [];
  for (let i = 1; i < parent.items.length; i++) {
    const item = parent.items[i];
    if (item.type === 'list') {
      if (!tag || listTag(item) === tag) result.push(item);
    }
  }
  return result;
}

export function findChildList(parent: SExprList, tag: string): SExprList | undefined {
  for (let i = 1; i < parent.items.length; i++) {
    const item = parent.items[i];
    if (item.type === 'list' && listTag(item) === tag) return item;
  }
  return undefined;
}

export function makeAtom(value: string, quoted = false): SExprAtom {
  return { type: 'atom', value, quoted };
}

export function makeList(tag: string, ...args: SExprNode[]): SExprList {
  return { type: 'list', items: [makeAtom(tag, false), ...args] };
}

export function normalizeInstancePath(path: string): string {
  if (!path) return '/';
  const cleaned = path.replace(/\/+/g, '/');
  if (cleaned === '/') return '/';
  return cleaned.endsWith('/') ? cleaned.slice(0, -1) : cleaned;
}

// ============================================================================
// Scene Data Model (Millimeter Coordinates)
// ============================================================================

export type SceneItemShape =
  | 'qfp'
  | 'ic'
  | 'soic'
  | 'res'
  | 'cap'
  | 'led'
  | 'usb'
  | 'header'
  | 'strip'
  | 'xtal'
  | 'diodeSot'
  | 'diodeTab'
  | 'regulator'
  | 'terminal'
  | 'schRes'
  | 'schCap'
  | 'schLed'
  | 'schDiode'
  | 'schCrystal'
  | 'symbolBody'
  | 'pin'
  | 'pad'
  | 'via'
  | 'sheetBox'
  | 'power';

export interface ScenePin {
  number: string;
  name: string;
  electricalType: string;
  xMm: number;
  yMm: number;
  angle: number;
  lengthMm: number;
}

export interface ScenePad {
  number: string;
  padType: string;
  shape: string;
  xMm: number;
  yMm: number;
  angle: number;
  widthMm: number;
  heightMm: number;
  roundrectRatio?: number;
  drillMm: number;
  drillHeightMm?: number;
  layers: string[];
  netName?: string;
}

export interface SceneFootprintText {
  nodeKind: 'fp_text' | 'property';
  key: string;
  value: string;
  xMm: number;
  yMm: number;
  angle: number;
  layer: string;
  justifyMirror: boolean;
  hasAt: boolean;
  hasEffects: boolean;
}

export interface SceneItem {
  id: string;
  uuid: string;
  shape: SceneItemShape;
  kind: string;
  ref: string;
  value: string;
  xMm: number;
  yMm: number;
  angle: number;
  layer: string;
  widthMm: number;
  heightMm: number;
  footprint?: string;
  libraryId?: string;
  schematicPath?: string;
  locked?: boolean;
  datasheet?: string;
  description?: string;
  dnp?: boolean;
  excludeFromBom?: boolean;
  onBoard?: boolean;
  netName?: string;
  drillMm?: number;
  viaLayers?: string[];
  electricalType?: string;
  userFields?: Record<string, string>;
  /** Normalized instance path -> Reference override (e.g., R201 vs R301) */
  instanceRefs?: Record<string, string>;
  /** For hierarchical sheet boxes on schematic */
  sheetTargetFile?: string;
  sheetTargetInstancePath?: string;
  pins?: ScenePin[];
  pads?: ScenePad[];
  boundsLocalMm?: { minX: number; minY: number; maxX: number; maxY: number };
  footprintGraphics?: Pcb3dGraphic[];
  footprintTexts?: SceneFootprintText[];
  models?: Pcb3dModelSpec[];
}

export interface SceneLine {
  id: string;
  uuid?: string;
  pointsMm: Array<[number, number]>;
  layer: string | null; // null on sch/sym, layer id on pcb/fp
  widthMm: number;
  netName?: string;
  dashed?: boolean;
  kind?: 'wire' | 'bus' | 'track' | 'graphic';
}

export interface SceneLabel {
  id: string;
  text: string;
  xMm: number;
  yMm: number;
  angle: number;
  kind: 'local' | 'global' | 'hierarchical' | 'text';
  layer?: string;
  fontSizeMm?: number;
}

export interface SceneCircle {
  id: string;
  xMm: number;
  yMm: number;
  radiusMm: number;
  layer: string;
  widthMm: number;
  fill?: string;
  stroke?: string;
}

export interface SceneRect {
  id: string;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  layer: string;
  widthStrokeMm: number;
  fill?: boolean;
}

export interface SceneZone {
  id: string;
  netName: string;
  layer: string;
  pointsMm: Array<[number, number]>;
}

export interface SceneDocumentMeta {
  title: string;
  revision: string;
  date: string;
  company: string;
  paper: string;
  boardThicknessMm: number;
  rootUuid: string;
}

export interface SceneModel {
  items: SceneItem[];
  lines: SceneLine[];
  labels: SceneLabel[];
  circles: SceneCircle[];
  rects: SceneRect[];
  zones: SceneZone[];
  boardOutlineMm: Array<[number, number]> | null;
  boardGraphics?: Pcb3dGraphic[];
  embeddedFiles?: Pcb3dEmbeddedFile[];
  meta: SceneDocumentMeta;
}

export interface ParsedSheetContext {
  documentPath: string;
  instancePath: string;
  model: SceneModel;
  rawAst: SExprList | null;
}

// ============================================================================
// Default Appearance Templates (All 4 Editor Modes)
// ============================================================================

export function createDefaultAppearance(kind: EditorKind, netNames: string[] = []): AppearanceState {
  const palette = ['#e17e73', '#81e1bf', '#76b2e5', '#e7b879', '#baa2eb', '#9cd48e'];
  const nets: NetAppearance[] = netNames.map((name, idx) => ({
    name,
    color: palette[idx % palette.length],
    ratsnestVisible: true,
  }));

  if (kind === 'pcb') {
    const layers: LayerAppearance[] = [
      { id: 'F.Cu', name: 'Top Copper', color: '#e17e73', visible: true, active: true },
      { id: 'B.Cu', name: 'Bottom Copper', color: '#729fc8', visible: true, active: false },
      { id: 'F.Mask', name: 'Top Solder Mask', color: '#9c7cc4', visible: true, active: false },
      { id: 'B.Mask', name: 'Bottom Solder Mask', color: '#5f8799', visible: false, active: false },
      { id: 'F.SilkS', name: 'Top Silkscreen', color: '#c9d9bf', visible: true, active: false },
      { id: 'Edge.Cuts', name: 'Board Outline', color: '#dac485', visible: true, active: false },
      { id: 'F.CrtYd', name: 'Top Courtyard', color: '#b3a0c4', visible: true, active: false },
    ];
    const objects: ObjectAppearance[] = [
      { id: 'tracks', label: 'Tracks', visible: true },
      { id: 'pads', label: 'Pads', visible: true },
      { id: 'vias', label: 'Vias', visible: true },
      { id: 'zones', label: 'Zones', visible: true },
      { id: 'silkscreen', label: 'Silkscreen', visible: true },
      { id: 'grid', label: 'Grid', visible: true },
    ];
    return {
      editorKind: 'pcb',
      supportsLayers: true,
      supportsOpacity: false,
      supportsNetsTab: true,
      layers,
      activeLayerId: 'F.Cu',
      inactiveLayerMode: 'normal',
      objects,
      nets,
    };
  }

  if (kind === 'fp') {
    const layers: LayerAppearance[] = [
      { id: 'F.Cu', name: 'Top Copper', color: '#e17e73', visible: true, active: true },
      { id: 'F.SilkS', name: 'Top Silkscreen', color: '#c9d9bf', visible: true, active: false },
      { id: 'F.CrtYd', name: 'Top Courtyard', color: '#b3a0c4', visible: true, active: false },
    ];
    const objects: ObjectAppearance[] = [
      { id: 'pads', label: 'Pads', visible: true, opacity: 80 },
      { id: 'references', label: 'References', visible: true },
      { id: 'values', label: 'Values', visible: true },
      { id: 'footprintText', label: 'Footprint Text', visible: true },
      { id: 'grid', label: 'Grid', visible: true },
    ];
    return {
      editorKind: 'fp',
      supportsLayers: true,
      supportsOpacity: true,
      supportsNetsTab: false,
      layers,
      activeLayerId: 'F.Cu',
      inactiveLayerMode: 'normal',
      objects,
      nets: [],
    };
  }

  if (kind === 'sym') {
    const objects: ObjectAppearance[] = [
      { id: 'grid', label: 'Grid', visible: true },
      { id: 'pinTypes', label: 'Pin Electrical Types', visible: true },
      { id: 'hiddenPins', label: 'Hidden Pins', visible: false },
      { id: 'hiddenFields', label: 'Hidden Fields', visible: false },
    ];
    return {
      editorKind: 'sym',
      supportsLayers: false,
      supportsOpacity: false,
      supportsNetsTab: false,
      layers: [],
      objects,
      nets: [],
    };
  }

  // 'sch'
  const objects: ObjectAppearance[] = [
    { id: 'grid', label: 'Grid', visible: true },
    { id: 'hiddenPins', label: 'Hidden Pins', visible: false },
    { id: 'hiddenFields', label: 'Hidden Fields', visible: false },
    { id: 'directives', label: 'Directive Labels', visible: true },
    { id: 'ercErrors', label: 'ERC Errors', visible: true, group: 'ercMarkers' },
    { id: 'ercWarnings', label: 'ERC Warnings', visible: true, group: 'ercMarkers' },
    { id: 'ercExclusions', label: 'ERC Exclusions', visible: false, group: 'ercMarkers' },
  ];
  return {
    editorKind: 'sch',
    supportsLayers: false,
    supportsOpacity: false,
    supportsNetsTab: true,
    layers: [],
    objects,
    nets,
  };
}

// ============================================================================
// Shape & Kind Inference
// ============================================================================

function inferSchShape(ref: string, libId: string, value: string): { shape: SceneItemShape; kind: string } {
  const upperRef = ref.toUpperCase();
  const upperLib = libId.toUpperCase();
  const upperVal = value.toUpperCase();
  if (upperRef.startsWith('#PWR') || upperRef.startsWith('#FLG')) {
    return { shape: 'power', kind: 'Power' };
  }
  if (upperRef.startsWith('RV') || upperRef.startsWith('R') || upperLib.includes(':R') || upperLib.includes('POT')) {
    return { shape: 'schRes', kind: 'Resistor' };
  }
  if (upperRef.startsWith('C') || upperLib.includes(':C')) {
    return { shape: 'schCap', kind: 'Capacitor' };
  }
  if (upperRef.startsWith('D') || upperLib.includes('LED') || upperLib.includes(':D')) {
    return {
      shape: upperVal.includes('LED') || upperVal.includes('STATUS') || upperLib.includes('LED') ? 'schLed' : 'schDiode',
      kind: upperLib.includes('LED') || upperVal.includes('STATUS') ? 'LED' : 'Diode',
    };
  }
  if (upperRef.startsWith('Y') || upperRef.startsWith('X') || upperLib.includes('CRYSTAL')) {
    return { shape: 'schCrystal', kind: 'Crystal' };
  }
  if (upperRef.startsWith('J') || upperRef.startsWith('P') || upperLib.includes('CONN')) {
    return { shape: 'terminal', kind: 'Connector' };
  }
  if (upperLib.includes('AP2112') || upperLib.includes('REGULATOR') || upperLib.includes('LDO')) {
    return { shape: 'regulator', kind: 'Regulator' };
  }
  return { shape: 'symbolBody', kind: 'IC' };
}

function inferPcbShape(ref: string, fpName: string, value: string, padCount: number): { shape: SceneItemShape; kind: string } {
  const upperRef = ref.toUpperCase();
  const upperFp = fpName.toUpperCase();
  const upperVal = value.toUpperCase();
  if (upperFp.includes('LQFP') || upperFp.includes('QFP') || upperFp.includes('QFN') || padCount >= 24) {
    return { shape: 'qfp', kind: 'Microcontroller' };
  }
  if (upperFp.includes('USB') || upperVal.includes('USB')) {
    return { shape: 'usb', kind: 'Connector' };
  }
  if (upperRef.startsWith('J') || upperRef.startsWith('P') || upperFp.includes('PINHEADER') || upperFp.includes('CONN') || upperFp.includes('TERMINAL')) {
    return { shape: padCount > 8 ? 'header' : 'strip', kind: 'Connector' };
  }
  if (upperRef.startsWith('Y') || upperFp.includes('CRYSTAL')) {
    return { shape: 'xtal', kind: 'Crystal' };
  }
  if (upperRef.startsWith('R') || upperFp.includes('R_')) {
    return { shape: 'res', kind: 'Resistor' };
  }
  if (upperRef.startsWith('C') || upperFp.includes('C_')) {
    return { shape: 'cap', kind: 'Capacitor' };
  }
  if (upperRef.startsWith('D') || upperFp.includes('LED') || upperFp.includes('DIODE')) {
    return {
      shape: upperVal.includes('LED') || upperVal.includes('STATUS') || upperFp.includes('LED') ? 'led' : 'diodeSot',
      kind: upperFp.includes('LED') || upperVal.includes('STATUS') ? 'LED' : 'Diode',
    };
  }
  if (upperFp.includes('SOIC') || upperFp.includes('SOP')) {
    return { shape: 'soic', kind: 'IC' };
  }
  return { shape: 'ic', kind: 'IC' };
}

function shapeDefaultSizeMm(shape: SceneItemShape): [number, number] {
  switch (shape) {
    case 'qfp': return [9.2, 9.2];
    case 'ic': return [3.6, 3.8];
    case 'usb': return [4.6, 6.7];
    case 'header': return [3.2, 9.4];
    case 'strip': return [15.1, 1.8];
    case 'xtal': return [3.2, 1.7];
    case 'soic': return [4.2, 4.0];
    case 'res': return [1.9, 0.9];
    case 'cap': return [1.7, 0.9];
    case 'led': return [1.6, 0.9];
    case 'diodeSot': return [1.7, 1.6];
    case 'diodeTab': return [3.0, 2.5];
    case 'via': return [0.9, 0.9];
    case 'pad': return [2.4, 0.85];
    case 'regulator': return [9.0, 6.8];
    case 'terminal': return [4.5, 4.5];
    case 'schCap': return [2.2, 2.9];
    case 'schRes': return [2.2, 4.2];
    case 'schLed': return [2.4, 3.4];
    case 'schDiode': return [2.4, 3.4];
    case 'schCrystal': return [3.8, 3.0];
    case 'symbolBody': return [15.6, 16.6];
    case 'pin': return [3.5, 1.2];
    case 'sheetBox': return [30, 22];
    case 'power': return [2.0, 2.5];
  }
}

// ============================================================================
// KiCad S-Expression Parsers
// ============================================================================

function parseTitleBlock(root: SExprList): SceneDocumentMeta {
  const tb = findChildList(root, 'title_block');
  const paperNode = findChildList(root, 'paper');
  const uuidNode = findChildList(root, 'uuid');
  const generalNode = findChildList(root, 'general');
  const thicknessNode = generalNode ? findChildList(generalNode, 'thickness') : undefined;

  const strField = (tag: string): string => {
    const n = tb ? findChildList(tb, tag) : undefined;
    return n ? (atomVal(n.items[1]) ?? '') : '';
  };

  return {
    title: strField('title'),
    revision: strField('rev'),
    date: strField('date'),
    company: strField('company'),
    paper: paperNode ? (atomVal(paperNode.items[1]) ?? 'A4') : 'A4',
    boardThicknessMm: thicknessNode ? numVal(thicknessNode.items[1], 1.6) : 1.6,
    rootUuid: uuidNode ? (atomVal(uuidNode.items[1]) ?? '') : '',
  };
}

function parsePropertiesMap(node: SExprList): Record<string, string> {
  const props: Record<string, string> = {};
  for (const prop of childLists(node, 'property')) {
    const k = atomVal(prop.items[1]);
    const v = atomVal(prop.items[2]);
    if (k !== null && v !== null) {
      props[k] = v;
    }
  }
  return props;
}

function parseAt(node: SExprList): { x: number; y: number; angle: number } {
  const at = findChildList(node, 'at');
  if (!at) return { x: 0, y: 0, angle: 0 };
  return {
    x: numVal(at.items[1], 0),
    y: numVal(at.items[2], 0),
    angle: numVal(at.items[3], 0),
  };
}

function parsePts(node: SExprList): Array<[number, number]> {
  const pts = findChildList(node, 'pts');
  if (!pts) return [];
  const result: Array<[number, number]> = [];
  for (const xy of childLists(pts, 'xy')) {
    result.push([numVal(xy.items[1], 0), numVal(xy.items[2], 0)]);
  }
  return result;
}

export interface ParsedSchematicSheetRef {
  uuid: string;
  name: string;
  file: string;
  page: string;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
}

export function extractSchematicSheetsFromAst(ast: SExprList): ParsedSchematicSheetRef[] {
  const sheets: ParsedSchematicSheetRef[] = [];
  for (const sh of childLists(ast, 'sheet')) {
    const uuidNode = findChildList(sh, 'uuid');
    const uuid = uuidNode ? (atomVal(uuidNode.items[1]) ?? '') : '';
    const props = parsePropertiesMap(sh);
    const name = props['Sheetname'] ?? props['Sheet name'] ?? 'Sheet';
    const file = props['Sheetfile'] ?? props['Sheet file'] ?? '';
    const at = parseAt(sh);
    const sizeNode = findChildList(sh, 'size');
    const widthMm = sizeNode ? numVal(sizeNode.items[1], 30) : 30;
    const heightMm = sizeNode ? numVal(sizeNode.items[2], 22) : 22;

    let page = '';
    const inst = findChildList(sh, 'instances');
    if (inst) {
      for (const proj of childLists(inst, 'project')) {
        for (const p of childLists(proj, 'path')) {
          const pg = findChildList(p, 'page');
          if (pg) {
            page = atomVal(pg.items[1]) ?? '';
            break;
          }
        }
        if (page) break;
      }
    }

    sheets.push({
      uuid: uuid || `sheet-${sheets.length + 1}`,
      name,
      file,
      page,
      xMm: at.x,
      yMm: at.y,
      widthMm,
      heightMm,
    });
  }
  return sheets;
}

export function parseSchematicAst(ast: SExprList): {
  model: SceneModel;
  hasInlineGeometry: boolean;
  demoTag: string | null;
  sheets: ParsedSchematicSheetRef[];
} {
  const meta = parseTitleBlock(ast);
  const demoNode = findChildList(ast, 'workbench_demo');
  const demoTag = demoNode ? (atomVal(demoNode.items[1]) ?? null) : null;

  const items: SceneItem[] = [];
  const lines: SceneLine[] = [];
  const labels: SceneLabel[] = [];
  const circles: SceneCircle[] = [];
  const rects: SceneRect[] = [];

  // Parse placed symbols (top-level only, never inside lib_symbols)
  const symbolNodes = childLists(ast, 'symbol');
  symbolNodes.forEach((sym, index) => {
    const libNode = findChildList(sym, 'lib_id');
    const libId = libNode ? (atomVal(libNode.items[1]) ?? '') : '';
    const uuidNode = findChildList(sym, 'uuid');
    const uuid = uuidNode ? (atomVal(uuidNode.items[1]) ?? `sym-${index}`) : `sym-${index}`;
    const at = parseAt(sym);
    const props = parsePropertiesMap(sym);
    const ref = props['Reference'] ?? `U${index + 1}`;
    const value = props['Value'] ?? (libId.split(':').at(-1) || 'Part');
    const footprint = props['Footprint'] ?? '';
    const datasheet = props['Datasheet'] ?? '';
    const description = props['Description'] ?? '';
    const dnpNode = findChildList(sym, 'dnp');
    const inBomNode = findChildList(sym, 'in_bom');
    const onBoardNode = findChildList(sym, 'on_board');

    const userFields: Record<string, string> = {};
    for (const [k, v] of Object.entries(props)) {
      if (!['Reference', 'Value', 'Footprint', 'Datasheet', 'Description'].includes(k)) {
        userFields[k] = v;
      }
    }

    const instanceRefs: Record<string, string> = {};
    const instNode = findChildList(sym, 'instances');
    if (instNode) {
      for (const proj of childLists(instNode, 'project')) {
        for (const pNode of childLists(proj, 'path')) {
          const pathStr = atomVal(pNode.items[1]);
          const refNode = findChildList(pNode, 'reference');
          const instRef = refNode ? atomVal(refNode.items[1]) : null;
          if (pathStr && instRef) {
            instanceRefs[normalizeInstancePath(pathStr)] = instRef;
          }
        }
      }
    }

    const { shape, kind } = inferSchShape(ref, libId, value);
    const [w, h] = shapeDefaultSizeMm(shape);
    const pins = childLists(sym, 'pin').map((p, pi) => ({
      number: atomVal(p.items[1]) ?? String(pi + 1),
      name: '',
      electricalType: 'passive',
      xMm: 0,
      yMm: 0,
      angle: 0,
      lengthMm: 2.54,
    }));

    items.push({
      id: uuid,
      uuid,
      shape,
      kind,
      ref,
      value,
      xMm: at.x,
      yMm: at.y,
      angle: at.angle,
      layer: '',
      widthMm: w,
      heightMm: h,
      footprint,
      libraryId: libId,
      datasheet,
      description,
      dnp: atomVal(dnpNode?.items[1]) === 'yes',
      excludeFromBom: atomVal(inBomNode?.items[1]) === 'no',
      onBoard: atomVal(onBoardNode?.items[1]) !== 'no',
      userFields: Object.keys(userFields).length ? userFields : undefined,
      instanceRefs: Object.keys(instanceRefs).length ? instanceRefs : undefined,
      pins,
    });
  });

  // Parse hierarchical sheet boxes so they appear on schematic canvas as well
  const sheets = extractSchematicSheetsFromAst(ast);
  sheets.forEach((sh, index) => {
    items.push({
      id: sh.uuid || `sheet-box-${index}`,
      uuid: sh.uuid,
      shape: 'sheetBox',
      kind: 'Sheet',
      ref: sh.name,
      value: sh.file,
      xMm: sh.xMm + sh.widthMm / 2,
      yMm: sh.yMm + sh.heightMm / 2,
      angle: 0,
      layer: '',
      widthMm: sh.widthMm,
      heightMm: sh.heightMm,
      sheetTargetFile: sh.file,
    });
  });

  // Wires and buses
  childLists(ast, 'wire').forEach((w, idx) => {
    const pts = parsePts(w);
    if (pts.length >= 2) {
      lines.push({
        id: `wire-${idx}`,
        pointsMm: pts,
        layer: null,
        widthMm: 0.25,
        kind: 'wire',
      });
    }
  });
  childLists(ast, 'bus').forEach((b, idx) => {
    const pts = parsePts(b);
    if (pts.length >= 2) {
      lines.push({
        id: `bus-${idx}`,
        pointsMm: pts,
        layer: null,
        widthMm: 0.5,
        kind: 'bus',
      });
    }
  });

  // Labels
  const labelKinds: Array<[string, SceneLabel['kind']]> = [
    ['label', 'local'],
    ['global_label', 'global'],
    ['hierarchical_label', 'hierarchical'],
    ['text', 'text'],
  ];
  for (const [tag, kind] of labelKinds) {
    childLists(ast, tag).forEach((lbl, idx) => {
      const text = atomVal(lbl.items[1]) ?? '';
      const at = parseAt(lbl);
      if (text) {
        labels.push({
          id: `${tag}-${idx}`,
          text,
          xMm: at.x,
          yMm: at.y,
          angle: at.angle,
          kind,
        });
      }
    });
  }

  // Junctions
  childLists(ast, 'junction').forEach((j, idx) => {
    const at = parseAt(j);
    circles.push({
      id: `junc-${idx}`,
      xMm: at.x,
      yMm: at.y,
      radiusMm: 0.45,
      layer: '',
      widthMm: 0,
      fill: '#84cb9d',
    });
  });

  const hasInlineGeometry =
    symbolNodes.length > 0 ||
    sheets.length > 0 ||
    lines.length > 0 ||
    labels.length > 0 ||
    circles.length > 0;

  return {
    model: {
      items,
      lines,
      labels,
      circles,
      rects,
      zones: [],
      boardOutlineMm: null,
      meta,
    },
    hasInlineGeometry,
    demoTag,
    sheets,
  };
}

function resolveNetNodeName(
  netNode: SExprList | undefined,
  netIdToName: ReadonlyMap<number, string>,
): string | undefined {
  if (!netNode || netNode.items.length < 2) return undefined;
  if (netNode.items.length >= 3) {
    const explicit = atomVal(netNode.items[2]);
    if (explicit) return explicit;
    const id = numVal(netNode.items[1], -1);
    return id > 0 ? netIdToName.get(id) : undefined;
  }
  const arg = netNode.items[1];
  const raw = atomVal(arg);
  if (raw === null || raw === '') return undefined;
  if (arg.type === 'atom' && !arg.quoted && /^\d+$/.test(raw)) {
    const id = Number(raw);
    return id > 0 ? netIdToName.get(id) : undefined;
  }
  return raw;
}

function cleanZero(n: number): number {
  return n === 0 ? 0 : n;
}

function parseXyz(container: SExprList | undefined, defaultVal: number): { x: number; y: number; z: number } {
  const xyz = container ? findChildList(container, 'xyz') : undefined;
  if (!xyz) return { x: defaultVal, y: defaultVal, z: defaultVal };
  return {
    x: cleanZero(numVal(xyz.items[1], defaultVal)),
    y: cleanZero(numVal(xyz.items[2], defaultVal)),
    z: cleanZero(numVal(xyz.items[3], defaultVal)),
  };
}

function parseStrokeWidth(node: SExprList, fallback = 0.12): number {
  const strokeNode = findChildList(node, 'stroke');
  const wNode = (strokeNode ? findChildList(strokeNode, 'width') : undefined) ?? findChildList(node, 'width');
  return wNode ? numVal(wNode.items[1], fallback) : fallback;
}

function parseFillFlag(node: SExprList): boolean {
  const fillNode = findChildList(node, 'fill');
  if (!fillNode) return false;
  const v = atomVal(fillNode.items[1]);
  return v === 'yes' || v === 'solid';
}

function tessellateArc(
  sx: number,
  sy: number,
  mx: number,
  my: number,
  ex: number,
  ey: number,
  steps = 20,
): Array<[number, number]> {
  const d = 2 * (sx * (my - ey) + mx * (ey - sy) + ex * (sy - my));
  if (Math.abs(d) < 1e-9) {
    return [
      [sx, sy],
      [mx, my],
      [ex, ey],
    ];
  }
  const s2 = sx * sx + sy * sy;
  const m2 = mx * mx + my * my;
  const e2 = ex * ex + ey * ey;
  const cx = (s2 * (my - ey) + m2 * (ey - sy) + e2 * (sy - my)) / d;
  const cy = (s2 * (ex - mx) + m2 * (sx - ex) + e2 * (mx - sx)) / d;
  const r = Math.hypot(sx - cx, sy - cy);
  const aStart = Math.atan2(sy - cy, sx - cx);
  const aMid = Math.atan2(my - cy, mx - cx);
  const aEnd = Math.atan2(ey - cy, ex - cx);
  const twoPi = Math.PI * 2;
  const ccwEnd = (((aEnd - aStart) % twoPi) + twoPi) % twoPi;
  const ccwMid = (((aMid - aStart) % twoPi) + twoPi) % twoPi;
  const sweep = ccwMid <= ccwEnd ? ccwEnd : ccwEnd - twoPi;

  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i++) {
    const a = aStart + (sweep * i) / steps;
    pts.push([roundMm(cx + r * Math.cos(a)), roundMm(cy + r * Math.sin(a))]);
  }
  return pts;
}

function tessellateCircle(cx: number, cy: number, ex: number, ey: number, steps = 48): Array<[number, number]> {
  const r = Math.hypot(ex - cx, ey - cy);
  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i++) {
    const a = (Math.PI * 2 * i) / steps;
    pts.push([roundMm(cx + r * Math.cos(a)), roundMm(cy + r * Math.sin(a))]);
  }
  return pts;
}

function parsePcbGraphicNode(node: SExprList, tag: string, defaultLayer: string): Pcb3dGraphic | null {
  const layerNode = findChildList(node, 'layer');
  const layer = layerNode ? (atomVal(layerNode.items[1]) ?? defaultLayer) : defaultLayer;
  const widthMm = parseStrokeWidth(node, 0.12);
  if (tag === 'fp_line' || tag === 'gr_line') {
    const s = findChildList(node, 'start');
    const e = findChildList(node, 'end');
    if (!s || !e) return null;
    return {
      kind: 'line',
      layer,
      widthMm,
      pointsMm: [
        [numVal(s.items[1]), numVal(s.items[2])],
        [numVal(e.items[1]), numVal(e.items[2])],
      ],
    };
  }
  if (tag === 'fp_rect' || tag === 'gr_rect') {
    const s = findChildList(node, 'start');
    const e = findChildList(node, 'end');
    if (!s || !e) return null;
    return {
      kind: 'rect',
      layer,
      widthMm,
      fill: parseFillFlag(node),
      pointsMm: [
        [numVal(s.items[1]), numVal(s.items[2])],
        [numVal(e.items[1]), numVal(e.items[2])],
      ],
    };
  }
  if (tag === 'fp_circle' || tag === 'gr_circle') {
    const c = findChildList(node, 'center');
    const e = findChildList(node, 'end');
    if (!c || !e) return null;
    return {
      kind: 'circle',
      layer,
      widthMm,
      fill: parseFillFlag(node),
      pointsMm: [
        [numVal(c.items[1]), numVal(c.items[2])],
        [numVal(e.items[1]), numVal(e.items[2])],
      ],
    };
  }
  if (tag === 'fp_arc' || tag === 'gr_arc') {
    const s = findChildList(node, 'start');
    const m = findChildList(node, 'mid');
    const e = findChildList(node, 'end');
    if (!s || !m || !e) return null;
    return {
      kind: 'arc',
      layer,
      widthMm,
      pointsMm: [
        [numVal(s.items[1]), numVal(s.items[2])],
        [numVal(m.items[1]), numVal(m.items[2])],
        [numVal(e.items[1]), numVal(e.items[2])],
      ],
    };
  }
  if (tag === 'fp_poly' || tag === 'gr_poly') {
    const pts = parsePts(node);
    if (pts.length < 2) return null;
    return {
      kind: 'poly',
      layer,
      widthMm,
      fill: parseFillFlag(node),
      pointsMm: pts,
    };
  }
  return null;
}

export function parsePcbAst(ast: SExprList): {
  model: SceneModel;
  hasInlineGeometry: boolean;
  demoTag: string | null;
  netNames: string[];
} {
  const meta = parseTitleBlock(ast);
  const demoNode = findChildList(ast, 'workbench_demo');
  const demoTag = demoNode ? (atomVal(demoNode.items[1]) ?? null) : null;

  const netIdToName = new Map<number, string>();
  const allNetNames = new Set<string>();
  for (const netNode of childLists(ast, 'net')) {
    const id = numVal(netNode.items[1], -1);
    const name = atomVal(netNode.items[2]) ?? '';
    if (id >= 0 && name) {
      netIdToName.set(id, name);
      allNetNames.add(name);
    }
  }

  const items: SceneItem[] = [];
  const lines: SceneLine[] = [];
  const labels: SceneLabel[] = [];
  const circles: SceneCircle[] = [];
  const rects: SceneRect[] = [];
  const zones: SceneZone[] = [];
  const boardGraphics: Pcb3dGraphic[] = [];
  const embeddedFiles: Pcb3dEmbeddedFile[] = [];

  // Footprints (KiCad 6-10) or legacy modules
  const fpNodes = [...childLists(ast, 'footprint'), ...childLists(ast, 'module')];
  fpNodes.forEach((fp, index) => {
    const libId = atomVal(fp.items[1]) ?? '';
    const layerNode = findChildList(fp, 'layer');
    const layer = layerNode ? (atomVal(layerNode.items[1]) ?? 'F.Cu') : 'F.Cu';
    const at = parseAt(fp);
    const uuidNode = findChildList(fp, 'uuid') ?? findChildList(fp, 'tstamp');
    const uuid = uuidNode ? (atomVal(uuidNode.items[1]) ?? `fp-${index}`) : `fp-${index}`;
    const pathNode = findChildList(fp, 'path');
    const schematicPath = pathNode ? (atomVal(pathNode.items[1]) ?? undefined) : undefined;
    const lockedNode = findChildList(fp, 'locked');
    const locked = lockedNode
      ? atomVal(lockedNode.items[1]) === 'yes'
      : fp.items.some((it) => it.type === 'atom' && it.value === 'locked');

    const attrNode = findChildList(fp, 'attr');
    let dnp = findChildList(fp, 'dnp') ? atomVal(findChildList(fp, 'dnp')?.items[1]) === 'yes' : false;
    let excludeFromBom = findChildList(fp, 'exclude_from_bom')
      ? atomVal(findChildList(fp, 'exclude_from_bom')?.items[1]) === 'yes'
      : false;
    if (attrNode) {
      for (const a of attrNode.items.slice(1)) {
        const av = atomVal(a);
        if (av === 'dnp') dnp = true;
        if (av === 'exclude_from_bom') excludeFromBom = true;
      }
    }

    const props = parsePropertiesMap(fp);
    let ref = props['Reference'] ?? '';
    let value = props['Value'] ?? '';
    for (const ft of childLists(fp, 'fp_text')) {
      const kind = atomVal(ft.items[1]);
      const val = atomVal(ft.items[2]) ?? '';
      if (kind === 'reference' && !ref) ref = val;
      if (kind === 'value' && !value) value = val;
    }
    if (!ref) ref = `U${index + 1}`;
    if (!value) value = libId.split(':').at(-1) || 'Footprint';

    const pads: ScenePad[] = childLists(fp, 'pad').map((pad, pi) => {
      const pNum = atomVal(pad.items[1]) ?? String(pi + 1);
      const pType = atomVal(pad.items[2]) ?? 'smd';
      const pShape = atomVal(pad.items[3]) ?? 'rect';
      const pat = parseAt(pad);
      const sizeNode = findChildList(pad, 'size');
      const drillNode = findChildList(pad, 'drill');
      const rrNode = findChildList(pad, 'roundrect_rratio');
      const layersNode = findChildList(pad, 'layers');
      const netNode = findChildList(pad, 'net');
      const padLayers = layersNode ? layersNode.items.slice(1).map((x) => atomVal(x) ?? '').filter(Boolean) : [layer];
      let drillMm = 0;
      let drillHeightMm: number | undefined;
      if (drillNode) {
        const first = atomVal(drillNode.items[1]);
        if (first === 'oval') {
          drillMm = numVal(drillNode.items[2], 0);
          drillHeightMm = numVal(drillNode.items[3], drillMm);
        } else {
          drillMm = numVal(drillNode.items[1], 0);
          if (drillNode.items[2]) {
            const dh = numVal(drillNode.items[2], 0);
            if (dh > 0) drillHeightMm = dh;
          }
        }
      }
      const netName = resolveNetNodeName(netNode, netIdToName);
      if (netName) allNetNames.add(netName);
      return {
        number: pNum,
        padType: pType,
        shape: pShape,
        xMm: pat.x,
        yMm: pat.y,
        angle: pat.angle,
        widthMm: sizeNode ? numVal(sizeNode.items[1], 1.2) : 1.2,
        heightMm: sizeNode ? numVal(sizeNode.items[2], 1.2) : 1.2,
        ...(rrNode ? { roundrectRatio: numVal(rrNode.items[1], 0.25) } : {}),
        drillMm,
        ...(drillHeightMm !== undefined ? { drillHeightMm } : {}),
        layers: padLayers,
        netName,
      };
    });

    const footprintGraphics: Pcb3dGraphic[] = [];
    const footprintTexts: SceneFootprintText[] = [];
    for (const child of fp.items.slice(1)) {
      if (child.type !== 'list') continue;
      const tag = listTag(child);
      if (tag === 'fp_line' || tag === 'fp_rect' || tag === 'fp_circle' || tag === 'fp_arc' || tag === 'fp_poly') {
        const g = parsePcbGraphicNode(child, tag, layer === 'B.Cu' ? 'B.SilkS' : 'F.SilkS');
        if (g) footprintGraphics.push(g);
      } else if (tag === 'fp_text' || tag === 'property') {
        const key = atomVal(child.items[1]) ?? '';
        const val = atomVal(child.items[2]) ?? '';
        const hasAt = Boolean(findChildList(child, 'at'));
        const tat = parseAt(child);
        const lNode = findChildList(child, 'layer');
        const effNode = findChildList(child, 'effects');
        const justNode = effNode ? findChildList(effNode, 'justify') : undefined;
        const justifyMirror = Boolean(
          justNode && justNode.items.slice(1).some((it) => atomVal(it) === 'mirror'),
        );
        footprintTexts.push({
          nodeKind: tag,
          key,
          value: val,
          xMm: tat.x,
          yMm: tat.y,
          angle: tat.angle,
          layer: lNode ? (atomVal(lNode.items[1]) ?? 'F.SilkS') : 'F.SilkS',
          justifyMirror,
          hasAt,
          hasEffects: Boolean(effNode),
        });
      }
    }

    const models: Pcb3dModelSpec[] = childLists(fp, 'model').map((m, mi) => {
      const mPath = atomVal(m.items[1]) ?? '';
      const hideNode = findChildList(m, 'hide');
      const hidden = hideNode
        ? atomVal(hideNode.items[1]) === 'yes'
        : m.items.some((it) => it.type === 'atom' && it.value === 'hide');
      return {
        index: mi,
        path: mPath,
        ...(hidden ? { hidden: true } : {}),
        offsetMm: parseXyz(findChildList(m, 'offset'), 0),
        scale: parseXyz(findChildList(m, 'scale'), 1),
        rotateDeg: parseXyz(findChildList(m, 'rotate'), 0),
      };
    });

    const { shape, kind } = inferPcbShape(ref, libId, value, pads.length);
    const [defaultW, defaultH] = shapeDefaultSizeMm(shape);
    const boundsLocalMm = computeFootprintLocalBounds(
      pads,
      footprintGraphics,
      defaultW,
      defaultH,
      at.angle,
    );
    const w =
      pads.length > 0 || footprintGraphics.length > 0
        ? Math.max(0.5, roundMm(boundsLocalMm.maxX - boundsLocalMm.minX))
        : defaultW;
    const h =
      pads.length > 0 || footprintGraphics.length > 0
        ? Math.max(0.5, roundMm(boundsLocalMm.maxY - boundsLocalMm.minY))
        : defaultH;

    items.push({
      id: uuid,
      uuid,
      shape,
      kind,
      ref,
      value,
      xMm: at.x,
      yMm: at.y,
      angle: at.angle,
      layer,
      widthMm: w,
      heightMm: h,
      footprint: libId,
      libraryId: libId,
      ...(schematicPath ? { schematicPath } : {}),
      ...(locked ? { locked: true } : {}),
      ...(dnp ? { dnp: true } : {}),
      ...(excludeFromBom ? { excludeFromBom: true } : {}),
      pads,
      boundsLocalMm,
      footprintGraphics,
      footprintTexts,
      models,
    });
  });

  // Tracks (segment)
  childLists(ast, 'segment').forEach((seg, idx) => {
    const start = findChildList(seg, 'start');
    const end = findChildList(seg, 'end');
    const widthNode = findChildList(seg, 'width');
    const layerNode = findChildList(seg, 'layer');
    const netNode = findChildList(seg, 'net');
    const uuidNode = findChildList(seg, 'uuid') ?? findChildList(seg, 'tstamp');
    const segUuid = uuidNode ? (atomVal(uuidNode.items[1]) ?? undefined) : undefined;
    if (start && end) {
      const netName = resolveNetNodeName(netNode, netIdToName);
      if (netName) allNetNames.add(netName);
      lines.push({
        id: segUuid ?? `seg-${idx}`,
        ...(segUuid ? { uuid: segUuid } : {}),
        pointsMm: [
          [numVal(start.items[1]), numVal(start.items[2])],
          [numVal(end.items[1]), numVal(end.items[2])],
        ],
        layer: layerNode ? (atomVal(layerNode.items[1]) ?? 'F.Cu') : 'F.Cu',
        widthMm: widthNode ? numVal(widthNode.items[1], 0.25) : 0.25,
        netName,
        kind: 'track',
      });
    }
  });

  // Vias
  childLists(ast, 'via').forEach((v, idx) => {
    const at = parseAt(v);
    const sizeNode = findChildList(v, 'size');
    const drillNode = findChildList(v, 'drill');
    const netNode = findChildList(v, 'net');
    const layersNode = findChildList(v, 'layers');
    const uuidNode = findChildList(v, 'uuid');
    const netName = resolveNetNodeName(netNode, netIdToName);
    if (netName) allNetNames.add(netName);
    const viaLayers = layersNode
      ? layersNode.items.slice(1).map((x) => atomVal(x) ?? '').filter(Boolean)
      : ['F.Cu', 'B.Cu'];
    const dia = sizeNode ? numVal(sizeNode.items[1], 0.8) : 0.8;
    const drill = drillNode ? numVal(drillNode.items[1], 0.4) : 0.4;
    const uuid = uuidNode ? (atomVal(uuidNode.items[1]) ?? `via-${idx}`) : `via-${idx}`;
    items.push({
      id: uuid,
      uuid,
      shape: 'via',
      kind: 'Via',
      ref: `V${idx + 1}`,
      value: `${dia} / ${drill} mm`,
      xMm: at.x,
      yMm: at.y,
      angle: 0,
      layer: 'F.Cu',
      widthMm: dia,
      heightMm: dia,
      drillMm: drill,
      viaLayers,
      netName,
    });
  });

  // Graphic lines, rects, arcs, circles, polys & Edge.Cuts
  const edgeSegments: Array<[[number, number], [number, number]]> = [];
  let directOutline: Array<[number, number]> | null = null;

  childLists(ast, 'gr_line').forEach((gl, idx) => {
    const g = parsePcbGraphicNode(gl, 'gr_line', 'Dwgs.User');
    if (!g) return;
    const [p1, p2] = g.pointsMm;
    if (g.layer === 'Edge.Cuts') {
      edgeSegments.push([p1, p2]);
    } else {
      boardGraphics.push(g);
      lines.push({
        id: `grline-${idx}`,
        pointsMm: [p1, p2],
        layer: g.layer,
        widthMm: g.widthMm,
        kind: 'graphic',
      });
    }
  });

  childLists(ast, 'gr_rect').forEach((gr, idx) => {
    const g = parsePcbGraphicNode(gr, 'gr_rect', 'Edge.Cuts');
    if (!g) return;
    const [[x1, y1], [x2, y2]] = g.pointsMm;
    if (g.layer === 'Edge.Cuts') {
      edgeSegments.push(
        [[x1, y1], [x2, y1]],
        [[x2, y1], [x2, y2]],
        [[x2, y2], [x1, y2]],
        [[x1, y2], [x1, y1]],
      );
    } else {
      boardGraphics.push(g);
      rects.push({
        id: `grrect-${idx}`,
        xMm: Math.min(x1, x2),
        yMm: Math.min(y1, y2),
        widthMm: Math.abs(x2 - x1),
        heightMm: Math.abs(y2 - y1),
        layer: g.layer,
        widthStrokeMm: g.widthMm,
        fill: g.fill,
      });
    }
  });

  childLists(ast, 'gr_arc').forEach((ga, idx) => {
    const g = parsePcbGraphicNode(ga, 'gr_arc', 'Dwgs.User');
    if (!g || g.pointsMm.length < 3) return;
    const polyPts = tessellateArc(
      g.pointsMm[0][0],
      g.pointsMm[0][1],
      g.pointsMm[1][0],
      g.pointsMm[1][1],
      g.pointsMm[2][0],
      g.pointsMm[2][1],
    );
    if (g.layer === 'Edge.Cuts') {
      for (let i = 0; i < polyPts.length - 1; i++) {
        edgeSegments.push([polyPts[i], polyPts[i + 1]]);
      }
    } else {
      boardGraphics.push(g);
      lines.push({
        id: `grarc-${idx}`,
        pointsMm: polyPts,
        layer: g.layer,
        widthMm: g.widthMm,
        kind: 'graphic',
      });
    }
  });

  childLists(ast, 'gr_circle').forEach((gc, idx) => {
    const g = parsePcbGraphicNode(gc, 'gr_circle', 'Dwgs.User');
    if (!g || g.pointsMm.length < 2) return;
    const [cx, cy] = g.pointsMm[0];
    const [ex, ey] = g.pointsMm[1];
    if (g.layer === 'Edge.Cuts') {
      const polyPts = tessellateCircle(cx, cy, ex, ey);
      if (edgeSegments.length === 0 && !directOutline) {
        directOutline = polyPts;
      } else {
        for (let i = 0; i < polyPts.length - 1; i++) {
          edgeSegments.push([polyPts[i], polyPts[i + 1]]);
        }
      }
    } else {
      boardGraphics.push(g);
      circles.push({
        id: `grcircle-${idx}`,
        xMm: cx,
        yMm: cy,
        radiusMm: Math.hypot(ex - cx, ey - cy),
        layer: g.layer,
        widthMm: g.widthMm,
        stroke: '#e3c78a',
      });
    }
  });

  childLists(ast, 'gr_poly').forEach((gp, idx) => {
    const g = parsePcbGraphicNode(gp, 'gr_poly', 'Dwgs.User');
    if (!g || g.pointsMm.length < 2) return;
    if (g.layer === 'Edge.Cuts') {
      const pts = g.pointsMm;
      if (edgeSegments.length === 0 && !directOutline && pts.length >= 3) {
        directOutline = [...pts, pts[0]];
      } else {
        for (let i = 0; i < pts.length; i++) {
          edgeSegments.push([pts[i], pts[(i + 1) % pts.length]]);
        }
      }
    } else {
      boardGraphics.push(g);
      lines.push({
        id: `grpoly-${idx}`,
        pointsMm: [...g.pointsMm, g.pointsMm[0]],
        layer: g.layer,
        widthMm: g.widthMm,
        kind: 'graphic',
      });
    }
  });

  childLists(ast, 'gr_text').forEach((gt, idx) => {
    const text = atomVal(gt.items[1]) ?? '';
    const at = parseAt(gt);
    const layerNode = findChildList(gt, 'layer');
    if (text) {
      labels.push({
        id: `grtext-${idx}`,
        text,
        xMm: at.x,
        yMm: at.y,
        angle: at.angle,
        kind: 'text',
        layer: layerNode ? (atomVal(layerNode.items[1]) ?? 'F.SilkS') : 'F.SilkS',
      });
    }
  });

  // Zones (supports KiCad 6-8 net_name and KiCad 9-10 inline net + layer/layers)
  childLists(ast, 'zone').forEach((z, idx) => {
    const netNameNode = findChildList(z, 'net_name');
    const netNode = findChildList(z, 'net');
    const layerNode = findChildList(z, 'layer');
    const layersNode = findChildList(z, 'layers');
    const polyNode = findChildList(z, 'polygon') ?? findChildList(z, 'filled_polygon');
    const pts = polyNode ? parsePts(polyNode) : [];
    const netName =
      (netNameNode ? (atomVal(netNameNode.items[1]) ?? '') : '') ||
      resolveNetNodeName(netNode, netIdToName) ||
      '';
    if (netName) allNetNames.add(netName);
    const layer =
      (layerNode ? atomVal(layerNode.items[1]) : null) ??
      (layersNode ? atomVal(layersNode.items[1]) : null) ??
      'F.Cu';
    if (pts.length >= 3) {
      zones.push({
        id: `zone-${idx}`,
        netName,
        layer,
        pointsMm: pts,
      });
    }
  });

  // Embedded files (top-level data payloads)
  for (const ef of childLists(ast, 'embedded_files')) {
    for (const f of childLists(ef, 'file')) {
      const name = atomVal(findChildList(f, 'name')?.items[1]) ?? '';
      const type = atomVal(findChildList(f, 'type')?.items[1]) ?? 'model';
      const dataNode = findChildList(f, 'data');
      const dataRaw = dataNode
        ? dataNode.items
            .slice(1)
            .map((it) => atomVal(it) ?? '')
            .filter(Boolean)
            .join('\n')
        : '';
      if (name) {
        embeddedFiles.push({ name, type, dataRaw });
      }
    }
  }

  // Chain Edge.Cuts segments into a polygon outline if possible, else keep as lines
  let boardOutlineMm: Array<[number, number]> | null = directOutline;
  if (edgeSegments.length >= 3) {
    const outline: Array<[number, number]> = [edgeSegments[0][0], edgeSegments[0][1]];
    const remaining = edgeSegments.slice(1);
    const closeEnough = (a: [number, number], b: [number, number]) =>
      Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.02;
    let progress = true;
    while (remaining.length > 0 && progress) {
      progress = false;
      const tail = outline[outline.length - 1];
      for (let i = 0; i < remaining.length; i++) {
        const [p1, p2] = remaining[i];
        if (closeEnough(tail, p1)) {
          outline.push(p2);
          remaining.splice(i, 1);
          progress = true;
          break;
        }
        if (closeEnough(tail, p2)) {
          outline.push(p1);
          remaining.splice(i, 1);
          progress = true;
          break;
        }
      }
    }
    if (remaining.length === 0 && outline.length >= 4) {
      boardOutlineMm = outline;
    } else {
      edgeSegments.forEach(([p1, p2], idx) => {
        lines.push({
          id: `edge-${idx}`,
          pointsMm: [p1, p2],
          layer: 'Edge.Cuts',
          widthMm: 0.15,
          kind: 'graphic',
        });
      });
    }
  }

  const hasInlineGeometry =
    fpNodes.length > 0 ||
    lines.length > 0 ||
    items.length > 0 ||
    zones.length > 0 ||
    boardOutlineMm !== null;

  return {
    model: {
      items,
      lines,
      labels,
      circles,
      rects,
      zones,
      boardOutlineMm,
      boardGraphics,
      embeddedFiles,
      meta,
    },
    hasInlineGeometry,
    demoTag,
    netNames: [...allNetNames].filter(Boolean),
  };
}

export function parseSymbolLibAst(ast: SExprList): {
  model: SceneModel;
  hasInlineGeometry: boolean;
  demoTag: string | null;
} {
  const demoNode = findChildList(ast, 'workbench_demo');
  const demoTag = demoNode ? (atomVal(demoNode.items[1]) ?? null) : null;
  const items: SceneItem[] = [];
  const lines: SceneLine[] = [];
  const rects: SceneRect[] = [];
  const circles: SceneCircle[] = [];

  const symNodes = childLists(ast, 'symbol');
  const firstSym = symNodes[0];
  if (firstSym) {
    const symName = atomVal(firstSym.items[1]) ?? 'Symbol';
    const props = parsePropertiesMap(firstSym);
    const ref = props['Reference'] ?? 'U';
    const value = props['Value'] ?? symName;
    const pins: ScenePin[] = [];

    const collectUnit = (unitNode: SExprList) => {
      for (const rectNode of childLists(unitNode, 'rectangle')) {
        const s = findChildList(rectNode, 'start');
        const e = findChildList(rectNode, 'end');
        if (s && e) {
          const x1 = numVal(s.items[1]);
          const y1 = -numVal(s.items[2]);
          const x2 = numVal(e.items[1]);
          const y2 = -numVal(e.items[2]);
          rects.push({
            id: `sym-rect-${rects.length}`,
            xMm: Math.min(x1, x2),
            yMm: Math.min(y1, y2),
            widthMm: Math.abs(x2 - x1),
            heightMm: Math.abs(y2 - y1),
            layer: '',
            widthStrokeMm: 0.25,
            fill: true,
          });
        }
      }
      for (const polyNode of childLists(unitNode, 'polyline')) {
        const pts = parsePts(polyNode).map(([px, py]): [number, number] => [px, -py]);
        if (pts.length >= 2) {
          lines.push({
            id: `sym-poly-${lines.length}`,
            pointsMm: pts,
            layer: null,
            widthMm: 0.25,
            kind: 'graphic',
          });
        }
      }
      for (const circNode of childLists(unitNode, 'circle')) {
        const c = findChildList(circNode, 'center');
        const r = findChildList(circNode, 'radius');
        if (c && r) {
          circles.push({
            id: `sym-circ-${circles.length}`,
            xMm: numVal(c.items[1]),
            yMm: -numVal(c.items[2]),
            radiusMm: numVal(r.items[1], 1),
            layer: '',
            widthMm: 0.25,
          });
        }
      }
      for (const pinNode of childLists(unitNode, 'pin')) {
        const eType = atomVal(pinNode.items[1]) ?? 'passive';
        const pat = parseAt(pinNode);
        const lenNode = findChildList(pinNode, 'length');
        const nameNode = findChildList(pinNode, 'name');
        const numNode = findChildList(pinNode, 'number');
        const pName = nameNode ? (atomVal(nameNode.items[1]) ?? '') : '';
        const pNum = numNode ? (atomVal(numNode.items[1]) ?? String(pins.length + 1)) : String(pins.length + 1);
        const pLen = lenNode ? numVal(lenNode.items[1], 2.54) : 2.54;
        const pinObj: ScenePin = {
          number: pNum,
          name: pName,
          electricalType: eType,
          xMm: pat.x,
          yMm: -pat.y,
          angle: pat.angle,
          lengthMm: pLen,
        };
        pins.push(pinObj);
        items.push({
          id: `pin-${pNum}-${pins.length}`,
          uuid: `pin-${pNum}-${pins.length}`,
          shape: 'pin',
          kind: 'Pin',
          ref: pNum,
          value: pName || eType,
          xMm: pinObj.xMm,
          yMm: pinObj.yMm,
          angle: pinObj.angle,
          layer: '',
          widthMm: 3.5,
          heightMm: 1.2,
          electricalType: eType,
        });
      }
    };

    collectUnit(firstSym);
    for (const sub of childLists(firstSym, 'symbol')) {
      collectUnit(sub);
    }

    items.unshift({
      id: `sym-${symName}`,
      uuid: `sym-${symName}`,
      shape: 'symbolBody',
      kind: 'Symbol',
      ref,
      value,
      xMm: 0,
      yMm: 0,
      angle: 0,
      layer: '',
      widthMm: 15.6,
      heightMm: 16.6,
      libraryId: symName,
      datasheet: props['Datasheet'] ?? '',
      description: props['Description'] ?? '',
      pins,
    });
  }

  return {
    model: {
      items,
      lines,
      labels: [],
      circles,
      rects,
      zones: [],
      boardOutlineMm: null,
      meta: {
        title: items[0]?.value ?? '',
        revision: '',
        date: '',
        company: '',
        paper: 'A4',
        boardThicknessMm: 1.6,
        rootUuid: '',
      },
    },
    hasInlineGeometry: items.length > 0 || lines.length > 0 || rects.length > 0,
    demoTag,
  };
}

export function parseFootprintModAst(ast: SExprList): {
  model: SceneModel;
  hasInlineGeometry: boolean;
  demoTag: string | null;
} {
  const fpName = atomVal(ast.items[1]) ?? 'Footprint';
  const demoNode = findChildList(ast, 'workbench_demo');
  const demoTag = demoNode ? (atomVal(demoNode.items[1]) ?? null) : null;
  const props = parsePropertiesMap(ast);
  const descrNode = findChildList(ast, 'descr');
  const layerNode = findChildList(ast, 'layer');
  const defaultLayer = layerNode ? (atomVal(layerNode.items[1]) ?? 'F.Cu') : 'F.Cu';

  const items: SceneItem[] = [];
  const lines: SceneLine[] = [];
  const labels: SceneLabel[] = [];
  const rects: SceneRect[] = [];
  const circles: SceneCircle[] = [];

  childLists(ast, 'pad').forEach((pad, idx) => {
    const pNum = atomVal(pad.items[1]) ?? String(idx + 1);
    const pType = atomVal(pad.items[2]) ?? 'smd';
    const pShape = atomVal(pad.items[3]) ?? 'rect';
    const pat = parseAt(pad);
    const sizeNode = findChildList(pad, 'size');
    const drillNode = findChildList(pad, 'drill');
    const layersNode = findChildList(pad, 'layers');
    const uuidNode = findChildList(pad, 'uuid');
    const padLayers = layersNode ? layersNode.items.slice(1).map((x) => atomVal(x) ?? '').filter(Boolean) : [defaultLayer];
    const w = sizeNode ? numVal(sizeNode.items[1], 1.5) : 1.5;
    const h = sizeNode ? numVal(sizeNode.items[2], 0.8) : 0.8;
    const drill = drillNode ? numVal(drillNode.items[1], 0) : 0;
    const id = uuidNode ? (atomVal(uuidNode.items[1]) ?? `pad-${idx}`) : `pad-${idx}`;

    items.push({
      id,
      uuid: id,
      shape: 'pad',
      kind: 'Pad',
      ref: pNum,
      value: pType.toUpperCase(),
      xMm: pat.x,
      yMm: pat.y,
      angle: pat.angle,
      layer: padLayers[0] ?? 'F.Cu',
      widthMm: w,
      heightMm: h,
      drillMm: drill,
      pads: [
        {
          number: pNum,
          padType: pType,
          shape: pShape,
          xMm: 0,
          yMm: 0,
          angle: 0,
          widthMm: w,
          heightMm: h,
          drillMm: drill,
          layers: padLayers,
        },
      ],
    });
  });

  childLists(ast, 'fp_line').forEach((fl, idx) => {
    const s = findChildList(fl, 'start');
    const e = findChildList(fl, 'end');
    const lNode = findChildList(fl, 'layer');
    const strokeNode = findChildList(fl, 'stroke');
    const wNode = (strokeNode ? findChildList(strokeNode, 'width') : undefined) ?? findChildList(fl, 'width');
    const layer = lNode ? (atomVal(lNode.items[1]) ?? 'F.SilkS') : 'F.SilkS';
    if (s && e) {
      lines.push({
        id: `fpline-${idx}`,
        pointsMm: [
          [numVal(s.items[1]), numVal(s.items[2])],
          [numVal(e.items[1]), numVal(e.items[2])],
        ],
        layer,
        widthMm: wNode ? numVal(wNode.items[1], 0.12) : 0.12,
        dashed: layer === 'F.CrtYd',
        kind: 'graphic',
      });
    }
  });

  childLists(ast, 'fp_rect').forEach((fr, idx) => {
    const s = findChildList(fr, 'start');
    const e = findChildList(fr, 'end');
    const lNode = findChildList(fr, 'layer');
    const layer = lNode ? (atomVal(lNode.items[1]) ?? 'F.SilkS') : 'F.SilkS';
    if (s && e) {
      const x1 = numVal(s.items[1]);
      const y1 = numVal(s.items[2]);
      const x2 = numVal(e.items[1]);
      const y2 = numVal(e.items[2]);
      rects.push({
        id: `fprect-${idx}`,
        xMm: Math.min(x1, x2),
        yMm: Math.min(y1, y2),
        widthMm: Math.abs(x2 - x1),
        heightMm: Math.abs(y2 - y1),
        layer,
        widthStrokeMm: 0.12,
      });
    }
  });

  childLists(ast, 'fp_circle').forEach((fc, idx) => {
    const c = findChildList(fc, 'center');
    const e = findChildList(fc, 'end');
    const lNode = findChildList(fc, 'layer');
    if (c && e) {
      const cx = numVal(c.items[1]);
      const cy = numVal(c.items[2]);
      const r = Math.hypot(numVal(e.items[1]) - cx, numVal(e.items[2]) - cy);
      circles.push({
        id: `fpcirc-${idx}`,
        xMm: cx,
        yMm: cy,
        radiusMm: r,
        layer: lNode ? (atomVal(lNode.items[1]) ?? 'F.SilkS') : 'F.SilkS',
        widthMm: 0.12,
      });
    }
  });

  if (props['Reference'] || props['Value']) {
    if (props['Reference']) {
      labels.push({
        id: 'fp-ref',
        text: props['Reference'],
        xMm: 0,
        yMm: -10,
        angle: 0,
        kind: 'text',
        layer: 'F.SilkS',
      });
    }
    if (props['Value']) {
      labels.push({
        id: 'fp-val',
        text: props['Value'],
        xMm: 0,
        yMm: 10,
        angle: 0,
        kind: 'text',
        layer: 'F.Fab',
      });
    }
  }

  return {
    model: {
      items,
      lines,
      labels,
      circles,
      rects,
      zones: [],
      boardOutlineMm: null,
      meta: {
        title: fpName,
        revision: '',
        date: '',
        company: '',
        paper: 'A4',
        boardThicknessMm: 1.6,
        rootUuid: '',
      },
    },
    hasInlineGeometry: items.length > 0 || lines.length > 0 || rects.length > 0 || circles.length > 0,
    demoTag,
  };
}

// ============================================================================
// Built-in Demo Scenes (Atlas Control & Complex Hierarchy)
// Coordinates converted from 0.1 mm prototype units to millimeters.
// ============================================================================

const item = (
  id: string,
  shape: SceneItemShape,
  kind: string,
  ref: string,
  value: string,
  rawX: number,
  rawY: number,
  angle = 0,
  extra: Partial<SceneItem> = {},
): SceneItem => {
  const [w, h] = shapeDefaultSizeMm(shape);
  return {
    id,
    uuid: id,
    shape,
    kind,
    ref,
    value,
    xMm: Number((rawX / 10).toFixed(3)),
    yMm: Number((rawY / 10).toFixed(3)),
    angle,
    layer: shape === 'pad' || shape === 'via' || ['qfp', 'ic', 'soic', 'res', 'cap', 'led', 'usb', 'header', 'strip', 'xtal', 'diodeSot', 'diodeTab'].includes(shape) ? 'F.Cu' : '',
    widthMm: w,
    heightMm: h,
    ...extra,
  };
};

export function createAtlasBoardScene(): { model: SceneModel; nets: NetItem[] } {
  const items: SceneItem[] = [
    item('mcu', 'qfp', 'Microcontroller', 'U1', 'STM32F072CBT6', 286, 157, 0, { footprint: 'Package_QFP:LQFP-48_7x7mm_P0.5mm' }),
    item('ldo', 'ic', 'Regulator', 'U2', 'AP2112K-3.3', 128, 118, 0, { footprint: 'Package_TO_SOT_SMD:SOT-23-5' }),
    item('usb', 'usb', 'Connector', 'J1', 'USB-C', 19, 144, 0, { footprint: 'Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12' }),
    item('swd', 'header', 'Connector', 'J2', 'SWD · 2×5', 477, 149, 0, { footprint: 'Connector_PinHeader_1.27mm:PinHeader_2x05_P1.27mm_Vertical' }),
    item('gpio', 'strip', 'Connector', 'J3', 'GPIO · 1×8', 289, 32, 0, { footprint: 'Connector_PinHeader_2.54mm:PinHeader_1x08_P2.54mm_Vertical' }),
    item('xtal', 'xtal', 'Crystal', 'Y1', '8 MHz', 211, 244, 0, { footprint: 'Crystal:Crystal_SMD_3215-2Pin_3.2x1.5mm' }),
    item('r1', 'res', 'Resistor', 'R1', '10 kΩ', 104, 77, 0, { footprint: 'Atlas_Passives:R_10K_0603' }),
    item('r2', 'res', 'Resistor', 'R2', '5.1 kΩ', 78, 196, 0, { footprint: 'Resistor_SMD:R_0603_1608Metric' }),
    item('c1', 'cap', 'Capacitor', 'C1', '1 µF', 159, 92, 0, { footprint: 'Capacitor_SMD:C_0603_1608Metric' }),
    item('c2', 'cap', 'Capacitor', 'C2', '1 µF', 161, 146, 0, { footprint: 'Capacitor_SMD:C_0603_1608Metric' }),
    item('c3', 'cap', 'Capacitor', 'C3', '100 nF', 240, 104, 0, { footprint: 'Capacitor_SMD:C_0603_1608Metric' }),
    item('c4', 'cap', 'Capacitor', 'C4', '100 nF', 346, 102, 0, { footprint: 'Capacitor_SMD:C_0603_1608Metric' }),
    item('r3', 'res', 'Resistor', 'R3', '22 Ω', 374, 153, 0, { footprint: 'Resistor_SMD:R_0603_1608Metric' }),
    item('r4', 'res', 'Resistor', 'R4', '22 Ω', 374, 179, 0, { footprint: 'Resistor_SMD:R_0603_1608Metric' }),
    item('c5', 'cap', 'Capacitor', 'C5', '18 pF', 174, 239, 90, { footprint: 'Capacitor_SMD:C_0603_1608Metric' }),
    item('c6', 'cap', 'Capacitor', 'C6', '18 pF', 244, 242, 90, { footprint: 'Capacitor_SMD:C_0603_1608Metric' }),
    item('led', 'led', 'LED', 'D1', 'STATUS', 431, 62, 0, { footprint: 'LED_SMD:LED_0603_1608Metric' }),
    item('r5', 'res', 'Resistor', 'R5', '1 kΩ', 399, 62, 0, { footprint: 'Resistor_SMD:R_0603_1608Metric' }),
    item('flash', 'soic', 'Memory IC', 'U3', 'W25Q32', 385, 231, 0, { footprint: 'Package_SO:SOIC-8_5.23x5.23mm_P1.27mm' }),
    item('c7', 'cap', 'Capacitor', 'C7', '100 nF', 431, 231, 0, { footprint: 'Capacitor_SMD:C_0603_1608Metric' }),
  ];

  const lines: SceneLine[] = [];
  const addTrace = (pts: Array<[number, number]>, layer: string, widthRaw = 1.75, netName = '+3V3') => {
    lines.push({
      id: `track-${lines.length}`,
      pointsMm: pts.map(([x, y]) => [x / 10, y / 10]),
      layer,
      widthMm: widthRaw / 10,
      netName,
      kind: 'track',
    });
  };

  for (let i = 0; i < 8; i++) {
    const pins = [0, 1, 3, 4, 6, 7, 9, 11];
    const pin = pins[i];
    const x = 253 + 6 * pin;
    const headerX = 219 + 20 * i;
    addTrace(
      [[headerX, 32], [headerX, 56], [x, 56 + Math.abs(x - headerX)], [x, 112]],
      i % 3 === 0 ? 'B.Cu' : 'F.Cu',
      1.75,
      i === 0 ? 'GND' : '+3V3',
    );
  }
  for (let i = 0; i < 5; i++) {
    const y = 124 + 12 * i;
    const endY = 113 + 18 * i;
    const turn = 405 + i * 3;
    addTrace([[331, y], [turn, y], [turn + Math.abs(endY - y), endY], [468, endY]], i % 3 === 1 ? 'B.Cu' : 'F.Cu', 1.75, '+3V3');
  }
  addTrace([[27, 121], [64, 121], [78, 107], [98, 107], [105, 114], [118, 114]], 'F.Cu', 3.0, 'VBUS');
  addTrace([[25, 130], [73, 130], [86, 143], [122, 143], [134, 131]], 'F.Cu', 2.6, 'GND');
  addTrace([[137, 105], [150, 92], [159, 92], [178, 92], [193, 107], [218, 107], [226, 115], [242, 115]], 'F.Cu', 1.8, '+3V3');
  addTrace([[138, 130], [154, 146], [169, 146], [187, 128], [222, 128], [236, 142]], 'F.Cu', 1.8, 'GND');
  addTrace([[437, 62], [455, 62], [460, 67], [489, 67], [501, 79], [501, 142], [486, 157]], 'F.Cu', 1.75, '+3V3');
  addTrace([[391, 62], [377, 62], [363, 76], [347, 76], [334, 89], [317, 89], [308, 98], [308, 112]], 'B.Cu', 1.75, 'GND');

  const viaCoords: Array<[number, number]> = [
    [15.4, 6.7], [18.0, 11.3], [19.8, 13.5], [24.5, 8.7], [32.3, 8.2], [35.0, 20.2], [41.6, 19.9],
  ];
  viaCoords.forEach(([vx, vy], idx) => {
    items.push({
      id: `via-${idx}`,
      uuid: `via-${idx}`,
      shape: 'via',
      kind: 'Via',
      ref: `V${idx + 1}`,
      value: '0.6 / 0.3 mm',
      xMm: vx,
      yMm: vy,
      angle: 0,
      layer: 'F.Cu',
      widthMm: 0.6,
      heightMm: 0.6,
      drillMm: 0.3,
      netName: idx % 2 === 0 ? '+3V3' : 'GND',
    });
  });

  const boardOutlineMm: Array<[number, number]> = [
    [1.5, 0], [40.3, 0], [41.5, 1.2], [51.6, 1.2], [54.0, 3.6],
    [54.0, 30.1], [52.1, 32.0], [2.0, 32.0], [0, 30.0], [0, 1.8], [1.5, 0],
  ];

  const labels: SceneLabel[] = [
    { id: 'silk-atlas', text: 'ATLAS', xMm: 4.1, yMm: 24.5, angle: 0, kind: 'text', layer: 'F.SilkS', fontSizeMm: 2.5 },
    { id: 'silk-rev', text: 'CONTROL / REV B', xMm: 4.3, yMm: 26.8, angle: 0, kind: 'text', layer: 'F.SilkS', fontSizeMm: 0.87 },
    { id: 'silk-swd', text: 'SWD', xMm: 46.6, yMm: 8.4, angle: 0, kind: 'text', layer: 'F.SilkS', fontSizeMm: 0.83 },
    { id: 'silk-usb', text: 'USB', xMm: 1.1, yMm: 19.6, angle: 0, kind: 'text', layer: 'F.SilkS', fontSizeMm: 0.75 },
  ];

  const circles: SceneCircle[] = [
    [2.2, 2.3], [51.0, 3.9], [2.3, 29.3], [51.0, 29.1],
  ].map(([cx, cy], idx) => ({
    id: `mh-${idx}`,
    xMm: cx,
    yMm: cy,
    radiusMm: 0.84,
    layer: 'F.Cu',
    widthMm: 0.32,
    fill: '#10171a',
    stroke: '#c3aa74',
  }));

  const nets: NetItem[] = [
    {
      name: '+3V3',
      netClass: 'Power',
      trackLengthMm: 28.4,
      viaCount: 2,
      padCount: 4,
      pins: [
        { sheetPath: 'power.kicad_sch', sheetName: 'power.kicad_sch', itemId: 'reg', ref: 'U2', pinNumber: '5', signal: 'VOUT' },
        { sheetPath: 'power.kicad_sch', sheetName: 'power.kicad_sch', itemId: 'cout', ref: 'C2', pinNumber: '1' },
        { sheetPath: 'power.kicad_sch', sheetName: 'power.kicad_sch', itemId: 'res', ref: 'R5', pinNumber: '1' },
        { sheetPath: 'control.kicad_sch', sheetName: 'control.kicad_sch', itemId: 'control', ref: 'U1', pinNumber: '24', signal: 'VDD' },
      ],
    },
    {
      name: 'GND',
      netClass: 'Power',
      trackLengthMm: 46.8,
      viaCount: 5,
      padCount: 4,
      pins: [
        { sheetPath: 'power.kicad_sch', sheetName: 'power.kicad_sch', itemId: 'reg', ref: 'U2', pinNumber: '2', signal: 'GND' },
        { sheetPath: 'power.kicad_sch', sheetName: 'power.kicad_sch', itemId: 'cin', ref: 'C1', pinNumber: '2' },
        { sheetPath: 'power.kicad_sch', sheetName: 'power.kicad_sch', itemId: 'cout', ref: 'C2', pinNumber: '2' },
        { sheetPath: 'control.kicad_sch', sheetName: 'control.kicad_sch', itemId: 'control', ref: 'U1', pinNumber: '23', signal: 'VSS' },
      ],
    },
    {
      name: 'VBUS',
      netClass: 'Power',
      trackLengthMm: 11.4,
      viaCount: 0,
      padCount: 2,
      pins: [
        { sheetPath: 'power.kicad_sch', sheetName: 'power.kicad_sch', itemId: 'jack', ref: 'J1', pinNumber: 'A4', signal: 'VBUS' },
        { sheetPath: 'power.kicad_sch', sheetName: 'power.kicad_sch', itemId: 'reg', ref: 'U2', pinNumber: '1', signal: 'VIN' },
      ],
    },
  ];

  return {
    model: {
      items,
      lines,
      labels,
      circles,
      rects: [],
      zones: [],
      boardOutlineMm,
      meta: {
        title: 'Atlas Control',
        revision: 'B',
        date: '2026-01-15',
        company: 'Atlas',
        paper: 'A4',
        boardThicknessMm: 1.6,
        rootUuid: 'atlas-board',
      },
    },
    nets,
  };
}

export function createAtlasPowerScene(): SceneModel {
  const items: SceneItem[] = [
    item('reg', 'regulator', 'Regulator', 'U2', 'AP2112K-3.3', 266, 145, 0, { footprint: 'Package_TO_SOT_SMD:SOT-23-5', libraryId: 'Regulator_Linear:AP2112K-3.3' }),
    item('jack', 'terminal', 'Connector', 'J1', 'USB-C', 65, 145, 0, { footprint: 'Connector_USB:USB_C_Receptacle', libraryId: 'Connector:USB_C_Receptacle' }),
    item('cin', 'schCap', 'Capacitor', 'C1', '1 µF', 153, 199, 0, { footprint: 'Capacitor_SMD:C_0603_1608Metric', libraryId: 'Device:C' }),
    item('cout', 'schCap', 'Capacitor', 'C2', '1 µF', 385, 199, 0, { footprint: 'Capacitor_SMD:C_0603_1608Metric', libraryId: 'Device:C' }),
    item('res', 'schRes', 'Resistor', 'R5', '1 kΩ', 467, 170, 0, { footprint: 'Resistor_SMD:R_0603_1608Metric', libraryId: 'Device:R' }),
    item('led', 'schLed', 'LED', 'D1', 'STATUS', 467, 222, 0, { footprint: 'LED_SMD:LED_0603_1608Metric', libraryId: 'Device:LED' }),
  ];

  const rawWires: Array<Array<[number, number]>> = [
    [[87, 133], [224, 133]],
    [[87, 156], [112, 156], [112, 252], [467, 252], [467, 237]],
    [[153, 133], [153, 186]],
    [[153, 212], [153, 252]],
    [[269, 178], [269, 252]],
    [[199, 133], [199, 157], [224, 157]],
    [[308, 133], [467, 133], [467, 150]],
    [[385, 133], [385, 186]],
    [[385, 212], [385, 252]],
    [[467, 190], [467, 206]],
  ];

  return {
    items,
    lines: rawWires.map((pts, idx) => ({
      id: `pw-${idx}`,
      pointsMm: pts.map(([x, y]) => [x / 10, y / 10]),
      layer: null,
      widthMm: 0.16,
      kind: 'wire',
    })),
    labels: [
      { id: 'lbl-vbus', text: 'VBUS', xMm: 11.3, yMm: 12.3, angle: 0, kind: 'global' },
      { id: 'lbl-3v3', text: '+3V3', xMm: 42.3, yMm: 12.2, angle: 0, kind: 'global' },
      { id: 'lbl-gnd', text: 'GND', xMm: 26.9, yMm: 25.8, angle: 0, kind: 'local' },
    ],
    circles: [[15.3, 13.3], [19.9, 13.3], [15.3, 25.2], [26.9, 25.2], [38.5, 13.3], [38.5, 25.2]].map(([x, y], idx) => ({
      id: `j-${idx}`,
      xMm: x,
      yMm: y,
      radiusMm: 0.27,
      layer: '',
      widthMm: 0,
      fill: '#84cb9d',
    })),
    rects: [],
    zones: [],
    boardOutlineMm: null,
    meta: {
      title: 'Atlas Control — Power',
      revision: 'B',
      date: '2026-01-15',
      company: 'Atlas',
      paper: 'A4',
      boardThicknessMm: 1.6,
      rootUuid: 'atlas-power',
    },
  };
}

export function createAtlasControlScene(): SceneModel {
  const items: SceneItem[] = [
    item('control', 'symbolBody', 'Microcontroller', 'U1', 'STM32F072CBT6', 264, 152, 0, { footprint: 'Package_QFP:LQFP-48_7x7mm_P0.5mm', libraryId: 'MCU_ST_STM32F0:STM32F072CBTx' }),
    item('crystal', 'schCrystal', 'Crystal', 'Y1', '8 MHz', 91, 157, 0, { footprint: 'Crystal:Crystal_SMD_3215-2Pin_3.2x1.5mm', libraryId: 'Device:Crystal' }),
    item('load', 'schRes', 'Resistor', 'R1', '10 kΩ', 454, 177, 0, { footprint: 'Atlas_Passives:R_10K_0603', libraryId: 'Device:R' }),
  ];

  const rawWires: Array<Array<[number, number]>> = [
    [[111, 157], [136, 157], [136, 138], [186, 138]],
    [[342, 138], [454, 138], [454, 156]],
    [[454, 198], [454, 237]],
  ];

  return {
    items,
    lines: rawWires.map((pts, idx) => ({
      id: `cw-${idx}`,
      pointsMm: pts.map(([x, y]) => [x / 10, y / 10]),
      layer: null,
      widthMm: 0.16,
      kind: 'wire',
    })),
    labels: [
      { id: 'lbl-3v3-c', text: '+3V3', xMm: 26.4, yMm: 7.2, angle: 0, kind: 'global' },
      { id: 'lbl-gnd-c', text: 'GND', xMm: 45.4, yMm: 24.5, angle: 0, kind: 'local' },
    ],
    circles: [],
    rects: [],
    zones: [],
    boardOutlineMm: null,
    meta: {
      title: 'Atlas Control — MCU',
      revision: 'B',
      date: '2026-01-15',
      company: 'Atlas',
      paper: 'A4',
      boardThicknessMm: 1.6,
      rootUuid: 'atlas-control',
    },
  };
}

export function createAtlasSymbolScene(): SceneModel {
  const left = ['VDD', 'NRST', 'OSC_IN', 'OSC_OUT', 'PA0', 'PA1', 'VSS'];
  const right = ['PB0', 'PB1', 'PA9', 'PA10', 'SWDIO', 'SWCLK', 'VSSA'];
  const pins: ScenePin[] = [];
  const items: SceneItem[] = [];

  for (let i = 0; i < 7; i++) {
    const yMm = (153 - 51 + i * 17) / 10;
    pins.push({
      number: String(i + 1),
      name: left[i],
      electricalType: i === 0 ? 'power_in' : i === 6 ? 'power_in' : 'bidirectional',
      xMm: 27 - 7.8,
      yMm,
      angle: 0,
      lengthMm: 2.2,
    });
    pins.push({
      number: String(48 - i),
      name: right[i],
      electricalType: i === 6 ? 'power_in' : 'bidirectional',
      xMm: 27 + 7.8,
      yMm,
      angle: 180,
      lengthMm: 2.2,
    });
  }

  items.push(
    item('sym', 'symbolBody', 'Symbol', 'U', 'STM32F072CBT6', 270, 153, 0, {
      libraryId: 'MCU_ST_STM32F0:STM32F072CBTx',
      pins,
    }),
  );

  for (const p of pins) {
    items.push({
      id: `pin-${p.number}`,
      uuid: `pin-${p.number}`,
      shape: 'pin',
      kind: 'Pin',
      ref: p.number,
      value: p.name,
      xMm: p.xMm,
      yMm: p.yMm,
      angle: p.angle,
      layer: '',
      widthMm: 3.5,
      heightMm: 1.2,
      electricalType: p.electricalType,
    });
  }

  return {
    items,
    lines: [],
    labels: [],
    circles: [],
    rects: [],
    zones: [],
    boardOutlineMm: null,
    meta: {
      title: 'STM32F072CBT6',
      revision: '1',
      date: '2026-01-15',
      company: 'Atlas',
      paper: 'A4',
      boardThicknessMm: 1.6,
      rootUuid: 'atlas-sym',
    },
  };
}

export function createAtlasFootprintScene(): SceneModel {
  function padPosition(i: number, side: number): [number, number, number] {
    const along = (i - 5.5) * 6;
    const positions: Array<[number, number, number]> = [
      [-45, along, 0],
      [along, 45, 90],
      [45, -along, 0],
      [-along, -45, 90],
    ];
    return positions[side];
  }

  const items: SceneItem[] = Array.from({ length: 48 }, (_, n) => {
    const [dx, dy, a] = padPosition(n % 12, Math.floor(n / 12));
    return item('p' + n, 'pad', 'Pad', String(n + 1), 'SMD', 270 + dx * 2.45, 155 + dy * 2.45, a, {
      widthMm: 2.4,
      heightMm: 0.85,
    });
  });

  return {
    items,
    lines: [
      {
        id: 'fp-pin1',
        pointsMm: [[17.6, 9.4], [17.6, 6.1], [20.8, 6.1]],
        layer: 'F.SilkS',
        widthMm: 0.25,
        kind: 'graphic',
      },
      {
        id: 'fp-cross-h',
        pointsMm: [[25.8, 15.5], [28.2, 15.5]],
        layer: 'F.Fab',
        widthMm: 0.1,
        kind: 'graphic',
      },
      {
        id: 'fp-cross-v',
        pointsMm: [[27.0, 14.3], [27.0, 16.7]],
        layer: 'F.Fab',
        widthMm: 0.1,
        kind: 'graphic',
      },
    ],
    labels: [
      { id: 'fp-ref', text: 'REF**', xMm: 27.0, yMm: 1.0, angle: 0, kind: 'text', layer: 'F.SilkS' },
      { id: 'fp-val', text: 'LQFP-48', xMm: 27.0, yMm: 30.0, angle: 0, kind: 'text', layer: 'F.SilkS' },
    ],
    circles: [],
    rects: [
      { id: 'fp-silk-box', xMm: 18.0, yMm: 6.5, widthMm: 18.0, heightMm: 18.0, layer: 'F.SilkS', widthStrokeMm: 0.18 },
      { id: 'fp-crtyd-box', xMm: 14.3, yMm: 2.8, widthMm: 25.4, heightMm: 25.4, layer: 'F.CrtYd', widthStrokeMm: 0.1 },
    ],
    zones: [],
    boardOutlineMm: null,
    meta: {
      title: 'LQFP-48',
      revision: '1',
      date: '2026-01-15',
      company: 'Atlas',
      paper: 'A4',
      boardThicknessMm: 1.6,
      rootUuid: 'atlas-fp',
    },
  };
}

export function createComplexHierarchyFallbackScenes(): Record<string, SceneModel> {
  const rootPathV = '/root/ampli_ht_vertical';
  const rootPathH = '/root/ampli_ht_horizontal';

  const root: SceneModel = {
    items: [
      {
        id: 'sh-v',
        uuid: 'ampli_ht_vertical',
        shape: 'sheetBox',
        kind: 'Sheet',
        ref: 'ampli_ht_vertical',
        value: 'ampli_ht.kicad_sch',
        xMm: 10,
        yMm: 14,
        angle: 0,
        layer: '',
        widthMm: 12,
        heightMm: 8,
        sheetTargetFile: 'ampli_ht.kicad_sch',
        sheetTargetInstancePath: rootPathV,
      },
      {
        id: 'sh-h',
        uuid: 'ampli_ht_horizontal',
        shape: 'sheetBox',
        kind: 'Sheet',
        ref: 'ampli_ht_horizontal',
        value: 'ampli_ht.kicad_sch',
        xMm: 30,
        yMm: 14,
        angle: 0,
        layer: '',
        widthMm: 12,
        heightMm: 8,
        sheetTargetFile: 'ampli_ht.kicad_sch',
        sheetTargetInstancePath: rootPathH,
      },
    ],
    lines: [
      { id: 'ch-w1', pointsMm: [[16, 14], [24, 14]], layer: null, widthMm: 0.16, kind: 'wire' },
    ],
    labels: [
      { id: 'ch-l1', text: 'V_OUT', xMm: 20, yMm: 13.5, angle: 0, kind: 'global' },
    ],
    circles: [],
    rects: [],
    zones: [],
    boardOutlineMm: null,
    meta: {
      title: 'Complex Hierarchy',
      revision: '1',
      date: '2017-01-15',
      company: 'KiCad',
      paper: 'A4',
      boardThicknessMm: 1.6,
      rootUuid: 'root',
    },
  };

  const ampli: SceneModel = {
    items: [
      {
        id: 'ampli-r1',
        uuid: 'ampli-r1',
        shape: 'schRes',
        kind: 'Resistor',
        ref: 'R201',
        value: '10k',
        xMm: 14,
        yMm: 14,
        angle: 0,
        layer: '',
        widthMm: 2.2,
        heightMm: 4.2,
        footprint: 'Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal',
        libraryId: 'Device:R',
        instanceRefs: {
          [rootPathV]: 'R201',
          [rootPathH]: 'R301',
        },
      },
      {
        id: 'ampli-q1',
        uuid: 'ampli-q1',
        shape: 'symbolBody',
        kind: 'Transistor',
        ref: 'Q201',
        value: 'MPSA42',
        xMm: 28,
        yMm: 14,
        angle: 0,
        layer: '',
        widthMm: 15.6,
        heightMm: 16.6,
        footprint: 'Package_TO_SOT_THT:TO-92_HandSolder',
        libraryId: 'Transistor_BJT:MPSA42',
        instanceRefs: {
          [rootPathV]: 'Q201',
          [rootPathH]: 'Q301',
        },
      },
    ],
    lines: [
      { id: 'ampli-w1', pointsMm: [[14, 16.1], [14, 20], [20.2, 20]], layer: null, widthMm: 0.16, kind: 'wire' },
    ],
    labels: [
      { id: 'ampli-lbl', text: '+12V', xMm: 14, yMm: 9, angle: 0, kind: 'global' },
    ],
    circles: [],
    rects: [],
    zones: [],
    boardOutlineMm: null,
    meta: {
      title: 'Amplifier HV',
      revision: '1',
      date: '2017-01-15',
      company: 'KiCad',
      paper: 'A4',
      boardThicknessMm: 1.6,
      rootUuid: 'ampli',
    },
  };

  return { root, ampli };
}

// ============================================================================
// Hierarchy Builder & Instance Reference Resolution
// ============================================================================

export function buildDemoAtlasSheetTree(entryPath: string): {
  roots: SheetTreeNode[];
  sheetFiles: Map<string, string>;
} {
  const sheetFiles = new Map<string, string>();
  const baseName = entryPath.split('/').at(-1) || entryPath;
  if (baseName === 'control.kicad_sch' || baseName === 'power.kicad_sch') {
    const controlNode: SheetTreeNode = {
      instancePath: '/atlas-control',
      parentInstancePath: null,
      sheetUuid: 'atlas-control',
      name: 'control.kicad_sch',
      file: entryPath.endsWith('power.kicad_sch')
        ? entryPath.replace(/power\.kicad_sch$/, 'control.kicad_sch')
        : entryPath,
      page: '1',
      depth: 0,
      children: [],
    };
    const powerPath = entryPath.endsWith('power.kicad_sch')
      ? entryPath
      : entryPath.replace(/control\.kicad_sch$/, 'power.kicad_sch');
    const powerNode: SheetTreeNode = {
      instancePath: '/atlas-control/atlas-power',
      parentInstancePath: '/atlas-control',
      sheetUuid: 'atlas-power',
      name: 'power.kicad_sch',
      file: powerPath,
      page: '2',
      depth: 1,
      children: [],
    };
    controlNode.children.push(powerNode);
    sheetFiles.set('/atlas-control', controlNode.file);
    sheetFiles.set('/atlas-control/atlas-power', powerNode.file);
    return { roots: [controlNode], sheetFiles };
  }
  return {
    roots: [
      {
        instancePath: '/root',
        parentInstancePath: null,
        sheetUuid: 'root',
        name: baseName,
        file: entryPath,
        page: '1',
        depth: 0,
        children: [],
      },
    ],
    sheetFiles: new Map([['/root', entryPath]]),
  };
}

export function resolveSheetHierarchyFromFiles(
  files: ReadonlyMap<string, Uint8Array>,
  entryPath: string,
  projectManifestPath?: string,
): {
  roots: SheetTreeNode[];
  sheetFileByInstancePath: Map<string, string>;
  parsedAstByFile: Map<string, SExprList>;
  parsedSheetsByFile: Map<string, ReturnType<typeof parseSchematicAst>>;
} {
  const parsedAstByFile = new Map<string, SExprList>();
  const parsedSheetsByFile = new Map<string, ReturnType<typeof parseSchematicAst>>();
  const sheetFileByInstancePath = new Map<string, string>();

  // Determine root schematic path from .kicad_pro if available and entryPath is a subsheet, or use entryPath
  let rootSchPath = entryPath;
  if (projectManifestPath && files.has(projectManifestPath)) {
    try {
      const pro = JSON.parse(decodeUtf8(files.get(projectManifestPath)!)) as {
        schematic?: { top_level_sheets?: Array<{ filename?: string }> };
      };
      const dir = projectManifestPath.includes('/')
        ? projectManifestPath.slice(0, projectManifestPath.lastIndexOf('/') + 1)
        : '';
      const stemSch = projectManifestPath.replace(/\.kicad_pro$/i, '.kicad_sch');
      const declaredTop = pro.schematic?.top_level_sheets?.[0]?.filename;
      const candidate = declaredTop ? dir + declaredTop : stemSch;
      if (files.has(candidate)) {
        rootSchPath = candidate;
      } else if (files.has(stemSch)) {
        rootSchPath = stemSch;
      }
    } catch {
      // Ignore invalid .kicad_pro
    }
  }

  // If entryPath is not referenced anywhere under rootSchPath, treat entryPath as root
  const loadSch = (filePath: string): ReturnType<typeof parseSchematicAst> | null => {
    if (parsedSheetsByFile.has(filePath)) return parsedSheetsByFile.get(filePath)!;
    const bytes = files.get(filePath);
    if (!bytes) return null;
    const ast = parseSExpr(decodeUtf8(bytes));
    if (!ast || listTag(ast) !== 'kicad_sch') return null;
    parsedAstByFile.set(filePath, ast);
    const parsed = parseSchematicAst(ast);
    parsedSheetsByFile.set(filePath, parsed);
    return parsed;
  };

  const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');

  const buildNode = (
    filePath: string,
    parentInstancePath: string | null,
    sheetUuid: string,
    name: string,
    page: string,
    depth: number,
    visitedFiles: Set<string>,
  ): SheetTreeNode => {
    const baseSegment = sheetUuid || name.replace(/[^\w.-]+/g, '_') || `sheet_${depth}`;
    let instancePath =
      parentInstancePath === null
        ? `/${baseSegment}`
        : `${parentInstancePath === '/' ? '' : parentInstancePath}/${baseSegment}`;
    // Guarantee global uniqueness
    let suffix = 2;
    while (sheetFileByInstancePath.has(instancePath)) {
      instancePath = `${parentInstancePath === '/' || parentInstancePath === null ? '' : parentInstancePath}/${baseSegment}_${suffix++}`;
    }
    sheetFileByInstancePath.set(instancePath, filePath);

    const children: SheetTreeNode[] = [];
    if (!visitedFiles.has(filePath)) {
      const nextVisited = new Set(visitedFiles);
      nextVisited.add(filePath);
      const parsed = loadSch(filePath);
      if (parsed) {
        const baseDir = dirOf(filePath);
        parsed.sheets.forEach((childRef, idx) => {
          const resolvedFile = childRef.file
            ? (files.has(baseDir + childRef.file) ? baseDir + childRef.file : childRef.file)
            : '';
          if (!resolvedFile) return;
          const childNode = buildNode(
            resolvedFile,
            instancePath,
            childRef.uuid || `${childRef.name}_${idx}`,
            childRef.name || resolvedFile.split('/').at(-1) || 'Sheet',
            childRef.page || String(children.length + 2),
            depth + 1,
            nextVisited,
          );
          children.push(childNode);
        });
      }
    }

    return {
      instancePath,
      parentInstancePath,
      sheetUuid: baseSegment,
      name,
      file: filePath,
      page,
      depth,
      children,
    };
  };

  const rootParsed = loadSch(rootSchPath);
  if (!rootParsed) {
    return {
      roots: [],
      sheetFileByInstancePath,
      parsedAstByFile,
      parsedSheetsByFile,
    };
  }

  const rootUuid = rootParsed.model.meta.rootUuid || 'root';
  const rootName = rootSchPath.split('/').at(-1) || rootSchPath;
  const rootNode = buildNode(rootSchPath, null, rootUuid, rootName, '1', 0, new Set());

  // Check if entryPath is inside rootNode tree; if not, parse entryPath as standalone root
  const containsEntry = [...sheetFileByInstancePath.values()].includes(entryPath);
  if (!containsEntry && entryPath !== rootSchPath) {
    sheetFileByInstancePath.clear();
    const entryParsed = loadSch(entryPath);
    if (entryParsed) {
      const eUuid = entryParsed.model.meta.rootUuid || 'root';
      const eName = entryPath.split('/').at(-1) || entryPath;
      const entryNode = buildNode(entryPath, null, eUuid, eName, '1', 0, new Set());
      return {
        roots: [entryNode],
        sheetFileByInstancePath,
        parsedAstByFile,
        parsedSheetsByFile,
      };
    }
  }

  return {
    roots: [rootNode],
    sheetFileByInstancePath,
    parsedAstByFile,
    parsedSheetsByFile,
  };
}

export function resolveItemRefForInstance(
  itemObj: SceneItem,
  instancePath: string,
  node?: SheetTreeNode,
): string {
  if (!itemObj.instanceRefs || Object.keys(itemObj.instanceRefs).length === 0) {
    return itemObj.ref;
  }
  const norm = normalizeInstancePath(instancePath);
  if (itemObj.instanceRefs[norm]) return itemObj.instanceRefs[norm];

  // Try matching by root '/' when at depth 0
  if (node && node.depth === 0 && itemObj.instanceRefs['/']) {
    return itemObj.instanceRefs['/'];
  }

  // Try matching by sheetUuid or sheet name suffix
  for (const [pathKey, refVal] of Object.entries(itemObj.instanceRefs)) {
    const cleanKey = normalizeInstancePath(pathKey);
    if (cleanKey === norm) return refVal;
    if (node?.sheetUuid && cleanKey.endsWith('/' + node.sheetUuid)) return refVal;
    if (node?.name && cleanKey.endsWith('/' + node.name)) return refVal;
  }

  return itemObj.ref;
}

// ============================================================================
// AST Mutation & Serialization for save()
// ============================================================================

function upsertPropertyInAst(node: SExprList, key: string, value: string): void {
  for (const prop of childLists(node, 'property')) {
    if (atomVal(prop.items[1]) === key) {
      prop.items[2] = makeAtom(value, true);
      return;
    }
  }
  node.items.push(
    makeList(
      'property',
      makeAtom(key, true),
      makeAtom(value, true),
      makeList('at', makeAtom('0'), makeAtom('0'), makeAtom('0')),
      makeList('effects', makeList('font', makeList('size', makeAtom('1.27'), makeAtom('1.27')))),
    ),
  );
}

function setAtInAst(node: SExprList, xMm: number, yMm: number, angle: number): void {
  const at = findChildList(node, 'at');
  const xs = String(Number(xMm.toFixed(4)));
  const ys = String(Number(yMm.toFixed(4)));
  const as = String(Number(angle.toFixed(2)));
  if (at) {
    at.items = [makeAtom('at'), makeAtom(xs), makeAtom(ys), makeAtom(as)];
  } else {
    node.items.push(makeList('at', makeAtom(xs), makeAtom(ys), makeAtom(as)));
  }
}

function upsertYesNoFlag(node: SExprList, tag: string, flag: boolean): void {
  const existing = findChildList(node, tag);
  const val = flag ? 'yes' : 'no';
  if (existing) {
    existing.items[1] = makeAtom(val, false);
  } else {
    node.items.push(makeList(tag, makeAtom(val, false)));
  }
}

function updateTitleBlockInAst(ast: SExprList, meta: SceneDocumentMeta): void {
  let paper = findChildList(ast, 'paper');
  if (paper) {
    paper.items[1] = makeAtom(meta.paper || 'A4', true);
  } else if (meta.paper) {
    ast.items.push(makeList('paper', makeAtom(meta.paper, true)));
  }

  let tb = findChildList(ast, 'title_block');
  if (!tb && (meta.title || meta.revision || meta.date || meta.company)) {
    tb = makeList('title_block');
    ast.items.push(tb);
  }
  if (tb) {
    const fields: Array<[string, string]> = [
      ['title', meta.title],
      ['date', meta.date],
      ['rev', meta.revision],
      ['company', meta.company],
    ];
    for (const [k, v] of fields) {
      const existing = findChildList(tb, k);
      if (existing) {
        existing.items[1] = makeAtom(v, true);
      } else if (v) {
        tb.items.push(makeList(k, makeAtom(v, true)));
      }
    }
  }
}

function buildSchSymbolAst(it: SceneItem, activeInstancePath: string): SExprList {
  const sym = makeList(
    'symbol',
    makeList('lib_id', makeAtom(it.libraryId || `Device:${it.kind}`, true)),
    makeList('at', makeAtom(String(Number(it.xMm.toFixed(4)))), makeAtom(String(Number(it.yMm.toFixed(4)))), makeAtom(String(it.angle))),
    makeList('unit', makeAtom('1')),
    makeList('exclude_from_sim', makeAtom('no')),
    makeList('in_bom', makeAtom(it.excludeFromBom ? 'no' : 'yes')),
    makeList('on_board', makeAtom(it.onBoard === false ? 'no' : 'yes')),
    makeList('dnp', makeAtom(it.dnp ? 'yes' : 'no')),
    makeList('uuid', makeAtom(it.uuid, true)),
  );
  upsertPropertyInAst(sym, 'Reference', it.ref);
  upsertPropertyInAst(sym, 'Value', it.value);
  upsertPropertyInAst(sym, 'Footprint', it.footprint || '');
  upsertPropertyInAst(sym, 'Datasheet', it.datasheet || '');
  upsertPropertyInAst(sym, 'Description', it.description || '');
  if (it.userFields) {
    for (const [k, v] of Object.entries(it.userFields)) {
      upsertPropertyInAst(sym, k, v);
    }
  }
  const normPath = normalizeInstancePath(activeInstancePath);
  sym.items.push(
    makeList(
      'instances',
      makeList(
        'project',
        makeAtom('project', true),
        makeList('path', makeAtom(normPath, true), makeList('reference', makeAtom(it.ref, true)), makeList('unit', makeAtom('1'))),
      ),
    ),
  );
  return sym;
}

function setXyPair(node: SExprList, tag: string, pt: [number, number]): void {
  const xs = String(Number(pt[0].toFixed(4)));
  const ys = String(Number(pt[1].toFixed(4)));
  const child = findChildList(node, tag);
  if (child) {
    child.items = [makeAtom(tag), makeAtom(xs), makeAtom(ys)];
  } else {
    node.items.push(makeList(tag, makeAtom(xs), makeAtom(ys)));
  }
}

function setXyzInAst(
  parent: SExprList,
  containerTag: string,
  vec: { x: number; y: number; z: number },
): void {
  const xs = String(Number(vec.x.toFixed(4)));
  const ys = String(Number(vec.y.toFixed(4)));
  const zs = String(Number(vec.z.toFixed(4)));
  let container = findChildList(parent, containerTag);
  if (!container) {
    container = makeList(containerTag);
    parent.items.push(container);
  }
  const xyz = findChildList(container, 'xyz');
  if (xyz) {
    xyz.items = [makeAtom('xyz'), makeAtom(xs), makeAtom(ys), makeAtom(zs)];
  } else {
    container.items.push(makeList('xyz', makeAtom(xs), makeAtom(ys), makeAtom(zs)));
  }
}

function setJustifyMirrorInAst(node: SExprList, mirror: boolean, hasEffects = true): void {
  let eff = findChildList(node, 'effects');
  if (!eff) {
    if (!mirror) return;
    eff = makeList('effects');
    node.items.push(eff);
  }
  let just = findChildList(eff, 'justify');
  if (mirror) {
    if (!just) {
      just = makeList('justify', makeAtom('mirror'));
      eff.items.push(just);
    } else if (!just.items.slice(1).some((it) => atomVal(it) === 'mirror')) {
      just.items.push(makeAtom('mirror'));
    }
  } else if (just) {
    just.items = [
      just.items[0],
      ...just.items.slice(1).filter((it) => atomVal(it) !== 'mirror'),
    ];
    if (just.items.length <= 1) {
      eff.items = eff.items.filter((it) => it !== just);
    }
    if (!hasEffects && eff.items.length <= 1) {
      node.items = node.items.filter((it) => it !== eff);
    }
  }
}

function buildModelAst(m: Pcb3dModelSpec): SExprList {
  const node = makeList('model', makeAtom(m.path, true));
  if (m.hidden) {
    node.items.push(makeList('hide', makeAtom('yes')));
  }
  setXyzInAst(node, 'offset', m.offsetMm);
  setXyzInAst(node, 'scale', m.scale);
  setXyzInAst(node, 'rotate', m.rotateDeg);
  return node;
}

function buildPcbFootprintAst(it: SceneItem): SExprList {
  const fp = makeList(
    'footprint',
    makeAtom(it.libraryId || it.footprint || `Footprint:${it.value}`, true),
    makeList('layer', makeAtom(it.layer || 'F.Cu', true)),
    makeList('uuid', makeAtom(it.uuid, true)),
    makeList('at', makeAtom(String(Number(it.xMm.toFixed(4)))), makeAtom(String(Number(it.yMm.toFixed(4)))), makeAtom(String(it.angle))),
  );
  if (it.schematicPath) {
    fp.items.push(makeList('path', makeAtom(it.schematicPath, true)));
  }
  upsertPropertyInAst(fp, 'Reference', it.ref);
  upsertPropertyInAst(fp, 'Value', it.value);
  if (it.pads && it.pads.length > 0) {
    for (const p of it.pads) {
      const padNode = makeList(
        'pad',
        makeAtom(p.number, true),
        makeAtom(p.padType),
        makeAtom(p.shape),
        makeList('at', makeAtom(String(p.xMm)), makeAtom(String(p.yMm)), makeAtom(String(p.angle))),
        makeList('size', makeAtom(String(p.widthMm)), makeAtom(String(p.heightMm))),
        makeList('layers', ...p.layers.map((l) => makeAtom(l, true))),
      );
      if (p.drillMm > 0) {
        if (p.drillHeightMm && p.drillHeightMm > 0) {
          padNode.items.push(
            makeList('drill', makeAtom('oval'), makeAtom(String(p.drillMm)), makeAtom(String(p.drillHeightMm))),
          );
        } else {
          padNode.items.push(makeList('drill', makeAtom(String(p.drillMm))));
        }
      }
      if (p.roundrectRatio !== undefined) {
        padNode.items.push(makeList('roundrect_rratio', makeAtom(String(p.roundrectRatio))));
      }
      if (p.netName) {
        padNode.items.push(makeList('net', makeAtom(p.netName, true)));
      }
      fp.items.push(padNode);
    }
  }
  if (it.models && it.models.length > 0) {
    for (const m of it.models) {
      fp.items.push(buildModelAst(m));
    }
  }
  return fp;
}

export function serializeSceneToSExpr(
  kind: EditorKind,
  model: SceneModel,
  baseAst: SExprList | null,
  activeInstancePath: string,
): Uint8Array {
  if (kind === 'sch') {
    const ast: SExprList = baseAst
      ? (JSON.parse(JSON.stringify(baseAst)) as SExprList)
      : makeList(
          'kicad_sch',
          makeList('version', makeAtom('20250101')),
          makeList('generator', makeAtom('eeschema', true)),
          makeList('generator_version', makeAtom('10.0', true)),
          makeList('uuid', makeAtom(model.meta.rootUuid || '00000000-0000-0000-0000-000000000001', true)),
          makeList('paper', makeAtom(model.meta.paper || 'A4', true)),
        );

    updateTitleBlockInAst(ast, model.meta);

    const currentItemsByUuid = new Map<string, SceneItem>();
    for (const it of model.items) {
      if (it.shape !== 'sheetBox') currentItemsByUuid.set(it.uuid, it);
    }

    const handledUuids = new Set<string>();
    let symIdx = 0;
    ast.items = ast.items.filter((child) => {
      if (child.type !== 'list' || listTag(child) !== 'symbol') return true;
      const idx = symIdx++;
      const uuidNode = findChildList(child, 'uuid');
      const effectiveId = (uuidNode ? atomVal(uuidNode.items[1]) : null) ?? `sym-${idx}`;
      const updated = currentItemsByUuid.get(effectiveId);
      if (!updated) return false; // Removed
      handledUuids.add(effectiveId);
      setAtInAst(child, updated.xMm, updated.yMm, updated.angle);
      upsertPropertyInAst(child, 'Value', updated.value);
      upsertPropertyInAst(child, 'Footprint', updated.footprint || '');
      if (updated.datasheet !== undefined) upsertPropertyInAst(child, 'Datasheet', updated.datasheet);
      if (updated.description !== undefined) upsertPropertyInAst(child, 'Description', updated.description);
      upsertYesNoFlag(child, 'dnp', Boolean(updated.dnp));
      upsertYesNoFlag(child, 'in_bom', !updated.excludeFromBom);

      // Update Reference either in matching instance path or property
      const normActive = normalizeInstancePath(activeInstancePath);
      let updatedInst = false;
      const instNode = findChildList(child, 'instances');
      if (instNode) {
        for (const proj of childLists(instNode, 'project')) {
          for (const pNode of childLists(proj, 'path')) {
            const pVal = normalizeInstancePath(atomVal(pNode.items[1]) ?? '');
            if (pVal === normActive) {
              const refNode = findChildList(pNode, 'reference');
              if (refNode) {
                refNode.items[1] = makeAtom(updated.ref, true);
                updatedInst = true;
              }
            }
          }
        }
      }
      if (!updatedInst) {
        upsertPropertyInAst(child, 'Reference', updated.ref);
      }
      if (updated.userFields) {
        for (const [k, v] of Object.entries(updated.userFields)) {
          upsertPropertyInAst(child, k, v);
        }
      }
      return true;
    });

    for (const [uuid, it] of currentItemsByUuid) {
      if (!handledUuids.has(uuid)) {
        ast.items.push(buildSchSymbolAst(it, activeInstancePath));
      }
    }

    // Replace wires from current model state so additions, edits, and deletions all persist
    ast.items = ast.items.filter((child) => !(child.type === 'list' && listTag(child) === 'wire'));
    for (const l of model.lines) {
      if (l.kind === 'wire' && l.pointsMm.length >= 2) {
        for (let i = 0; i < l.pointsMm.length - 1; i++) {
          const [x1, y1] = l.pointsMm[i];
          const [x2, y2] = l.pointsMm[i + 1];
          ast.items.push(
            makeList(
              'wire',
              makeList(
                'pts',
                makeList('xy', makeAtom(String(Number(x1.toFixed(3)))), makeAtom(String(Number(y1.toFixed(3))))),
                makeList('xy', makeAtom(String(Number(x2.toFixed(3)))), makeAtom(String(Number(y2.toFixed(3))))),
              ),
              makeList('stroke', makeList('width', makeAtom('0')), makeList('type', makeAtom('default'))),
            ),
          );
        }
      }
    }

    return encodeUtf8(serializeSExpr(ast) + '\n');
  }

  if (kind === 'pcb') {
    const ast: SExprList = baseAst
      ? (JSON.parse(JSON.stringify(baseAst)) as SExprList)
      : makeList(
          'kicad_pcb',
          makeList('version', makeAtom('20260206')),
          makeList('generator', makeAtom('pcbnew', true)),
          makeList('generator_version', makeAtom('10.0', true)),
          makeList('general', makeList('thickness', makeAtom(String(model.meta.boardThicknessMm || 1.6)))),
          makeList('paper', makeAtom(model.meta.paper || 'A4', true)),
        );

    updateTitleBlockInAst(ast, model.meta);
    const general = findChildList(ast, 'general');
    if (general) {
      const thick = findChildList(general, 'thickness');
      if (thick) thick.items[1] = makeAtom(String(model.meta.boardThicknessMm || 1.6));
    }

    const fpItems = new Map<string, SceneItem>();
    const viaItems = new Map<string, SceneItem>();
    for (const it of model.items) {
      if (it.shape === 'via') viaItems.set(it.uuid, it);
      else fpItems.set(it.uuid, it);
    }

    const fpNodes = [...childLists(ast, 'footprint'), ...childLists(ast, 'module')];
    const fpIndexMap = new Map<SExprList, number>(fpNodes.map((n, i) => [n, i]));
    let viaIdx = 0;

    const handledFps = new Set<string>();
    const handledVias = new Set<string>();

    ast.items = ast.items.filter((child) => {
      if (child.type !== 'list') return true;
      const tag = listTag(child);
      if (tag === 'footprint' || tag === 'module') {
        const idx = fpIndexMap.get(child) ?? 0;
        const uuidNode = findChildList(child, 'uuid') ?? findChildList(child, 'tstamp');
        const effectiveId = (uuidNode ? atomVal(uuidNode.items[1]) : null) ?? `fp-${idx}`;
        const updated = fpItems.get(effectiveId);
        if (!updated) return false;
        handledFps.add(effectiveId);

        setAtInAst(child, updated.xMm, updated.yMm, updated.angle);
        upsertPropertyInAst(child, 'Reference', updated.ref);
        upsertPropertyInAst(child, 'Value', updated.value);
        const lNode = findChildList(child, 'layer');
        if (lNode && updated.layer) lNode.items[1] = makeAtom(updated.layer, true);

        // Update child pads (at & layers)
        if (updated.pads) {
          const padNodes = childLists(child, 'pad');
          for (let pi = 0; pi < padNodes.length && pi < updated.pads.length; pi++) {
            const p = updated.pads[pi];
            const padNode = padNodes[pi];
            setAtInAst(padNode, p.xMm, p.yMm, p.angle);
            const padLayerNode = findChildList(padNode, 'layers');
            if (padLayerNode) {
              padLayerNode.items = [makeAtom('layers'), ...p.layers.map((l) => makeAtom(l, true))];
            }
          }
        }

        // Update child graphics & texts in exact document order
        let graphicIdx = 0;
        let textIdx = 0;
        let modelIdx = 0;
        for (const sub of child.items.slice(1)) {
          if (sub.type !== 'list') continue;
          const subTag = listTag(sub);
          if (
            subTag === 'fp_line' ||
            subTag === 'fp_rect' ||
            subTag === 'fp_circle' ||
            subTag === 'fp_arc' ||
            subTag === 'fp_poly'
          ) {
            const g = updated.footprintGraphics?.[graphicIdx++];
            if (!g) continue;
            const glNode = findChildList(sub, 'layer');
            if (glNode) glNode.items[1] = makeAtom(g.layer, true);
            if ((subTag === 'fp_line' || subTag === 'fp_rect') && g.pointsMm.length >= 2) {
              setXyPair(sub, 'start', g.pointsMm[0]);
              setXyPair(sub, 'end', g.pointsMm[1]);
            } else if (subTag === 'fp_circle' && g.pointsMm.length >= 2) {
              setXyPair(sub, 'center', g.pointsMm[0]);
              setXyPair(sub, 'end', g.pointsMm[1]);
            } else if (subTag === 'fp_arc' && g.pointsMm.length >= 3) {
              setXyPair(sub, 'start', g.pointsMm[0]);
              setXyPair(sub, 'mid', g.pointsMm[1]);
              setXyPair(sub, 'end', g.pointsMm[2]);
            } else if (subTag === 'fp_poly' && g.pointsMm.length >= 2) {
              const ptsNode = findChildList(sub, 'pts');
              if (ptsNode) {
                ptsNode.items = [
                  makeAtom('pts'),
                  ...g.pointsMm.map(([px, py]) =>
                    makeList(
                      'xy',
                      makeAtom(String(Number(px.toFixed(4)))),
                      makeAtom(String(Number(py.toFixed(4)))),
                    ),
                  ),
                ];
              }
            }
          } else if (subTag === 'fp_text' || subTag === 'property') {
            const ft = updated.footprintTexts?.[textIdx++];
            if (!ft) continue;
            if (ft.hasAt || findChildList(sub, 'at')) {
              setAtInAst(sub, ft.xMm, ft.yMm, ft.angle);
            }
            const tlNode = findChildList(sub, 'layer');
            if (tlNode) tlNode.items[1] = makeAtom(ft.layer, true);
            if (ft.hasEffects || ft.justifyMirror || findChildList(sub, 'effects')) {
              setJustifyMirrorInAst(sub, ft.justifyMirror, ft.hasEffects);
            }
            if (subTag === 'fp_text') {
              if (ft.key === 'reference') sub.items[2] = makeAtom(updated.ref, true);
              else if (ft.key === 'value') sub.items[2] = makeAtom(updated.value, true);
            }
          } else if (subTag === 'model') {
            const m = updated.models?.[modelIdx++];
            if (!m) continue;
            if (m.path) sub.items[1] = makeAtom(m.path, true);
            setXyzInAst(sub, 'offset', m.offsetMm);
            setXyzInAst(sub, 'scale', m.scale);
            setXyzInAst(sub, 'rotate', m.rotateDeg);
          }
        }

        // Remove any excess (model ...) nodes if updated.models has fewer entries than baseAst
        const targetModelCount = updated.models?.length ?? 0;
        if (modelIdx > targetModelCount) {
          let seenModels = 0;
          child.items = child.items.filter((sub) => {
            if (sub.type === 'list' && listTag(sub) === 'model') {
              return seenModels++ < targetModelCount;
            }
            return true;
          });
        }

        if (updated.models && updated.models.length > modelIdx) {
          for (let mi = modelIdx; mi < updated.models.length; mi++) {
            const m = updated.models[mi];
            if (m.path || m.offsetMm.x || m.offsetMm.y || m.offsetMm.z || m.rotateDeg.x || m.rotateDeg.y || m.rotateDeg.z || m.scale.x !== 1 || m.scale.y !== 1 || m.scale.z !== 1) {
              child.items.push(buildModelAst(m));
            }
          }
        }

        return true;
      }
      if (tag === 'via') {
        const idx = viaIdx++;
        const uuidNode = findChildList(child, 'uuid');
        const effectiveId = (uuidNode ? atomVal(uuidNode.items[1]) : null) ?? `via-${idx}`;
        const updated = viaItems.get(effectiveId);
        if (!updated) return false;
        handledVias.add(effectiveId);
        setAtInAst(child, updated.xMm, updated.yMm, 0);
        const sNode = findChildList(child, 'size');
        if (sNode) sNode.items[1] = makeAtom(String(updated.widthMm));
        const dNode = findChildList(child, 'drill');
        if (dNode && updated.drillMm) dNode.items[1] = makeAtom(String(updated.drillMm));
        return true;
      }
      return true;
    });

    for (const [uuid, it] of fpItems) {
      if (!handledFps.has(uuid)) {
        ast.items.push(buildPcbFootprintAst(it));
      }
    }
    for (const [uuid, it] of viaItems) {
      if (!handledVias.has(uuid)) {
        ast.items.push(
          makeList(
            'via',
            makeList('at', makeAtom(String(Number(it.xMm.toFixed(4)))), makeAtom(String(Number(it.yMm.toFixed(4))))),
            makeList('size', makeAtom(String(it.widthMm))),
            makeList('drill', makeAtom(String(it.drillMm ?? 0.3))),
            makeList('layers', makeAtom('F.Cu', true), makeAtom('B.Cu', true)),
            makeList('uuid', makeAtom(it.uuid, true)),
          ),
        );
      }
    }

    const netNameToId = new Map<string, number>();
    for (const netNode of childLists(ast, 'net')) {
      const id = numVal(netNode.items[1], -1);
      const name = atomVal(netNode.items[2]) ?? '';
      if (id >= 0 && name) netNameToId.set(name, id);
    }
    const usesNumericNetTable = netNameToId.size > 0;

    ast.items = ast.items.filter((child) => !(child.type === 'list' && listTag(child) === 'segment'));
    const segNodes: SExprList[] = [];
    for (const l of model.lines) {
      if (l.kind === 'track' && l.pointsMm.length >= 2) {
        for (let i = 0; i < l.pointsMm.length - 1; i++) {
          const [x1, y1] = l.pointsMm[i];
          const [x2, y2] = l.pointsMm[i + 1];
          const seg = makeList(
            'segment',
            makeList('start', makeAtom(String(Number(x1.toFixed(4)))), makeAtom(String(Number(y1.toFixed(4))))),
            makeList('end', makeAtom(String(Number(x2.toFixed(4)))), makeAtom(String(Number(y2.toFixed(4))))),
            makeList('width', makeAtom(String(l.widthMm))),
            makeList('layer', makeAtom(l.layer || 'F.Cu', true)),
          );
          if (usesNumericNetTable) {
            const netId = l.netName ? (netNameToId.get(l.netName) ?? 0) : 0;
            seg.items.push(makeList('net', makeAtom(String(netId))));
          } else if (l.netName) {
            seg.items.push(makeList('net', makeAtom(l.netName, true)));
          }
          if (l.uuid && i === 0) {
            seg.items.push(makeList('uuid', makeAtom(l.uuid, true)));
          }
          segNodes.push(seg);
        }
      }
    }

    const embeddedIdx = ast.items.findIndex(
      (child) => child.type === 'list' && listTag(child) === 'embedded_files',
    );
    if (embeddedIdx >= 0) {
      ast.items.splice(embeddedIdx, 0, ...segNodes);
    } else {
      ast.items.push(...segNodes);
    }

    return encodeUtf8(serializeSExpr(ast) + '\n');
  }

  if (kind === 'sym') {
    const ast: SExprList = baseAst
      ? (JSON.parse(JSON.stringify(baseAst)) as SExprList)
      : makeList(
          'kicad_symbol_lib',
          makeList('version', makeAtom('20251024')),
          makeList('generator', makeAtom('kicad_symbol_editor', true)),
          makeList('symbol', makeAtom(model.items[0]?.value || 'Symbol', true)),
        );
    const symNode = findChildList(ast, 'symbol');
    const bodyItem = model.items.find((i) => i.shape === 'symbolBody');
    if (symNode && bodyItem) {
      upsertPropertyInAst(symNode, 'Reference', bodyItem.ref);
      upsertPropertyInAst(symNode, 'Value', bodyItem.value);
    }
    return encodeUtf8(serializeSExpr(ast) + '\n');
  }

  // 'fp'
  const ast: SExprList = baseAst
    ? (JSON.parse(JSON.stringify(baseAst)) as SExprList)
    : makeList(
        'footprint',
        makeAtom(model.meta.title || 'Footprint', true),
        makeList('layer', makeAtom('F.Cu', true)),
      );
  const padMap = new Map(model.items.filter((i) => i.shape === 'pad').map((p) => [p.uuid, p]));
  const handledPads = new Set<string>();
  let padIdx = 0;
  ast.items = ast.items.filter((child) => {
    if (child.type !== 'list' || listTag(child) !== 'pad') return true;
    const idx = padIdx++;
    const uuidNode = findChildList(child, 'uuid');
    const effectiveId = (uuidNode ? atomVal(uuidNode.items[1]) : null) ?? `pad-${idx}`;
    const updated = padMap.get(effectiveId);
    if (!updated) return false;
    handledPads.add(effectiveId);
    child.items[1] = makeAtom(updated.ref, true);
    setAtInAst(child, updated.xMm, updated.yMm, updated.angle);
    return true;
  });
  for (const [uuid, p] of padMap) {
    if (!handledPads.has(uuid)) {
      ast.items.push(
        makeList(
          'pad',
          makeAtom(p.ref, true),
          makeAtom('smd'),
          makeAtom('roundrect'),
          makeList('at', makeAtom(String(p.xMm)), makeAtom(String(p.yMm)), makeAtom(String(p.angle))),
          makeList('size', makeAtom(String(p.widthMm)), makeAtom(String(p.heightMm))),
          makeList('layers', makeAtom('F.Cu', true), makeAtom('F.Mask', true)),
          makeList('uuid', makeAtom(p.uuid, true)),
        ),
      );
    }
  }
  return encodeUtf8(serializeSExpr(ast) + '\n');
}

// ============================================================================
// Built-in ERC / DRC Generators
// ============================================================================

export function generateErcMarkers(
  documentPath: string,
  instancePath: string,
  items: SceneItem[],
): ErcDrcMarker[] {
  const markers: ErcDrcMarker[] = [];
  const first = items.find((i) => i.shape !== 'power' && i.shape !== 'sheetBox');
  if (first) {
    markers.push({
      id: `erc-err-${first.id}`,
      kind: 'erc',
      severity: 'error',
      code: 'pin_not_connected',
      message: `Unconnected input pin on ${first.ref} (${first.value})`,
      documentPath,
      instancePath,
      itemIds: [first.id],
      xMm: first.xMm,
      yMm: first.yMm,
    });
  }
  const second = items.filter((i) => i.shape !== 'power' && i.shape !== 'sheetBox')[1] ?? first;
  if (second) {
    markers.push({
      id: `erc-warn-${second.id}`,
      kind: 'erc',
      severity: 'warning',
      code: 'power_pin_not_driven',
      message: `Input power pin not driven by power output near ${second.ref}`,
      documentPath,
      instancePath,
      itemIds: [second.id],
      xMm: second.xMm + 1.5,
      yMm: second.yMm - 1.5,
    });
  }
  if (first) {
    markers.push({
      id: `erc-excl-${first.id}`,
      kind: 'erc',
      severity: 'exclusion',
      code: 'duplicate_reference',
      message: `Excluded: ${first.ref} verified by designer`,
      documentPath,
      instancePath,
      itemIds: [first.id],
      xMm: first.xMm,
      yMm: first.yMm + 2,
    });
  }
  return markers;
}

export function generateDrcMarkers(documentPath: string, items: SceneItem[]): ErcDrcMarker[] {
  const markers: ErcDrcMarker[] = [];
  const first = items.find((i) => i.shape !== 'via');
  const second = items.filter((i) => i.shape !== 'via')[1] ?? first;
  if (first) {
    markers.push({
      id: `drc-err-${first.id}`,
      kind: 'drc',
      severity: 'error',
      code: 'clearance',
      message: `Copper clearance violation (< 0.20 mm) near ${first.ref}`,
      documentPath,
      itemIds: [first.id],
      xMm: first.xMm,
      yMm: first.yMm,
    });
  }
  if (second) {
    markers.push({
      id: `drc-warn-${second.id}`,
      kind: 'drc',
      severity: 'warning',
      code: 'silk_overlap',
      message: `Silkscreen overlaps soldermask on ${second.ref}`,
      documentPath,
      itemIds: [second.id],
      xMm: second.xMm,
      yMm: second.yMm,
    });
  }
  if (first) {
    markers.push({
      id: `drc-excl-${first.id}`,
      kind: 'drc',
      severity: 'exclusion',
      code: 'courtyard_overlap',
      message: `Excluded courtyard overlap on ${first.ref}`,
      documentPath,
      itemIds: [first.id],
      xMm: first.xMm + 1,
      yMm: first.yMm + 1,
    });
  }
  return markers;
}
