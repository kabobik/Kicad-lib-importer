export interface ParsedKiCadSymbol {
  name: string;
  extendsName?: string;
  refPrefix: string;
  properties: Record<string, string>;
  rawBlock: string;
  wrappedLibSexpr: string;
}

export interface ParsedKiCadFootprint {
  name: string;
  description: string;
  tags: string;
  mount: 'smd' | 'through_hole' | 'other';
  padCount: number;
  bounds: { minX: number; minY: number; maxX: number; maxY: number } | null;
  properties: Record<string, string>;
  sexpr: string;
}

export interface KiCadLibTableEntry {
  name: string;
  type: string;
  uri: string;
  descr: string;
  options?: string;
  disabled?: boolean;
}

interface SexprAtom {
  type: 'atom';
  value: string;
  quoted: boolean;
}

interface SexprList {
  type: 'list';
  items: SexprNode[];
  start: number;
  end: number;
}

type SexprNode = SexprAtom | SexprList;

interface BoundsBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function setSafeProp(target: Record<string, string>, key: string, value: string): void {
  if (!key || UNSAFE_KEYS.has(key)) {
    return;
  }
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 10000) / 10000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function skipWsAndComments(text: string, pos: number): number {
  let i = pos;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === ';') {
      while (i < len && text[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

function readAtom(
  text: string,
  pos: number,
): { value: string; quoted: boolean; nextPos: number } | null {
  const start = skipWsAndComments(text, pos);
  if (start >= text.length) return null;
  const ch = text[start];
  if (ch === '"') {
    let i = start + 1;
    let out = '';
    while (i < text.length) {
      const c = text[i];
      if (c === '\\' && i + 1 < text.length) {
        const next = text[i + 1];
        if (next === 'n') out += '\n';
        else if (next === 't') out += '\t';
        else if (next === 'r') out += '\r';
        else out += next;
        i += 2;
        continue;
      }
      if (c === '"') {
        return { value: out, quoted: true, nextPos: i + 1 };
      }
      out += c;
      i += 1;
    }
    return { value: out, quoted: true, nextPos: i };
  }
  if (ch === '(' || ch === ')') {
    return null;
  }
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '(' || c === ')' || c === '"' || c === ';') {
      break;
    }
    i += 1;
  }
  return { value: text.slice(start, i), quoted: false, nextPos: i };
}

function findMatchingParen(text: string, openPos: number): number {
  let depth = 0;
  let i = openPos;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (text[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === ';') {
      while (i < len && text[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
    i += 1;
  }
  return len;
}

function parseSexprNodes(text: string, maxPos: number = text.length): SexprNode[] {
  const stack: SexprList[] = [];
  const roots: SexprNode[] = [];
  let i = 0;

  while (i < maxPos) {
    i = skipWsAndComments(text, i);
    if (i >= maxPos) break;
    const ch = text[i];
    if (ch === '(') {
      const node: SexprList = { type: 'list', items: [], start: i, end: maxPos };
      if (stack.length > 0) {
        stack[stack.length - 1].items.push(node);
      } else {
        roots.push(node);
      }
      stack.push(node);
      i += 1;
    } else if (ch === ')') {
      const finished = stack.pop();
      if (finished) {
        finished.end = i + 1;
      }
      i += 1;
    } else {
      const atom = readAtom(text, i);
      if (!atom) {
        i += 1;
        continue;
      }
      const node: SexprAtom = { type: 'atom', value: atom.value, quoted: atom.quoted };
      if (stack.length > 0) {
        stack[stack.length - 1].items.push(node);
      } else {
        roots.push(node);
      }
      i = atom.nextPos;
    }
  }

  return roots;
}

function listTag(node: SexprNode | undefined): string | null {
  if (!node || node.type !== 'list' || node.items.length === 0) return null;
  const first = node.items[0];
  return first.type === 'atom' && !first.quoted ? first.value : null;
}

function atomValue(node: SexprNode | undefined): string | null {
  return node && node.type === 'atom' ? node.value : null;
}

function numValue(node: SexprNode | undefined): number | null {
  if (!node || node.type !== 'atom') return null;
  const n = Number(node.value);
  return Number.isFinite(n) ? n : null;
}

function findChildList(parent: SexprList, tag: string): SexprList | undefined {
  for (let i = 1; i < parent.items.length; i += 1) {
    const item = parent.items[i];
    if (item.type === 'list' && listTag(item) === tag) {
      return item;
    }
  }
  return undefined;
}

function findChildLists(parent: SexprList, tag: string): SexprList[] {
  const out: SexprList[] = [];
  for (let i = 1; i < parent.items.length; i += 1) {
    const item = parent.items[i];
    if (item.type === 'list' && listTag(item) === tag) {
      out.push(item);
    }
  }
  return out;
}

function readPoint(node: SexprList | undefined): { x: number; y: number; angle: number } | null {
  if (!node) return null;
  const x = numValue(node.items[1]);
  const y = numValue(node.items[2]);
  if (x === null || y === null) return null;
  const angle = numValue(node.items[3]) ?? 0;
  return { x, y, angle };
}

function createBounds(): {
  box: BoundsBox | null;
  addPoint(x: number, y: number): void;
  addBox(minX: number, minY: number, maxX: number, maxY: number): void;
} {
  let box: BoundsBox | null = null;
  const addPoint = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (!box) {
      box = { minX: x, minY: y, maxX: x, maxY: y };
    } else {
      if (x < box.minX) box.minX = x;
      if (y < box.minY) box.minY = y;
      if (x > box.maxX) box.maxX = x;
      if (y > box.maxY) box.maxY = y;
    }
  };
  const addBox = (minX: number, minY: number, maxX: number, maxY: number) => {
    addPoint(minX, minY);
    addPoint(maxX, maxY);
  };
  return {
    get box() {
      return box;
    },
    addPoint,
    addBox,
  };
}

// ============================================================================
// 1. KiCad Symbol Library Parser (.kicad_sym)
// ============================================================================

interface ExtractedSymbolBlock {
  name: string;
  rawBlock: string;
  extendsName?: string;
  properties: Map<string, string>;
}

function parseTopLevelSymbolBlock(rawBlock: string, name: string): ExtractedSymbolBlock {
  const properties = new Map<string, string>();
  let extendsName: string | undefined;

  const headTag = readAtom(rawBlock, 1);
  const nameTok = headTag ? readAtom(rawBlock, headTag.nextPos) : null;
  let p = nameTok ? nameTok.nextPos : rawBlock.length;

  while (p < rawBlock.length - 1) {
    p = skipWsAndComments(rawBlock, p);
    if (p >= rawBlock.length - 1 || rawBlock[p] === ')') break;
    if (rawBlock[p] === '(') {
      const end = findMatchingParen(rawBlock, p);
      const childTag = readAtom(rawBlock, p + 1);
      if (childTag && !childTag.quoted) {
        if (childTag.value === 'property') {
          const keyTok = readAtom(rawBlock, childTag.nextPos);
          const valTok = keyTok ? readAtom(rawBlock, keyTok.nextPos) : null;
          if (keyTok && valTok && !UNSAFE_KEYS.has(keyTok.value)) {
            properties.set(keyTok.value, valTok.value);
          }
        } else if (childTag.value === 'extends') {
          const extTok = readAtom(rawBlock, childTag.nextPos);
          if (extTok && extTok.value) {
            extendsName = extTok.value;
          }
        }
      }
      p = end;
    } else {
      const tok = readAtom(rawBlock, p);
      p = tok ? tok.nextPos : p + 1;
    }
  }

  return { name, rawBlock, extendsName, properties };
}

function finalizeExtractedSymbolBlocks(extracted: ExtractedSymbolBlock[]): ParsedKiCadSymbol[] {
  const blocksByName = new Map<string, ExtractedSymbolBlock>();
  for (const blk of extracted) {
    if (!blocksByName.has(blk.name)) {
      blocksByName.set(blk.name, blk);
    }
  }

  const resolveParentBlock = (cur: ExtractedSymbolBlock): ExtractedSymbolBlock | undefined => {
    if (!cur.extendsName) return undefined;
    const direct = blocksByName.get(cur.extendsName);
    if (direct) return direct;
    const colonIdx = cur.name.indexOf(':');
    if (colonIdx > 0 && !cur.extendsName.includes(':')) {
      const qualified = `${cur.name.slice(0, colonIdx + 1)}${cur.extendsName}`;
      return blocksByName.get(qualified);
    }
    return undefined;
  };

  return extracted.map((symBlock) => {
    const ordered: ExtractedSymbolBlock[] = [];
    const visited = new Set<string>();
    const collectAncestors = (cur: ExtractedSymbolBlock) => {
      if (visited.has(cur.name)) return;
      visited.add(cur.name);
      const parent = resolveParentBlock(cur);
      if (parent) {
        collectAncestors(parent);
      }
      ordered.push(cur);
    };
    collectAncestors(symBlock);

    const properties: Record<string, string> = {};
    for (const blk of ordered) {
      for (const [k, v] of blk.properties) {
        setSafeProp(properties, k, v);
      }
    }

    const rawRef = (properties.Reference ?? '').trim();
    const refPrefix = rawRef.replace(/\?+$/, '') || 'U';
    const wrappedLibSexpr = [
      '(kicad_symbol_lib',
      '\t(version 20251024)',
      '\t(generator "kicad_web_gui")',
      '\t(generator_version "10.0")',
      ...ordered.map((b) => `\t${b.rawBlock}`),
      ')',
    ].join('\n');

    const result: ParsedKiCadSymbol = {
      name: symBlock.name,
      refPrefix,
      properties,
      rawBlock: symBlock.rawBlock,
      wrappedLibSexpr,
    };
    if (symBlock.extendsName) {
      result.extendsName = symBlock.extendsName;
    }
    return result;
  });
}

export function parseKiCadSymLibrary(text: string): ParsedKiCadSymbol[] {
  if (typeof text !== 'string' || !text.trim()) {
    return [];
  }

  const extracted: ExtractedSymbolBlock[] = [];
  let pos = skipWsAndComments(text, 0);
  if (pos >= text.length || text[pos] !== '(') {
    return [];
  }

  const rootEnd = findMatchingParen(text, pos);
  const rootTag = readAtom(text, pos + 1);
  if (!rootTag || rootTag.quoted) {
    return [];
  }

  if (rootTag.value === 'symbol') {
    const nameTok = readAtom(text, rootTag.nextPos);
    if (nameTok && nameTok.value) {
      extracted.push(parseTopLevelSymbolBlock(text.slice(pos, rootEnd), nameTok.value));
    }
  } else if (rootTag.value === 'kicad_symbol_lib') {
    pos = rootTag.nextPos;
    while (pos < rootEnd - 1) {
      pos = skipWsAndComments(text, pos);
      if (pos >= rootEnd - 1 || text[pos] === ')') break;
      if (text[pos] === '(') {
        const childEnd = findMatchingParen(text, pos);
        const childTag = readAtom(text, pos + 1);
        if (childTag && !childTag.quoted && childTag.value === 'symbol') {
          const nameTok = readAtom(text, childTag.nextPos);
          if (nameTok && nameTok.value) {
            extracted.push(parseTopLevelSymbolBlock(text.slice(pos, childEnd), nameTok.value));
          }
        }
        pos = childEnd;
      } else {
        const tok = readAtom(text, pos);
        pos = tok ? tok.nextPos : pos + 1;
      }
    }
  } else {
    return [];
  }

  return finalizeExtractedSymbolBlocks(extracted);
}

// ============================================================================
// 1b. KiCad Legacy Symbol Library Parser (.lib, EESchema-LIBRARY v2.x)
// ============================================================================

const MIL_TO_MM = 0.0254;

function escapeSexprString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

function tokenizeLegacyLibLine(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = line.length;
  while (i < len) {
    while (i < len && (line[i] === ' ' || line[i] === '\t')) {
      i += 1;
    }
    if (i >= len) break;
    if (line[i] === '"') {
      i += 1;
      let val = '';
      while (i < len) {
        const c = line[i];
        if (c === '\\' && i + 1 < len && (line[i + 1] === '"' || line[i + 1] === '\\')) {
          val += line[i + 1];
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          break;
        }
        val += c;
        i += 1;
      }
      tokens.push(val);
    } else {
      const start = i;
      while (i < len && line[i] !== ' ' && line[i] !== '\t') {
        i += 1;
      }
      tokens.push(line.slice(start, i));
    }
  }
  return tokens;
}

function legacyFillToSexpr(fillFlag: string | undefined): 'none' | 'outline' | 'background' {
  if (fillFlag === 'F') return 'outline';
  if (fillFlag === 'f') return 'background';
  return 'none';
}

function legacyPinOrientToAngle(orient: string | undefined): number {
  switch ((orient ?? 'R').toUpperCase()) {
    case 'U':
      return 90;
    case 'D':
      return 270;
    case 'L':
      return 180;
    case 'R':
    default:
      return 0;
  }
}

function legacyPinElectricalType(code: string | undefined): string {
  switch (code) {
    case 'I':
      return 'input';
    case 'O':
      return 'output';
    case 'B':
      return 'bidirectional';
    case 'T':
      return 'tri_state';
    case 'P':
      return 'passive';
    case 'U':
      return 'unspecified';
    case 'W':
      return 'power_in';
    case 'w':
      return 'power_out';
    case 'C':
      return 'open_collector';
    case 'E':
      return 'open_emitter';
    case 'N':
      return 'no_connect';
    case 'F':
      return 'free';
    default:
      return 'unspecified';
  }
}

function legacyPinShape(rawShape: string | undefined): { hidden: boolean; style: string } {
  if (!rawShape) {
    return { hidden: false, style: 'line' };
  }
  const hidden = rawShape.startsWith('N');
  const rest = hidden ? rawShape.slice(1) : rawShape;
  let style = 'line';
  if (rest === 'IC' || rest === 'CI') style = 'inverted_clock';
  else if (rest === 'I') style = 'inverted';
  else if (rest === 'C') style = 'clock';
  else if (rest === 'CL') style = 'clock_low';
  else if (rest === 'L') style = 'input_low';
  else if (rest === 'V') style = 'output_low';
  else if (rest === 'F') style = 'edge_clock_high';
  else if (rest === 'X') style = 'non_logic';
  return { hidden, style };
}

interface LegacyFieldSpec {
  key: string;
  value: string;
  xMm: number;
  yMm: number;
  sizeMm: number;
  angle: number;
  hidden: boolean;
}

interface LegacySymbolBuilder {
  name: string;
  defRef: string;
  textOffsetMm: number;
  hidePinNumbers: boolean;
  hidePinNames: boolean;
  fields: LegacyFieldSpec[];
  properties: Record<string, string>;
  fpFilters: string[];
  aliases: string[];
  unitPrimitives: Map<string, string[]>;
}

function addUnitPrimitive(builder: LegacySymbolBuilder, unit: number, dmg: number, sexpr: string): void {
  const safeUnit = Number.isFinite(unit) && unit >= 0 ? Math.floor(unit) : 0;
  const safeDmg = Number.isFinite(dmg) && dmg > 0 ? Math.floor(dmg) : 1;
  const key = `${safeUnit}_${safeDmg}`;
  let bucket = builder.unitPrimitives.get(key);
  if (!bucket) {
    bucket = [];
    builder.unitPrimitives.set(key, bucket);
  }
  bucket.push(sexpr);
}

function buildLegacyBaseRawBlock(builder: LegacySymbolBuilder): string {
  const lines: string[] = [`(symbol "${escapeSexprString(builder.name)}"`];

  if (builder.hidePinNumbers) {
    lines.push('\t\t(pin_numbers hide)');
  }
  if (builder.hidePinNames) {
    lines.push(`\t\t(pin_names (offset ${fmt(builder.textOffsetMm)}) hide)`);
  } else if (builder.textOffsetMm > 0) {
    lines.push(`\t\t(pin_names (offset ${fmt(builder.textOffsetMm)}))`);
  }

  const emittedKeys = new Set<string>();
  for (const fld of builder.fields) {
    emittedKeys.add(fld.key);
    const hideStr = fld.hidden ? ' hide' : '';
    lines.push(
      `\t\t(property "${escapeSexprString(fld.key)}" "${escapeSexprString(fld.value)}" (at ${fmt(fld.xMm)} ${fmt(fld.yMm)} ${fld.angle}) (effects (font (size ${fmt(fld.sizeMm)} ${fmt(fld.sizeMm)}))${hideStr}))`,
    );
  }
  if (!emittedKeys.has('Reference')) {
    lines.push(
      `\t\t(property "Reference" "${escapeSexprString(builder.defRef)}" (at 0 0 0) (effects (font (size 1.27 1.27))))`,
    );
  }
  if (!emittedKeys.has('Value')) {
    lines.push(
      `\t\t(property "Value" "${escapeSexprString(builder.name)}" (at 0 0 0) (effects (font (size 1.27 1.27))))`,
    );
  }
  if (builder.properties.ki_fp_filters !== undefined && !emittedKeys.has('ki_fp_filters')) {
    lines.push(
      `\t\t(property "ki_fp_filters" "${escapeSexprString(builder.properties.ki_fp_filters)}" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))`,
    );
  }

  const sortedKeys = [...builder.unitPrimitives.keys()].sort((a, b) => {
    const [au, ad] = a.split('_').map(Number);
    const [bu, bd] = b.split('_').map(Number);
    return au !== bu ? au - bu : ad - bd;
  });

  for (const unitKey of sortedKeys) {
    const prims = builder.unitPrimitives.get(unitKey);
    if (!prims || prims.length === 0) continue;
    lines.push(`\t\t(symbol "${escapeSexprString(`${builder.name}_${unitKey}`)}"`);
    for (const prim of prims) {
      lines.push(`\t\t\t${prim}`);
    }
    lines.push('\t\t)');
  }

  lines.push('\t)');
  return lines.join('\n');
}

function buildLegacyAliasRawBlock(
  aliasName: string,
  baseName: string,
  refPrefix: string,
  baseProperties: Record<string, string>,
): string {
  const lines: string[] = [
    `(symbol "${escapeSexprString(aliasName)}"`,
    `\t\t(extends "${escapeSexprString(baseName)}")`,
    `\t\t(property "Reference" "${escapeSexprString(refPrefix)}" (at 0 0 0) (effects (font (size 1.27 1.27))))`,
    `\t\t(property "Value" "${escapeSexprString(aliasName)}" (at 0 0 0) (effects (font (size 1.27 1.27))))`,
  ];

  for (const [k, v] of Object.entries(baseProperties)) {
    if (k === 'Reference' || k === 'Value') continue;
    lines.push(
      `\t\t(property "${escapeSexprString(k)}" "${escapeSexprString(v)}" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))`,
    );
  }

  lines.push('\t)');
  return lines.join('\n');
}

function finalizeLegacySymbol(builder: LegacySymbolBuilder): ParsedKiCadSymbol[] {
  if (builder.fpFilters.length > 0) {
    setSafeProp(builder.properties, 'ki_fp_filters', builder.fpFilters.join(' '));
  }
  if (builder.properties.Reference === undefined) {
    setSafeProp(builder.properties, 'Reference', builder.defRef);
  }
  if (builder.properties.Value === undefined) {
    setSafeProp(builder.properties, 'Value', builder.name);
  }

  const rawRef = (builder.properties.Reference ?? builder.defRef).trim();
  const refPrefix = rawRef.replace(/\?+$/, '') || 'U';
  const baseRawBlock = buildLegacyBaseRawBlock(builder);
  const baseWrapped = [
    '(kicad_symbol_lib',
    '\t(version 20251024)',
    '\t(generator "kicad_web_gui")',
    '\t(generator_version "10.0")',
    `\t${baseRawBlock}`,
    ')',
  ].join('\n');

  const out: ParsedKiCadSymbol[] = [
    {
      name: builder.name,
      refPrefix,
      properties: { ...builder.properties },
      rawBlock: baseRawBlock,
      wrappedLibSexpr: baseWrapped,
    },
  ];

  const seenAliases = new Set<string>([builder.name]);
  for (const rawAlias of builder.aliases) {
    const aliasName = rawAlias.trim();
    if (!aliasName || seenAliases.has(aliasName)) continue;
    seenAliases.add(aliasName);

    const aliasProps: Record<string, string> = {};
    for (const [k, v] of Object.entries(builder.properties)) {
      setSafeProp(aliasProps, k, v);
    }
    setSafeProp(aliasProps, 'Value', aliasName);

    const aliasRawBlock = buildLegacyAliasRawBlock(
      aliasName,
      builder.name,
      refPrefix,
      builder.properties,
    );
    const aliasWrapped = [
      '(kicad_symbol_lib',
      '\t(version 20251024)',
      '\t(generator "kicad_web_gui")',
      '\t(generator_version "10.0")',
      `\t${baseRawBlock}`,
      `\t${aliasRawBlock}`,
      ')',
    ].join('\n');

    out.push({
      name: aliasName,
      extendsName: builder.name,
      refPrefix,
      properties: aliasProps,
      rawBlock: aliasRawBlock,
      wrappedLibSexpr: aliasWrapped,
    });
  }

  return out;
}

export function parseKiCadLegacyLib(text: string, _libraryName?: string): ParsedKiCadSymbol[] {
  if (typeof text !== 'string' || !text.trim()) {
    return [];
  }
  const trimmedStart = text.trimStart();
  if (trimmedStart.startsWith('(')) {
    return [];
  }

  const lines = text.split(/\r?\n/);
  const results: ParsedKiCadSymbol[] = [];
  let current: LegacySymbolBuilder | null = null;
  let inDraw = false;
  let inFpList = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    if (!current) {
      if (trimmed.startsWith('DEF ') || trimmed === 'DEF') {
        const tokens = tokenizeLegacyLibLine(trimmed);
        const rawName = (tokens[1] ?? '').trim();
        if (!rawName) continue;
        const name = rawName.length > 1 && rawName.startsWith('~') ? rawName.slice(1) : rawName;
        const defRef = (tokens[2] ?? '').trim() || 'U';
        const offsetMils = Number(tokens[4]);
        const textOffsetMm = Number.isFinite(offsetMils) && offsetMils >= 0 ? offsetMils * MIL_TO_MM : 0.508;
        const drawPinNum = (tokens[5] ?? 'Y').toUpperCase();
        const drawPinName = (tokens[6] ?? 'Y').toUpperCase();

        current = {
          name,
          defRef,
          textOffsetMm,
          hidePinNumbers: drawPinNum === 'N',
          hidePinNames: drawPinName === 'N',
          fields: [],
          properties: {},
          fpFilters: [],
          aliases: [],
          unitPrimitives: new Map(),
        };
        inDraw = false;
        inFpList = false;
      }
      continue;
    }

    if (trimmed === 'ENDDEF') {
      results.push(...finalizeLegacySymbol(current));
      current = null;
      inDraw = false;
      inFpList = false;
      continue;
    }

    if (trimmed === '$FPLIST') {
      inFpList = true;
      continue;
    }
    if (trimmed === '$ENDFPLIST') {
      inFpList = false;
      continue;
    }
    if (inFpList) {
      current.fpFilters.push(trimmed);
      continue;
    }

    if (trimmed === 'DRAW') {
      inDraw = true;
      continue;
    }
    if (trimmed === 'ENDDRAW') {
      inDraw = false;
      continue;
    }

    if (inDraw) {
      const tokens = tokenizeLegacyLibLine(trimmed);
      const kind = tokens[0];
      if (kind === 'X' && tokens.length >= 12) {
        const pinName = tokens[1] ?? '~';
        const pinNum = tokens[2] ?? '';
        const xMm = (Number(tokens[3]) || 0) * MIL_TO_MM;
        const yMm = (Number(tokens[4]) || 0) * MIL_TO_MM;
        const lenMm = Math.max(0, (Number(tokens[5]) || 0) * MIL_TO_MM);
        const angle = legacyPinOrientToAngle(tokens[6]);
        const rawNumSz = Number(tokens[7]);
        const rawNameSz = Number(tokens[8]);
        const numSzMm = Number.isFinite(rawNumSz) && rawNumSz > 0 ? rawNumSz * MIL_TO_MM : 1.27;
        const nameSzMm = Number.isFinite(rawNameSz) && rawNameSz > 0 ? rawNameSz * MIL_TO_MM : 1.27;
        const unit = Number(tokens[9]);
        const dmg = Number(tokens[10]);
        const elecType = legacyPinElectricalType(tokens[11]);
        const { hidden, style } = legacyPinShape(tokens[12]);
        const hideAttr = hidden ? ' hide' : '';
        addUnitPrimitive(
          current,
          unit,
          dmg,
          `(pin ${elecType} ${style} (at ${fmt(xMm)} ${fmt(yMm)} ${angle}) (length ${fmt(lenMm)})${hideAttr} (name "${escapeSexprString(pinName)}" (effects (font (size ${fmt(nameSzMm)} ${fmt(nameSzMm)})))) (number "${escapeSexprString(pinNum)}" (effects (font (size ${fmt(numSzMm)} ${fmt(numSzMm)})))))`,
        );
      } else if (kind === 'S' && tokens.length >= 9) {
        const x1 = (Number(tokens[1]) || 0) * MIL_TO_MM;
        const y1 = (Number(tokens[2]) || 0) * MIL_TO_MM;
        const x2 = (Number(tokens[3]) || 0) * MIL_TO_MM;
        const y2 = (Number(tokens[4]) || 0) * MIL_TO_MM;
        const unit = Number(tokens[5]);
        const dmg = Number(tokens[6]);
        const penMils = Number(tokens[7]);
        const strokeW = Number.isFinite(penMils) && penMils > 0 ? penMils * MIL_TO_MM : 0.254;
        const fillType = legacyFillToSexpr(tokens[8]);
        addUnitPrimitive(
          current,
          unit,
          dmg,
          `(rectangle (start ${fmt(x1)} ${fmt(y1)}) (end ${fmt(x2)} ${fmt(y2)}) (stroke (width ${fmt(strokeW)}) (type default)) (fill (type ${fillType})))`,
        );
      } else if (kind === 'P' && tokens.length >= 6) {
        const count = Math.max(0, Math.floor(Number(tokens[1]) || 0));
        const unit = Number(tokens[2]);
        const dmg = Number(tokens[3]);
        const penMils = Number(tokens[4]);
        const strokeW = Number.isFinite(penMils) && penMils > 0 ? penMils * MIL_TO_MM : 0.254;
        const pts: string[] = [];
        for (let k = 0; k < count; k += 1) {
          const xi = 5 + k * 2;
          const yi = xi + 1;
          if (yi >= tokens.length) break;
          const px = (Number(tokens[xi]) || 0) * MIL_TO_MM;
          const py = (Number(tokens[yi]) || 0) * MIL_TO_MM;
          pts.push(`(xy ${fmt(px)} ${fmt(py)})`);
        }
        if (pts.length >= 2) {
          const fillType = legacyFillToSexpr(tokens[5 + count * 2]);
          addUnitPrimitive(
            current,
            unit,
            dmg,
            `(polyline (pts ${pts.join(' ')}) (stroke (width ${fmt(strokeW)}) (type default)) (fill (type ${fillType})))`,
          );
        }
      } else if (kind === 'C' && tokens.length >= 8) {
        const cx = (Number(tokens[1]) || 0) * MIL_TO_MM;
        const cy = (Number(tokens[2]) || 0) * MIL_TO_MM;
        const r = Math.abs(Number(tokens[3]) || 0) * MIL_TO_MM;
        const unit = Number(tokens[4]);
        const dmg = Number(tokens[5]);
        const penMils = Number(tokens[6]);
        const strokeW = Number.isFinite(penMils) && penMils > 0 ? penMils * MIL_TO_MM : 0.254;
        const fillType = legacyFillToSexpr(tokens[7]);
        addUnitPrimitive(
          current,
          unit,
          dmg,
          `(circle (center ${fmt(cx)} ${fmt(cy)}) (radius ${fmt(r)}) (stroke (width ${fmt(strokeW)}) (type default)) (fill (type ${fillType})))`,
        );
      } else if (kind === 'A' && tokens.length >= 10) {
        const cx = (Number(tokens[1]) || 0) * MIL_TO_MM;
        const cy = (Number(tokens[2]) || 0) * MIL_TO_MM;
        const r = Math.abs(Number(tokens[3]) || 0) * MIL_TO_MM;
        const startTenths = Number(tokens[4]) || 0;
        const endTenths = Number(tokens[5]) || 0;
        const unit = Number(tokens[6]);
        const dmg = Number(tokens[7]);
        const penMils = Number(tokens[8]);
        const strokeW = Number.isFinite(penMils) && penMils > 0 ? penMils * MIL_TO_MM : 0.254;
        const fillType = legacyFillToSexpr(tokens[9]);

        const a1 = ((startTenths / 10) * Math.PI) / 180;
        const a2 = ((endTenths / 10) * Math.PI) / 180;
        let delta = (a2 - a1) % (2 * Math.PI);
        if (delta > Math.PI) delta -= 2 * Math.PI;
        if (delta < -Math.PI) delta += 2 * Math.PI;

        const hasExplicitEndpoints =
          tokens.length >= 14 &&
          Number.isFinite(Number(tokens[10])) &&
          Number.isFinite(Number(tokens[11])) &&
          Number.isFinite(Number(tokens[12])) &&
          Number.isFinite(Number(tokens[13]));

        let sx: number;
        let sy: number;
        let mx: number;
        let my: number;
        let ex: number;
        let ey: number;

        if (hasExplicitEndpoints) {
          sx = Number(tokens[10]) * MIL_TO_MM;
          sy = Number(tokens[11]) * MIL_TO_MM;
          ex = Number(tokens[12]) * MIL_TO_MM;
          ey = Number(tokens[13]) * MIL_TO_MM;
          const angS = Math.atan2(sy - cy, sx - cx);
          const angE = Math.atan2(ey - cy, ex - cx);
          let expDelta = (angE - angS) % (2 * Math.PI);
          if (expDelta > Math.PI) expDelta -= 2 * Math.PI;
          if (expDelta < -Math.PI) expDelta += 2 * Math.PI;
          const midAng = angS + expDelta / 2;
          mx = cx + r * Math.cos(midAng);
          my = cy + r * Math.sin(midAng);
        } else {
          sx = cx + r * Math.cos(a1);
          sy = cy + r * Math.sin(a1);
          const midAng = a1 + delta / 2;
          mx = cx + r * Math.cos(midAng);
          my = cy + r * Math.sin(midAng);
          ex = cx + r * Math.cos(a1 + delta);
          ey = cy + r * Math.sin(a1 + delta);
        }

        addUnitPrimitive(
          current,
          unit,
          dmg,
          `(arc (start ${fmt(sx)} ${fmt(sy)}) (mid ${fmt(mx)} ${fmt(my)}) (end ${fmt(ex)} ${fmt(ey)}) (stroke (width ${fmt(strokeW)}) (type default)) (fill (type ${fillType})))`,
        );
      }
      continue;
    }

    const tokens = tokenizeLegacyLibLine(trimmed);
    const head = tokens[0] ?? '';
    if (head === 'ALIAS') {
      for (let idx = 1; idx < tokens.length; idx += 1) {
        if (tokens[idx]) {
          current.aliases.push(tokens[idx]);
        }
      }
      continue;
    }

    const fieldMatch = /^F(\d+)$/.exec(head);
    if (fieldMatch) {
      const fieldIdx = Number(fieldMatch[1]);
      const value = tokens[1] ?? '';
      const xMm = (Number(tokens[2]) || 0) * MIL_TO_MM;
      const yMm = (Number(tokens[3]) || 0) * MIL_TO_MM;
      const rawDim = Number(tokens[4]);
      const sizeMm = Number.isFinite(rawDim) && rawDim > 0 ? rawDim * MIL_TO_MM : 1.27;
      const angle = (tokens[5] ?? 'H').toUpperCase() === 'V' ? 90 : 0;
      const hidden = (tokens[6] ?? 'V').toUpperCase() === 'I';

      let key: string;
      if (fieldIdx === 0) key = 'Reference';
      else if (fieldIdx === 1) key = 'Value';
      else if (fieldIdx === 2) key = 'Footprint';
      else if (fieldIdx === 3) key = 'Datasheet';
      else {
        const trailingName = tokens.length >= 10 ? tokens[9]?.trim() : '';
        key = trailingName || `Field${fieldIdx}`;
      }

      if (!UNSAFE_KEYS.has(key)) {
        setSafeProp(current.properties, key, value);
        current.fields.push({
          key,
          value,
          xMm,
          yMm,
          sizeMm,
          angle,
          hidden,
        });
      }
    }
  }

  return results;
}

// ============================================================================
// 1c. Embedded Schematic Symbol Extractor (.kicad_sch -> lib_symbols)
// ============================================================================

export function extractLibSymbolsFromKiCadSch(text: string): ParsedKiCadSymbol[] {
  if (typeof text !== 'string' || !text.trim()) {
    return [];
  }

  let pos = skipWsAndComments(text, 0);
  if (pos >= text.length || text[pos] !== '(') {
    return [];
  }

  const rootEnd = findMatchingParen(text, pos);
  const rootTag = readAtom(text, pos + 1);
  if (!rootTag || rootTag.quoted || rootTag.value !== 'kicad_sch') {
    return [];
  }

  const extracted: ExtractedSymbolBlock[] = [];
  pos = rootTag.nextPos;
  while (pos < rootEnd - 1) {
    pos = skipWsAndComments(text, pos);
    if (pos >= rootEnd - 1 || text[pos] === ')') break;
    if (text[pos] === '(') {
      const childEnd = findMatchingParen(text, pos);
      const childTag = readAtom(text, pos + 1);
      if (childTag && !childTag.quoted && childTag.value === 'lib_symbols') {
        let symPos = childTag.nextPos;
        while (symPos < childEnd - 1) {
          symPos = skipWsAndComments(text, symPos);
          if (symPos >= childEnd - 1 || text[symPos] === ')') break;
          if (text[symPos] === '(') {
            const symEnd = findMatchingParen(text, symPos);
            const symTag = readAtom(text, symPos + 1);
            if (symTag && !symTag.quoted && symTag.value === 'symbol') {
              const nameTok = readAtom(text, symTag.nextPos);
              if (nameTok && nameTok.value) {
                extracted.push(
                  parseTopLevelSymbolBlock(text.slice(symPos, symEnd), nameTok.value),
                );
              }
            }
            symPos = symEnd;
          } else {
            const tok = readAtom(text, symPos);
            symPos = tok ? tok.nextPos : symPos + 1;
          }
        }
      }
      pos = childEnd;
    } else {
      const tok = readAtom(text, pos);
      pos = tok ? tok.nextPos : pos + 1;
    }
  }

  return finalizeExtractedSymbolBlocks(extracted);
}

// ============================================================================
// 2. KiCad Footprint Parser (.kicad_mod) & Bounds/SVG Helpers
// ============================================================================

interface FootprintPadInfo {
  padType: string;
  shape: string;
  x: number;
  y: number;
  angle: number;
  w: number;
  h: number;
  rratio: number;
  rectDeltaX: number;
  rectDeltaY: number;
  layers: string[];
  drill?: {
    oval: boolean;
    w: number;
    h: number;
    offsetX: number;
    offsetY: number;
  };
}

function parsePadNode(node: SexprList): FootprintPadInfo | null {
  // (pad "num" type shape (at x y [angle]) (size w h) ...)
  const padType = atomValue(node.items[2]) ?? 'smd';
  const shape = atomValue(node.items[3]) ?? 'rect';
  const atList = findChildList(node, 'at');
  const sizeList = findChildList(node, 'size');
  const at = readPoint(atList);
  const size = readPoint(sizeList);
  if (!at) return null;

  const w = size ? Math.abs(size.x) : 1;
  const h = size ? Math.abs(size.y) : w;

  const rratioList = findChildList(node, 'roundrect_rratio');
  const rratio = Math.max(0, Math.min(0.5, numValue(rratioList?.items[1]) ?? 0.25));

  const rectDeltaList = findChildList(node, 'rect_delta');
  const rectDeltaX = numValue(rectDeltaList?.items[1]) ?? 0;
  const rectDeltaY = numValue(rectDeltaList?.items[2]) ?? 0;

  const layersList = findChildList(node, 'layers');
  const layers: string[] = [];
  if (layersList) {
    for (let i = 1; i < layersList.items.length; i += 1) {
      const v = atomValue(layersList.items[i]);
      if (v) layers.push(v);
    }
  }

  let drill: FootprintPadInfo['drill'];
  const drillList = findChildList(node, 'drill');
  if (drillList && drillList.items.length > 1) {
    let idx = 1;
    let oval = false;
    const firstAtom = atomValue(drillList.items[idx]);
    if (firstAtom === 'oval') {
      oval = true;
      idx += 1;
    }
    const d1 = numValue(drillList.items[idx]);
    const d2 = numValue(drillList.items[idx + 1]);
    if (d1 !== null && d1 > 0) {
      const wDrill = Math.abs(d1);
      const hDrill = d2 !== null && d2 > 0 ? Math.abs(d2) : wDrill;
      if (d2 !== null && Math.abs(d2 - d1) > 1e-6) {
        oval = true;
      }
      const offsetList = findChildList(drillList, 'offset');
      const offset = readPoint(offsetList);
      drill = {
        oval,
        w: wDrill,
        h: hDrill,
        offsetX: offset?.x ?? 0,
        offsetY: offset?.y ?? 0,
      };
    }
  }

  return {
    padType,
    shape,
    x: at.x,
    y: at.y,
    angle: at.angle,
    w,
    h,
    rratio,
    rectDeltaX,
    rectDeltaY,
    layers,
    drill,
  };
}

function addPadBounds(bounds: ReturnType<typeof createBounds>, pad: FootprintPadInfo): void {
  const hw = pad.w / 2;
  const hh = pad.h / 2;
  if (pad.shape === 'circle') {
    const r = Math.min(hw, hh) || hw;
    bounds.addBox(pad.x - r, pad.y - r, pad.x + r, pad.y + r);
    return;
  }
  const rad = (-pad.angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const corners: Array<[number, number]> = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  for (const [dx, dy] of corners) {
    bounds.addPoint(pad.x + dx * cos - dy * sin, pad.y + dx * sin + dy * cos);
  }
}

interface ArcGeometry {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  cx: number;
  cy: number;
  r: number;
  largeArcFlag: 0 | 1;
  sweepFlag: 0 | 1;
  collinear: boolean;
  startAngle: number;
  deltaAngle: number; // signed in [-2PI, 2PI]
}

function positiveMod(val: number, mod: number): number {
  return ((val % mod) + mod) % mod;
}

function compute3PointArc(
  ax: number,
  ay: number,
  mx: number,
  my: number,
  bx: number,
  by: number,
): ArcGeometry {
  const d = 2 * (ax * (my - by) + mx * (by - ay) + bx * (ay - my));
  if (Math.abs(d) < 1e-6 || !Number.isFinite(d)) {
    return {
      ax,
      ay,
      bx,
      by,
      cx: (ax + bx) / 2,
      cy: (ay + by) / 2,
      r: 0,
      largeArcFlag: 0,
      sweepFlag: 0,
      collinear: true,
      startAngle: 0,
      deltaAngle: 0,
    };
  }
  const a2 = ax * ax + ay * ay;
  const m2 = mx * mx + my * my;
  const b2 = bx * bx + by * by;
  const cx = (a2 * (my - by) + m2 * (by - ay) + b2 * (ay - my)) / d;
  const cy = (a2 * (bx - mx) + m2 * (ax - bx) + b2 * (mx - ax)) / d;
  const r = Math.hypot(ax - cx, ay - cy);
  if (!Number.isFinite(r) || r < 1e-6 || r > 1e6) {
    return {
      ax,
      ay,
      bx,
      by,
      cx: (ax + bx) / 2,
      cy: (ay + by) / 2,
      r: 0,
      largeArcFlag: 0,
      sweepFlag: 0,
      collinear: true,
      startAngle: 0,
      deltaAngle: 0,
    };
  }
  const angA = Math.atan2(ay - cy, ax - cx);
  const angM = Math.atan2(my - cy, mx - cx);
  const angB = Math.atan2(by - cy, bx - cx);

  const dm = positiveMod(angM - angA, 2 * Math.PI);
  const db = positiveMod(angB - angA, 2 * Math.PI);

  if (dm < db) {
    return {
      ax,
      ay,
      bx,
      by,
      cx,
      cy,
      r,
      largeArcFlag: db > Math.PI ? 1 : 0,
      sweepFlag: 1,
      collinear: false,
      startAngle: angA,
      deltaAngle: db,
    };
  }
  const negSpan = 2 * Math.PI - db;
  return {
    ax,
    ay,
    bx,
    by,
    cx,
    cy,
    r,
    largeArcFlag: negSpan > Math.PI ? 1 : 0,
    sweepFlag: 0,
    collinear: false,
    startAngle: angA,
    deltaAngle: -negSpan,
  };
}

function isAngleOnArc(angle: number, startAngle: number, deltaAngle: number): boolean {
  if (Math.abs(deltaAngle) >= 2 * Math.PI - 1e-6) return true;
  if (deltaAngle >= 0) {
    return positiveMod(angle - startAngle, 2 * Math.PI) <= deltaAngle + 1e-6;
  }
  return positiveMod(startAngle - angle, 2 * Math.PI) <= -deltaAngle + 1e-6;
}

function addArcBounds(bounds: ReturnType<typeof createBounds>, arc: ArcGeometry): void {
  bounds.addPoint(arc.ax, arc.ay);
  bounds.addPoint(arc.bx, arc.by);
  if (arc.collinear) return;
  const cardinals: Array<[number, number, number]> = [
    [0, arc.cx + arc.r, arc.cy],
    [Math.PI / 2, arc.cx, arc.cy + arc.r],
    [Math.PI, arc.cx - arc.r, arc.cy],
    [-Math.PI / 2, arc.cx, arc.cy - arc.r],
  ];
  for (const [ang, px, py] of cardinals) {
    if (isAngleOnArc(ang, arc.startAngle, arc.deltaAngle)) {
      bounds.addPoint(px, py);
    }
  }
}

function extractGraphicWidth(node: SexprList, defaultWidth: number): number {
  const strokeList = findChildList(node, 'stroke');
  if (strokeList) {
    const wList = findChildList(strokeList, 'width');
    const w = numValue(wList?.items[1]);
    if (w !== null && w > 0) return w;
  }
  const widthList = findChildList(node, 'width');
  const legacyW = numValue(widthList?.items[1]);
  if (legacyW !== null && legacyW > 0) return legacyW;
  return defaultWidth;
}

function extractFillMode(node: SexprList): 'none' | 'background' | 'outline' {
  const fillList = findChildList(node, 'fill');
  if (!fillList) return 'none';
  const typeList = findChildList(fillList, 'type');
  if (typeList) {
    const t = atomValue(typeList.items[1]);
    if (t === 'background') return 'background';
    if (t === 'outline') return 'outline';
    return 'none';
  }
  const direct = atomValue(fillList.items[1]);
  if (direct === 'solid' || direct === 'yes') return 'outline';
  if (direct === 'background') return 'background';
  return 'none';
}

function parseModBody(
  root: SexprList,
  bounds: ReturnType<typeof createBounds>,
): {
  pads: FootprintPadInfo[];
  graphics: Array<{
    layer: string;
    svg: string;
    order: number;
  }>;
} {
  const pads: FootprintPadInfo[] = [];
  const graphics: Array<{ layer: string; svg: string; order: number }> = [];

  for (let i = 1; i < root.items.length; i += 1) {
    const item = root.items[i];
    if (item.type !== 'list') continue;
    const tag = listTag(item);
    if (!tag) continue;

    if (tag === 'pad') {
      const pad = parsePadNode(item);
      if (pad) {
        pads.push(pad);
        addPadBounds(bounds, pad);
      }
      continue;
    }

    if (
      tag === 'fp_line' ||
      tag === 'gr_line' ||
      tag === 'fp_rect' ||
      tag === 'gr_rect' ||
      tag === 'fp_circle' ||
      tag === 'gr_circle' ||
      tag === 'fp_arc' ||
      tag === 'gr_arc' ||
      tag === 'fp_poly' ||
      tag === 'gr_poly'
    ) {
      const layerList = findChildList(item, 'layer');
      const layer = atomValue(layerList?.items[1]) ?? 'F.SilkS';
      const color = footprintLayerColor(layer);
      const sw = Math.max(extractGraphicWidth(item, 0.12), 0.08);
      const order = layerOrder(layer);

      if (tag === 'fp_line' || tag === 'gr_line') {
        const s = readPoint(findChildList(item, 'start'));
        const e = readPoint(findChildList(item, 'end'));
        if (s && e) {
          bounds.addPoint(s.x, s.y);
          bounds.addPoint(e.x, e.y);
          graphics.push({
            layer,
            order,
            svg: `<line x1="${fmt(s.x)}" y1="${fmt(s.y)}" x2="${fmt(e.x)}" y2="${fmt(e.y)}" stroke="${color}" stroke-width="${fmt(sw)}" stroke-linecap="round"/>`,
          });
        }
      } else if (tag === 'fp_rect' || tag === 'gr_rect') {
        const s = readPoint(findChildList(item, 'start'));
        const e = readPoint(findChildList(item, 'end'));
        if (s && e) {
          const rx = Math.min(s.x, e.x);
          const ry = Math.min(s.y, e.y);
          const rw = Math.abs(e.x - s.x);
          const rh = Math.abs(e.y - s.y);
          bounds.addBox(rx, ry, rx + rw, ry + rh);
          const fillMode = extractFillMode(item);
          const fill = fillMode === 'outline' ? color : 'none';
          const fillOpacity = fillMode === 'outline' ? ' fill-opacity="0.2"' : '';
          graphics.push({
            layer,
            order,
            svg: `<rect x="${fmt(rx)}" y="${fmt(ry)}" width="${fmt(rw)}" height="${fmt(rh)}" fill="${fill}"${fillOpacity} stroke="${color}" stroke-width="${fmt(sw)}"/>`,
          });
        }
      } else if (tag === 'fp_circle' || tag === 'gr_circle') {
        const c = readPoint(findChildList(item, 'center'));
        const e = readPoint(findChildList(item, 'end'));
        const radiusVal = numValue(findChildList(item, 'radius')?.items[1]);
        if (c && (e || radiusVal !== null)) {
          const r = radiusVal !== null ? Math.abs(radiusVal) : Math.hypot(e!.x - c.x, e!.y - c.y);
          bounds.addBox(c.x - r, c.y - r, c.x + r, c.y + r);
          const fillMode = extractFillMode(item);
          const fill = fillMode === 'outline' ? color : 'none';
          const fillOpacity = fillMode === 'outline' ? ' fill-opacity="0.2"' : '';
          graphics.push({
            layer,
            order,
            svg: `<circle cx="${fmt(c.x)}" cy="${fmt(c.y)}" r="${fmt(r)}" fill="${fill}"${fillOpacity} stroke="${color}" stroke-width="${fmt(sw)}"/>`,
          });
        }
      } else if (tag === 'fp_arc' || tag === 'gr_arc') {
        const s = readPoint(findChildList(item, 'start'));
        const m = readPoint(findChildList(item, 'mid'));
        const e = readPoint(findChildList(item, 'end'));
        const angleVal = numValue(findChildList(item, 'angle')?.items[1]);
        if (s && m && e) {
          const arc = compute3PointArc(s.x, s.y, m.x, m.y, e.x, e.y);
          addArcBounds(bounds, arc);
          const d = arc.collinear
            ? `M ${fmt(arc.ax)} ${fmt(arc.ay)} L ${fmt(arc.bx)} ${fmt(arc.by)}`
            : `M ${fmt(arc.ax)} ${fmt(arc.ay)} A ${fmt(arc.r)} ${fmt(arc.r)} 0 ${arc.largeArcFlag} ${arc.sweepFlag} ${fmt(arc.bx)} ${fmt(arc.by)}`;
          graphics.push({
            layer,
            order,
            svg: `<path d="${d}" fill="none" stroke="${color}" stroke-width="${fmt(sw)}" stroke-linecap="round"/>`,
          });
        } else if (s && e && angleVal !== null) {
          // Legacy footprint arc: (start cx cy) (end sx sy) (angle deg)
          const r = Math.hypot(e.x - s.x, e.y - s.y);
          if (r > 1e-6) {
            const startAng = Math.atan2(e.y - s.y, e.x - s.x);
            const deltaRad = (angleVal * Math.PI) / 180;
            const endAng = startAng + deltaRad;
            const ex = s.x + r * Math.cos(endAng);
            const ey = s.y + r * Math.sin(endAng);
            const arc: ArcGeometry = {
              ax: e.x,
              ay: e.y,
              bx: ex,
              by: ey,
              cx: s.x,
              cy: s.y,
              r,
              largeArcFlag: Math.abs(angleVal) > 180 ? 1 : 0,
              sweepFlag: angleVal >= 0 ? 1 : 0,
              collinear: false,
              startAngle: startAng,
              deltaAngle: deltaRad,
            };
            addArcBounds(bounds, arc);
            graphics.push({
              layer,
              order,
              svg: `<path d="M ${fmt(arc.ax)} ${fmt(arc.ay)} A ${fmt(r)} ${fmt(r)} 0 ${arc.largeArcFlag} ${arc.sweepFlag} ${fmt(ex)} ${fmt(ey)}" fill="none" stroke="${color}" stroke-width="${fmt(sw)}" stroke-linecap="round"/>`,
            });
          }
        }
      } else if (tag === 'fp_poly' || tag === 'gr_poly') {
        const ptsList = findChildList(item, 'pts');
        if (ptsList) {
          const pts: Array<{ x: number; y: number }> = [];
          for (let j = 1; j < ptsList.items.length; j += 1) {
            const ptNode = ptsList.items[j];
            if (ptNode.type === 'list' && listTag(ptNode) === 'xy') {
              const p = readPoint(ptNode);
              if (p) {
                pts.push({ x: p.x, y: p.y });
                bounds.addPoint(p.x, p.y);
              }
            }
          }
          if (pts.length >= 2) {
            const ptsStr = pts.map((p) => `${fmt(p.x)},${fmt(p.y)}`).join(' ');
            const fillMode = extractFillMode(item);
            const fill = fillMode === 'outline' ? color : 'none';
            const fillOpacity = fillMode === 'outline' ? ' fill-opacity="0.2"' : '';
            graphics.push({
              layer,
              order,
              svg: `<polygon points="${ptsStr}" fill="${fill}"${fillOpacity} stroke="${color}" stroke-width="${fmt(sw)}" stroke-linejoin="round"/>`,
            });
          }
        }
      }
    }
  }

  return { pads, graphics };
}

function footprintLayerColor(layer: string): string {
  const norm = layer.trim();
  if (norm === 'F.Cu' || norm === '*.Cu') return '#e06c75';
  if (norm === 'B.Cu') return '#5c9ce6';
  if (norm === 'F.SilkS' || norm === 'F.Silkscreen' || norm === 'B.SilkS' || norm === 'B.Silkscreen') {
    return '#f5d76e';
  }
  if (norm === 'F.Fab' || norm === 'B.Fab') return '#7f91a5';
  if (norm === 'F.CrtYd' || norm === 'B.CrtYd') return '#b589d6';
  return '#7f91a5';
}

function layerOrder(layer: string): number {
  const norm = layer.trim();
  if (norm === 'F.CrtYd' || norm === 'B.CrtYd') return 0;
  if (norm === 'F.Fab' || norm === 'B.Fab') return 1;
  if (norm === 'B.Cu') return 2;
  if (norm === 'F.Cu' || norm === '*.Cu') return 3;
  if (norm === 'F.SilkS' || norm === 'F.Silkscreen' || norm === 'B.SilkS' || norm === 'B.Silkscreen') {
    return 4;
  }
  return 2;
}

export function parseKiCadMod(text: string, libraryName?: string): ParsedKiCadFootprint | null {
  if (typeof text !== 'string' || !text.trim()) {
    return null;
  }
  const roots = parseSexprNodes(text);
  const root = roots.find((n): n is SexprList => {
    const tag = listTag(n);
    return tag === 'footprint' || tag === 'module';
  });
  if (!root) {
    return null;
  }

  const name = atomValue(root.items[1]) ?? 'Footprint';
  let description = '';
  let tags = '';
  let mount: ParsedKiCadFootprint['mount'] = 'other';
  const customProps: Record<string, string> = {};

  for (let i = 1; i < root.items.length; i += 1) {
    const item = root.items[i];
    if (item.type !== 'list') continue;
    const tag = listTag(item);
    if (!tag) continue;

    if (tag === 'descr') {
      description = atomValue(item.items[1]) ?? '';
    } else if (tag === 'tags') {
      const parts: string[] = [];
      for (let j = 1; j < item.items.length; j += 1) {
        const v = atomValue(item.items[j]);
        if (v) parts.push(v);
      }
      tags = parts.join(' ');
    } else if (tag === 'attr') {
      for (let j = 1; j < item.items.length; j += 1) {
        const v = atomValue(item.items[j]);
        if (v === 'smd') {
          mount = 'smd';
        } else if (v === 'through_hole' && mount !== 'smd') {
          mount = 'through_hole';
        }
      }
    } else if (tag === 'property') {
      const key = atomValue(item.items[1]);
      const val = atomValue(item.items[2]);
      if (key && val !== null) {
        setSafeProp(customProps, key, val);
      }
    } else if (tag === 'fp_text') {
      const kind = atomValue(item.items[1]);
      const val = atomValue(item.items[2]);
      if (kind === 'reference' && val !== null && customProps.Reference === undefined) {
        setSafeProp(customProps, 'Reference', val);
      } else if (kind === 'value' && val !== null && customProps.Value === undefined) {
        setSafeProp(customProps, 'Value', val);
      }
    }
  }

  const boundsTracker = createBounds();
  const { pads } = parseModBody(root, boundsTracker);

  if (mount === 'other' && pads.length > 0) {
    if (pads.some((p) => p.padType === 'thru_hole')) {
      mount = 'through_hole';
    } else if (pads.some((p) => p.padType === 'smd')) {
      mount = 'smd';
    }
  }

  const resolvedDescription = description || customProps.Description || '';
  const resolvedLib = libraryName && libraryName.trim() ? libraryName.trim() : 'Local';

  const properties: Record<string, string> = {};
  for (const [k, v] of Object.entries(customProps)) {
    setSafeProp(properties, k, v);
  }
  setSafeProp(properties, 'Description', resolvedDescription);
  setSafeProp(properties, 'Tags', tags);
  setSafeProp(properties, 'Mount', mount);
  setSafeProp(properties, 'Pads', String(pads.length));
  setSafeProp(properties, 'Library', resolvedLib);

  return {
    name,
    description: resolvedDescription,
    tags,
    mount,
    padCount: pads.length,
    bounds: boundsTracker.box,
    properties,
    sexpr: text,
  };
}

// ============================================================================
// 3. KiCad Library Table Parser (sym-lib-table / fp-lib-table)
// ============================================================================

const VALID_LIB_TABLE_ROOTS = new Set([
  'sym_lib_table',
  'fp_lib_table',
  'design_block_lib_table',
]);

export function parseKiCadLibTable(text: string): KiCadLibTableEntry[] {
  if (typeof text !== 'string' || !text.trim()) {
    return [];
  }
  try {
    const roots = parseSexprNodes(text);
    const root = roots.find((n): n is SexprList => {
      const tag = listTag(n);
      return tag !== null && VALID_LIB_TABLE_ROOTS.has(tag);
    });
    if (!root) {
      return [];
    }

    const entries: KiCadLibTableEntry[] = [];
    for (let i = 1; i < root.items.length; i += 1) {
      const item = root.items[i];
      if (item.type !== 'list' || listTag(item) !== 'lib') continue;

      const name = atomValue(findChildList(item, 'name')?.items[1]) ?? '';
      if (!name) continue;
      const type = atomValue(findChildList(item, 'type')?.items[1]) ?? '';
      const uri = atomValue(findChildList(item, 'uri')?.items[1]) ?? '';
      const descr = atomValue(findChildList(item, 'descr')?.items[1]) ?? '';
      const optionsNode = findChildList(item, 'options');
      const options = optionsNode ? atomValue(optionsNode.items[1]) ?? undefined : undefined;

      const disabledNode = findChildList(item, 'disabled');
      let disabled: boolean | undefined;
      if (disabledNode) {
        const flagVal = atomValue(disabledNode.items[1]);
        if (flagVal === null) {
          disabled = true;
        } else {
          const lower = flagVal.toLowerCase();
          disabled = lower !== 'false' && lower !== '0' && lower !== 'no';
        }
      }

      const entry: KiCadLibTableEntry = {
        name,
        type,
        uri,
        descr,
      };
      if (options !== undefined) {
        entry.options = options;
      }
      if (disabled !== undefined) {
        entry.disabled = disabled;
      }
      entries.push(entry);
    }
    return entries;
  } catch {
    return [];
  }
}

// ============================================================================
// 4. Symbol SVG Preview Renderer
// ============================================================================

function hasHideFlag(node: SexprList | undefined): boolean {
  if (!node) return false;
  for (let i = 1; i < node.items.length; i += 1) {
    const item = node.items[i];
    if (item.type === 'atom' && !item.quoted && item.value === 'hide') {
      return true;
    }
    if (item.type === 'list') {
      const tag = listTag(item);
      if (tag === 'hide') {
        const val = atomValue(item.items[1]);
        if (val === null || val === 'yes' || val === 'true' || val === '1') {
          return true;
        }
      } else if (tag === 'effects') {
        if (hasHideFlag(item)) {
          return true;
        }
      }
    }
  }
  return false;
}

function collectTopLevelSymbolsFromAst(text: string): SexprList[] {
  const roots = parseSexprNodes(text);
  const out: SexprList[] = [];
  for (const root of roots) {
    if (root.type !== 'list') continue;
    const tag = listTag(root);
    if (tag === 'symbol') {
      out.push(root);
    } else if (tag === 'kicad_symbol_lib') {
      for (let i = 1; i < root.items.length; i += 1) {
        const child = root.items[i];
        if (child.type === 'list' && listTag(child) === 'symbol') {
          out.push(child);
        }
      }
    }
  }
  return out;
}

export function renderSymbolSvgPreview(
  sexpr: string,
  parentSexpr?: string,
  symbolName?: string,
): string | null {
  if (typeof sexpr !== 'string' || !sexpr.trim()) {
    return null;
  }

  const symbolMap = new Map<string, SexprList>();
  if (typeof parentSexpr === 'string' && parentSexpr.trim()) {
    for (const sym of collectTopLevelSymbolsFromAst(parentSexpr)) {
      const name = atomValue(sym.items[1]);
      if (name) {
        symbolMap.set(name, sym);
      }
    }
  }

  const primarySymbols = collectTopLevelSymbolsFromAst(sexpr);
  if (primarySymbols.length === 0) {
    return null;
  }
  for (const sym of primarySymbols) {
    const name = atomValue(sym.items[1]);
    if (name) {
      symbolMap.set(name, sym);
    }
  }

  let target: SexprList | undefined;
  if (symbolName && symbolMap.has(symbolName)) {
    target = symbolMap.get(symbolName);
  } else {
    const extendedParents = new Set<string>();
    for (const sym of primarySymbols) {
      const ext = atomValue(findChildList(sym, 'extends')?.items[1]);
      if (ext) {
        extendedParents.add(ext);
      }
    }
    for (let i = primarySymbols.length - 1; i >= 0; i -= 1) {
      const name = atomValue(primarySymbols[i].items[1]) ?? '';
      if (!extendedParents.has(name)) {
        target = primarySymbols[i];
        break;
      }
    }
    if (!target) {
      target = primarySymbols[primarySymbols.length - 1];
    }
  }

  if (!target) {
    return null;
  }

  // Build inheritance chain [...ancestors, target]
  const chain: SexprList[] = [];
  const visited = new Set<string>();
  const collectChain = (cur: SexprList) => {
    const curName = atomValue(cur.items[1]) ?? '';
    if (curName && visited.has(curName)) return;
    if (curName) visited.add(curName);
    const ext = atomValue(findChildList(cur, 'extends')?.items[1]);
    if (ext) {
      const parent = symbolMap.get(ext);
      if (parent) {
        collectChain(parent);
      }
    }
    chain.push(cur);
  };
  collectChain(target);

  // Symbol-level pin_numbers / pin_names visibility
  let hidePinNumbers = false;
  let hidePinNames = false;
  for (const sym of chain) {
    const pinNums = findChildList(sym, 'pin_numbers');
    if (pinNums) {
      hidePinNumbers = hasHideFlag(pinNums);
    }
    const pinNames = findChildList(sym, 'pin_names');
    if (pinNames) {
      hidePinNames = hasHideFlag(pinNames);
    }
  }

  // Gather primitive containers from unit 0 / unit 1 (convert 0 or 1), or direct primitives
  const containers: SexprList[] = [];
  for (const sym of chain) {
    const subUnits = findChildLists(sym, 'symbol');
    let hasStandardSubUnits = false;
    for (const sub of subUnits) {
      const subName = atomValue(sub.items[1]) ?? '';
      const m = /_(\d+)_(\d+)$/.exec(subName);
      if (m) {
        hasStandardSubUnits = true;
        const unit = Number(m[1]);
        const convert = Number(m[2]);
        if ((unit === 0 || unit === 1) && (convert === 0 || convert === 1)) {
          containers.push(sub);
        }
      }
    }
    if (!hasStandardSubUnits) {
      containers.push(sym);
      for (const sub of subUnits) {
        containers.push(sub);
      }
    }
  }

  const bounds = createBounds();
  const bodyElements: string[] = [];
  const pinElements: string[] = [];
  const textElements: string[] = [];

  for (const container of containers) {
    for (let i = 1; i < container.items.length; i += 1) {
      const item = container.items[i];
      if (item.type !== 'list') continue;
      const tag = listTag(item);
      if (!tag) continue;

      if (tag === 'rectangle') {
        const s = readPoint(findChildList(item, 'start'));
        const e = readPoint(findChildList(item, 'end'));
        if (s && e) {
          const sx1 = s.x;
          const sy1 = -s.y;
          const sx2 = e.x;
          const sy2 = -e.y;
          const rx = Math.min(sx1, sx2);
          const ry = Math.min(sy1, sy2);
          const rw = Math.abs(sx2 - sx1);
          const rh = Math.abs(sy2 - sy1);
          const sw = Math.max(extractGraphicWidth(item, 0.254), 0.16);
          const fillMode = extractFillMode(item);
          const fill =
            fillMode === 'background' ? '#162028' : fillMode === 'outline' ? '#f0c674' : 'none';
          bounds.addBox(rx, ry, rx + rw, ry + rh);
          bodyElements.push(
            `<rect x="${fmt(rx)}" y="${fmt(ry)}" width="${fmt(rw)}" height="${fmt(rh)}" fill="${fill}" stroke="#f0c674" stroke-width="${fmt(sw)}"/>`,
          );
        }
      } else if (tag === 'polyline') {
        const ptsList = findChildList(item, 'pts');
        if (ptsList) {
          const pts: Array<{ x: number; y: number }> = [];
          for (let j = 1; j < ptsList.items.length; j += 1) {
            const ptNode = ptsList.items[j];
            if (ptNode.type === 'list' && listTag(ptNode) === 'xy') {
              const p = readPoint(ptNode);
              if (p) {
                const sx = p.x;
                const sy = -p.y;
                pts.push({ x: sx, y: sy });
                bounds.addPoint(sx, sy);
              }
            }
          }
          if (pts.length >= 2) {
            const sw = Math.max(extractGraphicWidth(item, 0.254), 0.16);
            const fillMode = extractFillMode(item);
            const fill =
              fillMode === 'background' ? '#162028' : fillMode === 'outline' ? '#f0c674' : 'none';
            const ptsStr = pts.map((p) => `${fmt(p.x)},${fmt(p.y)}`).join(' ');
            const isClosed =
              pts.length >= 3 &&
              Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 1e-4;
            if (fill !== 'none' || isClosed) {
              bodyElements.push(
                `<polygon points="${ptsStr}" fill="${fill}" stroke="#f0c674" stroke-width="${fmt(sw)}" stroke-linejoin="round"/>`,
              );
            } else {
              bodyElements.push(
                `<polyline points="${ptsStr}" fill="none" stroke="#f0c674" stroke-width="${fmt(sw)}" stroke-linecap="round" stroke-linejoin="round"/>`,
              );
            }
          }
        }
      } else if (tag === 'circle') {
        const c = readPoint(findChildList(item, 'center'));
        const r = numValue(findChildList(item, 'radius')?.items[1]);
        if (c && r !== null) {
          const cx = c.x;
          const cy = -c.y;
          const rad = Math.abs(r);
          const sw = Math.max(extractGraphicWidth(item, 0.254), 0.16);
          const fillMode = extractFillMode(item);
          const fill =
            fillMode === 'background' ? '#162028' : fillMode === 'outline' ? '#f0c674' : 'none';
          bounds.addBox(cx - rad, cy - rad, cx + rad, cy + rad);
          bodyElements.push(
            `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(rad)}" fill="${fill}" stroke="#f0c674" stroke-width="${fmt(sw)}"/>`,
          );
        }
      } else if (tag === 'arc') {
        const s = readPoint(findChildList(item, 'start'));
        const m = readPoint(findChildList(item, 'mid'));
        const e = readPoint(findChildList(item, 'end'));
        if (s && m && e) {
          const arc = compute3PointArc(s.x, -s.y, m.x, -m.y, e.x, -e.y);
          const sw = Math.max(extractGraphicWidth(item, 0.254), 0.16);
          const fillMode = extractFillMode(item);
          const fill =
            fillMode === 'background' ? '#162028' : fillMode === 'outline' ? '#f0c674' : 'none';
          addArcBounds(bounds, arc);
          const d = arc.collinear
            ? `M ${fmt(arc.ax)} ${fmt(arc.ay)} L ${fmt(arc.bx)} ${fmt(arc.by)}`
            : `M ${fmt(arc.ax)} ${fmt(arc.ay)} A ${fmt(arc.r)} ${fmt(arc.r)} 0 ${arc.largeArcFlag} ${arc.sweepFlag} ${fmt(arc.bx)} ${fmt(arc.by)}`;
          bodyElements.push(
            `<path d="${d}" fill="${fill}" stroke="#f0c674" stroke-width="${fmt(sw)}" stroke-linecap="round"/>`,
          );
        }
      } else if (tag === 'pin') {
        if (hasHideFlag(item)) {
          continue;
        }
        const at = readPoint(findChildList(item, 'at'));
        const len = numValue(findChildList(item, 'length')?.items[1]) ?? 2.54;
        if (!at) continue;

        const rad = (at.angle * Math.PI) / 180;
        const dx = Math.cos(rad);
        const dy = Math.sin(rad);

        // Tip (x, y) -> body end (x + len*cos, y + len*sin), then flip Y for SVG
        const tx = at.x;
        const ty = -at.y;
        const ex = at.x + len * dx;
        const ey = -(at.y + len * dy);

        bounds.addPoint(tx, ty);
        bounds.addPoint(ex, ey);
        pinElements.push(
          `<line x1="${fmt(tx)}" y1="${fmt(ty)}" x2="${fmt(ex)}" y2="${fmt(ey)}" stroke="#81e1bf" stroke-width="0.254" stroke-linecap="round"/>`,
        );

        const nameNode = findChildList(item, 'name');
        const pinName = atomValue(nameNode?.items[1]) ?? '';
        const nameHidden = hidePinNames || hasHideFlag(nameNode) || pinName === '' || pinName === '~';

        const numberNode = findChildList(item, 'number');
        const pinNumber = atomValue(numberNode?.items[1]) ?? '';
        const numberHidden =
          hidePinNumbers || hasHideFlag(numberNode) || pinNumber === '' || pinNumber === '~';

        const isVertical = Math.abs(Math.sin(rad)) > Math.abs(Math.cos(rad));

        if (!numberHidden) {
          const mx = (tx + ex) / 2;
          const my = (ty + ey) / 2;
          if (isVertical) {
            const nx = mx - 0.55;
            const ny = my;
            textElements.push(
              `<text x="${fmt(nx)}" y="${fmt(ny)}" fill="#f0c674" font-family="monospace" font-size="1.1" text-anchor="middle" dominant-baseline="central" transform="rotate(-90 ${fmt(nx)} ${fmt(ny)})">${escapeXml(pinNumber)}</text>`,
            );
          } else {
            const nx = mx;
            const ny = my - 0.55;
            textElements.push(
              `<text x="${fmt(nx)}" y="${fmt(ny)}" fill="#f0c674" font-family="monospace" font-size="1.1" text-anchor="middle" dominant-baseline="auto">${escapeXml(pinNumber)}</text>`,
            );
          }
        }

        if (!nameHidden) {
          // Place pin name slightly inside body from (ex, ey) along pin direction (dx, -dy)
          const labelX = ex + dx * 0.7;
          const labelY = ey - dy * 0.7;
          if (isVertical) {
            const anchor = dy > 0 ? 'start' : 'end';
            textElements.push(
              `<text x="${fmt(labelX)}" y="${fmt(labelY)}" fill="#6ec1e4" font-family="monospace" font-size="1.15" text-anchor="${anchor}" dominant-baseline="central" transform="rotate(-90 ${fmt(labelX)} ${fmt(labelY)})">${escapeXml(pinName)}</text>`,
            );
          } else {
            const anchor = dx >= 0 ? 'start' : 'end';
            textElements.push(
              `<text x="${fmt(labelX)}" y="${fmt(labelY)}" fill="#6ec1e4" font-family="monospace" font-size="1.15" text-anchor="${anchor}" dominant-baseline="central">${escapeXml(pinName)}</text>`,
            );
          }
        }
      }
    }
  }

  const box = bounds.box;
  if (!box || (bodyElements.length === 0 && pinElements.length === 0)) {
    return null;
  }

  const spanX = Math.max(box.maxX - box.minX, 1);
  const spanY = Math.max(box.maxY - box.minY, 1);
  const margin = Math.max(1.8, Math.max(spanX, spanY) * 0.16);
  const vx = box.minX - margin;
  const vy = box.minY - margin;
  const vw = box.maxX - box.minX + 2 * margin;
  const vh = box.maxY - box.minY + 2 * margin;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(vx)} ${fmt(vy)} ${fmt(vw)} ${fmt(vh)}">`,
    `<rect x="${fmt(vx)}" y="${fmt(vy)}" width="${fmt(vw)}" height="${fmt(vh)}" fill="#0d1318"/>`,
    ...bodyElements,
    ...pinElements,
    ...textElements,
    '</svg>',
  ].join('');
}

// ============================================================================
// 5. Footprint SVG Preview Renderer
// ============================================================================

function renderPadSvg(pad: FootprintPadInfo): string {
  let color = '#e06c75';
  if (pad.padType === 'np_thru_hole') {
    color = '#7f91a5';
  } else if (pad.layers.length > 0) {
    const hasFront = pad.layers.some((l) => l === 'F.Cu' || l === '*.Cu');
    const hasBack = pad.layers.some((l) => l === 'B.Cu');
    if (hasFront) {
      color = '#e06c75';
    } else if (hasBack) {
      color = '#5c9ce6';
    }
  }

  const transform =
    Math.abs(pad.angle) > 1e-6
      ? ` transform="rotate(${fmt(-pad.angle)} ${fmt(pad.x)} ${fmt(pad.y)})"`
      : '';

  const x0 = pad.x - pad.w / 2;
  const y0 = pad.y - pad.h / 2;
  let shapeSvg = '';

  if (pad.shape === 'circle') {
    const r = Math.min(pad.w, pad.h) / 2;
    shapeSvg = `<circle cx="${fmt(pad.x)}" cy="${fmt(pad.y)}" r="${fmt(r)}" fill="${color}"${transform}/>`;
  } else if (pad.shape === 'oval') {
    const r = Math.min(pad.w, pad.h) / 2;
    shapeSvg = `<rect x="${fmt(x0)}" y="${fmt(y0)}" width="${fmt(pad.w)}" height="${fmt(pad.h)}" rx="${fmt(r)}" ry="${fmt(r)}" fill="${color}"${transform}/>`;
  } else if (pad.shape === 'roundrect') {
    const r = Math.min(pad.w, pad.h) * pad.rratio;
    shapeSvg = `<rect x="${fmt(x0)}" y="${fmt(y0)}" width="${fmt(pad.w)}" height="${fmt(pad.h)}" rx="${fmt(r)}" ry="${fmt(r)}" fill="${color}"${transform}/>`;
  } else if (pad.shape === 'trapezoid') {
    const dx = pad.rectDeltaX / 2;
    const dy = pad.rectDeltaY / 2;
    const p1 = `${fmt(x0 - dy)},${fmt(y0 - dx)}`;
    const p2 = `${fmt(x0 + pad.w + dy)},${fmt(y0 + dx)}`;
    const p3 = `${fmt(x0 + pad.w - dy)},${fmt(y0 + pad.h - dx)}`;
    const p4 = `${fmt(x0 + dy)},${fmt(y0 + pad.h + dx)}`;
    shapeSvg = `<polygon points="${p1} ${p2} ${p3} ${p4}" fill="${color}"${transform}/>`;
  } else {
    shapeSvg = `<rect x="${fmt(x0)}" y="${fmt(y0)}" width="${fmt(pad.w)}" height="${fmt(pad.h)}" fill="${color}"${transform}/>`;
  }

  let drillSvg = '';
  if (pad.drill && (pad.padType === 'thru_hole' || pad.padType === 'np_thru_hole' || pad.drill.w > 0)) {
    const cx = pad.x + pad.drill.offsetX;
    const cy = pad.y + pad.drill.offsetY;
    if (!pad.drill.oval || Math.abs(pad.drill.w - pad.drill.h) < 1e-6) {
      drillSvg = `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(pad.drill.w / 2)}" fill="#0d1318"${transform}/>`;
    } else {
      const rx = Math.min(pad.drill.w, pad.drill.h) / 2;
      drillSvg = `<rect x="${fmt(cx - pad.drill.w / 2)}" y="${fmt(cy - pad.drill.h / 2)}" width="${fmt(pad.drill.w)}" height="${fmt(pad.drill.h)}" rx="${fmt(rx)}" ry="${fmt(rx)}" fill="#0d1318"${transform}/>`;
    }
  }

  return `${shapeSvg}${drillSvg}`;
}

export function renderFootprintSvgPreview(sexpr: string): string | null {
  if (typeof sexpr !== 'string' || !sexpr.trim()) {
    return null;
  }

  const roots = parseSexprNodes(sexpr);
  const root = roots.find((n): n is SexprList => {
    const tag = listTag(n);
    return tag === 'footprint' || tag === 'module';
  });
  if (!root) {
    return null;
  }

  const bounds = createBounds();
  const { pads, graphics } = parseModBody(root, bounds);
  const box = bounds.box;
  if (!box || (pads.length === 0 && graphics.length === 0)) {
    return null;
  }

  const sortedGraphics = [...graphics].sort((a, b) => a.order - b.order);
  const bgGraphics = sortedGraphics.filter((g) => g.order < 3).map((g) => g.svg);
  const fgGraphics = sortedGraphics.filter((g) => g.order >= 3).map((g) => g.svg);
  const padSvgs = pads.map(renderPadSvg);

  const spanX = Math.max(box.maxX - box.minX, 0.5);
  const spanY = Math.max(box.maxY - box.minY, 0.5);
  const margin = Math.max(0.8, Math.max(spanX, spanY) * 0.14);
  const vx = box.minX - margin;
  const vy = box.minY - margin;
  const vw = box.maxX - box.minX + 2 * margin;
  const vh = box.maxY - box.minY + 2 * margin;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(vx)} ${fmt(vy)} ${fmt(vw)} ${fmt(vh)}">`,
    `<rect x="${fmt(vx)}" y="${fmt(vy)}" width="${fmt(vw)}" height="${fmt(vh)}" fill="#0d1318"/>`,
    ...bgGraphics,
    ...padSvgs,
    ...fgGraphics,
    '</svg>',
  ].join('');
}
