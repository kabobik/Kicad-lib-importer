import type {
  KiCadLibraryPayload,
  LibraryFieldDef,
  LibraryProvider,
  LibraryRecord,
} from '@kicad-web-gui/protocol';

type PreviewKind = 'diode' | 'resistor' | 'capacitor' | 'inductor' | 'led' | 'regulator' | 'ic' | 'connector';

interface InternalPartDef {
  record: LibraryRecord;
  previewKind: PreviewKind;
  symbolData?: string;
  footprintData?: string;
}

const decoder = new TextDecoder();

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  throw err;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderSymbolSvg(kind: PreviewKind, name: string, refPrefix: string): string {
  const label = escapeXml(name);
  const ref = escapeXml(`${refPrefix}?`);
  let body = '';
  switch (kind) {
    case 'diode':
    case 'led':
      body = [
        '<line x1="16" y1="40" x2="38" y2="40" stroke="#84cb9d" stroke-width="2"/>',
        '<polygon points="38,28 38,52 60,40" fill="none" stroke="#e3c78a" stroke-width="2"/>',
        '<line x1="60" y1="27" x2="60" y2="53" stroke="#e3c78a" stroke-width="2.5"/>',
        '<line x1="60" y1="40" x2="84" y2="40" stroke="#84cb9d" stroke-width="2"/>',
        kind === 'diode'
          ? '<polyline points="56,27 60,27 60,24" fill="none" stroke="#e3c78a" stroke-width="1.6"/>'
          : '<line x1="56" y1="22" x2="64" y2="14" stroke="#81e1bf" stroke-width="1.5"/>',
      ].join('');
      break;
    case 'resistor':
      body = [
        '<line x1="14" y1="40" x2="30" y2="40" stroke="#84cb9d" stroke-width="2"/>',
        '<rect x="30" y="31" width="40" height="18" fill="none" stroke="#e3c78a" stroke-width="2"/>',
        '<line x1="70" y1="40" x2="86" y2="40" stroke="#84cb9d" stroke-width="2"/>',
      ].join('');
      break;
    case 'capacitor':
      body = [
        '<line x1="16" y1="40" x2="45" y2="40" stroke="#84cb9d" stroke-width="2"/>',
        '<line x1="45" y1="25" x2="45" y2="55" stroke="#e3c78a" stroke-width="2.5"/>',
        '<line x1="55" y1="25" x2="55" y2="55" stroke="#e3c78a" stroke-width="2.5"/>',
        '<line x1="55" y1="40" x2="84" y2="40" stroke="#84cb9d" stroke-width="2"/>',
      ].join('');
      break;
    case 'inductor':
      body = [
        '<line x1="14" y1="40" x2="26" y2="40" stroke="#84cb9d" stroke-width="2"/>',
        '<path d="M26 40 A6 6 0 0 1 38 40 A6 6 0 0 1 50 40 A6 6 0 0 1 62 40 A6 6 0 0 1 74 40" fill="none" stroke="#e3c78a" stroke-width="2"/>',
        '<line x1="74" y1="40" x2="86" y2="40" stroke="#84cb9d" stroke-width="2"/>',
      ].join('');
      break;
    case 'connector':
      body = [
        '<rect x="28" y="20" width="44" height="40" fill="#19232a" stroke="#e3c78a" stroke-width="2"/>',
        '<line x1="14" y1="30" x2="28" y2="30" stroke="#84cb9d" stroke-width="2"/>',
        '<line x1="14" y1="40" x2="28" y2="40" stroke="#84cb9d" stroke-width="2"/>',
        '<line x1="14" y1="50" x2="28" y2="50" stroke="#84cb9d" stroke-width="2"/>',
        '<circle cx="36" cy="30" r="2.2" fill="#e3c78a"/>',
        '<circle cx="36" cy="40" r="2.2" fill="#e3c78a"/>',
        '<circle cx="36" cy="50" r="2.2" fill="#e3c78a"/>',
      ].join('');
      break;
    case 'regulator':
    case 'ic':
    default:
      body = [
        '<rect x="26" y="18" width="48" height="44" fill="#19232a" stroke="#e3c78a" stroke-width="2"/>',
        '<line x1="12" y1="28" x2="26" y2="28" stroke="#84cb9d" stroke-width="2"/>',
        '<line x1="12" y1="40" x2="26" y2="40" stroke="#84cb9d" stroke-width="2"/>',
        '<line x1="12" y1="52" x2="26" y2="52" stroke="#84cb9d" stroke-width="2"/>',
        '<line x1="74" y1="28" x2="88" y2="28" stroke="#84cb9d" stroke-width="2"/>',
        '<line x1="74" y1="52" x2="88" y2="52" stroke="#84cb9d" stroke-width="2"/>',
      ].join('');
      break;
  }

  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 80" width="100" height="80">',
    '<rect width="100" height="80" rx="4" fill="#10161b"/>',
    `<text x="50" y="12" text-anchor="middle" fill="#b8d9e3" font-family="monospace" font-size="8">${ref}</text>`,
    body,
    `<text x="50" y="73" text-anchor="middle" fill="#a1adb8" font-family="monospace" font-size="7.5">${label.slice(0, 18)}</text>`,
    '</svg>',
  ].join('');
}

function renderFootprintSvg(kind: PreviewKind, footprintLibId: string): string {
  const fpLabel = escapeXml((footprintLibId.split(':')[1] || footprintLibId).slice(0, 18));
  let pads = '';
  if (kind === 'resistor' || kind === 'capacitor' || kind === 'inductor' || kind === 'led') {
    pads = [
      '<rect x="22" y="26" width="56" height="28" fill="none" stroke="#c9d9bf" stroke-width="1"/>',
      '<rect x="26" y="31" width="14" height="18" rx="2" fill="#e17e73"/>',
      '<rect x="60" y="31" width="14" height="18" rx="2" fill="#e17e73"/>',
    ].join('');
  } else if (kind === 'diode') {
    if (footprintLibId.includes('TO-252')) {
      pads = [
        '<rect x="26" y="20" width="48" height="36" fill="none" stroke="#c9d9bf" stroke-width="1"/>',
        '<rect x="33" y="22" width="34" height="20" rx="2" fill="#e17e73"/>',
        '<rect x="32" y="48" width="10" height="14" rx="1.5" fill="#e17e73"/>',
        '<rect x="58" y="48" width="10" height="14" rx="1.5" fill="#e17e73"/>',
      ].join('');
    } else {
      pads = [
        '<rect x="26" y="24" width="48" height="32" fill="none" stroke="#c9d9bf" stroke-width="1"/>',
        '<rect x="30" y="46" width="10" height="12" rx="1.5" fill="#e17e73"/>',
        '<rect x="60" y="46" width="10" height="12" rx="1.5" fill="#e17e73"/>',
        '<rect x="45" y="22" width="10" height="12" rx="1.5" fill="#e17e73"/>',
      ].join('');
    }
  } else if (kind === 'regulator') {
    pads = [
      '<rect x="28" y="24" width="44" height="32" fill="none" stroke="#c9d9bf" stroke-width="1"/>',
      '<rect x="22" y="28" width="12" height="6" rx="1" fill="#e17e73"/>',
      '<rect x="22" y="37" width="12" height="6" rx="1" fill="#e17e73"/>',
      '<rect x="22" y="46" width="12" height="6" rx="1" fill="#e17e73"/>',
      '<rect x="66" y="28" width="12" height="6" rx="1" fill="#e17e73"/>',
      '<rect x="66" y="46" width="12" height="6" rx="1" fill="#e17e73"/>',
    ].join('');
  } else {
    pads = [
      '<rect x="26" y="18" width="48" height="44" fill="none" stroke="#c9d9bf" stroke-width="1"/>',
      '<rect x="18" y="23" width="10" height="4" rx="1" fill="#e17e73"/>',
      '<rect x="18" y="31" width="10" height="4" rx="1" fill="#e17e73"/>',
      '<rect x="18" y="39" width="10" height="4" rx="1" fill="#e17e73"/>',
      '<rect x="18" y="47" width="10" height="4" rx="1" fill="#e17e73"/>',
      '<rect x="72" y="23" width="10" height="4" rx="1" fill="#e17e73"/>',
      '<rect x="72" y="31" width="10" height="4" rx="1" fill="#e17e73"/>',
      '<rect x="72" y="39" width="10" height="4" rx="1" fill="#e17e73"/>',
      '<rect x="72" y="47" width="10" height="4" rx="1" fill="#e17e73"/>',
    ].join('');
  }

  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 80" width="100" height="80">',
    '<rect width="100" height="80" rx="4" fill="#10161b"/>',
    '<rect x="16" y="14" width="68" height="52" fill="none" stroke="#5c716c" stroke-dasharray="2 2" stroke-width="0.8"/>',
    pads,
    `<text x="50" y="75" text-anchor="middle" fill="#a1adb8" font-family="monospace" font-size="7">${fpLabel}</text>`,
    '</svg>',
  ].join('');
}

function escapeSexprString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildDefaultSymbolSexpr(record: LibraryRecord): string {
  const rawSymId = record.symbolLibId || record.id || record.name || 'Part';
  const bareSymName = rawSymId.split(':').at(-1)?.trim() || 'Part';
  const symName = escapeSexprString(bareSymName);
  const refPrefix = escapeSexprString(record.refPrefix || 'U');
  const value = escapeSexprString(record.name || bareSymName);
  const footprint = escapeSexprString(record.footprintLibId || '');
  return [
    '(kicad_symbol_lib',
    '\t(version 20251024)',
    '\t(generator "kicad_web_gui")',
    '\t(generator_version "10.0")',
    `\t(symbol "${symName}"`,
    `\t\t(property "Reference" "${refPrefix}" (at 0 2.54 0) (effects (font (size 1.27 1.27))))`,
    `\t\t(property "Value" "${value}" (at 0 -2.54 0) (effects (font (size 1.27 1.27))))`,
    `\t\t(property "Footprint" "${footprint}" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))`,
    `\t\t(symbol "${symName}_1_1"`,
    '\t\t\t(rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none)))',
    '\t\t)',
    '\t)',
    ')',
  ].join('\n');
}

function buildDefaultFootprintSexpr(record: LibraryRecord): string {
  const fpName = escapeSexprString(record.footprintLibId || record.name || 'Footprint');
  const refPrefix = escapeSexprString(record.refPrefix || 'U');
  const value = escapeSexprString(record.name || 'Footprint');
  return [
    `(footprint "${fpName}"`,
    '\t(version 20260206)',
    '\t(generator "kicad_web_gui")',
    '\t(generator_version "10.0")',
    '\t(layer "F.Cu")',
    `\t(property "Reference" "${refPrefix}**" (at 0 -3 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))`,
    `\t(property "Value" "${value}" (at 0 3 0) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))`,
    '\t(pad "1" smd roundrect (at -1 0) (size 0.9 1.0) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))',
    '\t(pad "2" smd roundrect (at 1 0) (size 0.9 1.0) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))',
    ')',
  ].join('\n');
}

interface ExtractedSymbolBlock {
  name: string;
  rawBlock: string;
  extendsName?: string;
  properties: Map<string, string>;
}

function skipSexprWsAndComments(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ';') {
      while (i < text.length && text[i] !== '\n') {
        i++;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    break;
  }
  return i;
}

function readSexprAtomOrString(
  text: string,
  pos: number,
): { value: string; quoted: boolean; nextPos: number } | null {
  const start = skipSexprWsAndComments(text, pos);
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
      i++;
    }
    return { value: out, quoted: true, nextPos: i };
  }
  if (ch === '(' || ch === ')') {
    return null;
  }
  let i = start;
  while (i < text.length && !/[\s()";]/.test(text[i])) {
    i++;
  }
  return { value: text.slice(start, i), quoted: false, nextPos: i };
}

function findMatchingSexprParen(text: string, openPos: number): number {
  let depth = 0;
  let i = openPos;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      i++;
      while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === ';') {
      while (i < text.length && text[i] !== '\n') {
        i++;
      }
      continue;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    }
    i++;
  }
  return text.length;
}

function parseTopLevelSymbolBlock(rawBlock: string, name: string): ExtractedSymbolBlock {
  const properties = new Map<string, string>();
  let extendsName: string | undefined;

  const headTag = readSexprAtomOrString(rawBlock, 1);
  const nameTok = headTag ? readSexprAtomOrString(rawBlock, headTag.nextPos) : null;
  let p = nameTok ? nameTok.nextPos : rawBlock.length;

  while (p < rawBlock.length - 1) {
    p = skipSexprWsAndComments(rawBlock, p);
    if (p >= rawBlock.length - 1 || rawBlock[p] === ')') break;
    if (rawBlock[p] === '(') {
      const end = findMatchingSexprParen(rawBlock, p);
      const childTag = readSexprAtomOrString(rawBlock, p + 1);
      if (childTag && !childTag.quoted) {
        if (childTag.value === 'property') {
          const keyTok = readSexprAtomOrString(rawBlock, childTag.nextPos);
          const valTok = keyTok ? readSexprAtomOrString(rawBlock, keyTok.nextPos) : null;
          if (keyTok && valTok) {
            properties.set(keyTok.value, valTok.value);
          }
        } else if (childTag.value === 'extends') {
          const extTok = readSexprAtomOrString(rawBlock, childTag.nextPos);
          if (extTok && extTok.value) {
            extendsName = extTok.value;
          }
        }
      }
      p = end;
    } else {
      const tok = readSexprAtomOrString(rawBlock, p);
      p = tok ? tok.nextPos : p + 1;
    }
  }

  return { name, rawBlock, extendsName, properties };
}

function extractSymbolBlocksFromKicadSym(text: string): ExtractedSymbolBlock[] {
  const blocks: ExtractedSymbolBlock[] = [];
  let pos = skipSexprWsAndComments(text, 0);
  if (pos >= text.length || text[pos] !== '(') return blocks;

  const rootEnd = findMatchingSexprParen(text, pos);
  const rootTag = readSexprAtomOrString(text, pos + 1);
  if (!rootTag || rootTag.quoted) return blocks;

  if (rootTag.value === 'symbol') {
    const nameTok = readSexprAtomOrString(text, rootTag.nextPos);
    if (nameTok && nameTok.value && !/_\d+_\d+$/.test(nameTok.value)) {
      blocks.push(parseTopLevelSymbolBlock(text.slice(pos, rootEnd), nameTok.value));
    }
    return blocks;
  }

  if (rootTag.value !== 'kicad_symbol_lib') return blocks;

  pos = rootTag.nextPos;
  while (pos < rootEnd - 1) {
    pos = skipSexprWsAndComments(text, pos);
    if (pos >= rootEnd - 1 || text[pos] === ')') break;
    if (text[pos] === '(') {
      const childEnd = findMatchingSexprParen(text, pos);
      const childTag = readSexprAtomOrString(text, pos + 1);
      if (childTag && !childTag.quoted && childTag.value === 'symbol') {
        const nameTok = readSexprAtomOrString(text, childTag.nextPos);
        if (nameTok && nameTok.value && !/_\d+_\d+$/.test(nameTok.value)) {
          blocks.push(parseTopLevelSymbolBlock(text.slice(pos, childEnd), nameTok.value));
        }
      }
      pos = childEnd;
    } else {
      const tok = readSexprAtomOrString(text, pos);
      pos = tok ? tok.nextPos : pos + 1;
    }
  }

  return blocks;
}

function buildWrappedSymbolLibSexpr(
  symBlock: ExtractedSymbolBlock,
  blocksByName: ReadonlyMap<string, ExtractedSymbolBlock>,
): string {
  const ordered: ExtractedSymbolBlock[] = [];
  const visited = new Set<string>();
  const collectAncestors = (cur: ExtractedSymbolBlock) => {
    if (visited.has(cur.name)) return;
    visited.add(cur.name);
    if (cur.extendsName) {
      const parent = blocksByName.get(cur.extendsName);
      if (parent) {
        collectAncestors(parent);
      }
    }
    ordered.push(cur);
  };
  collectAncestors(symBlock);

  return [
    '(kicad_symbol_lib',
    '\t(version 20251024)',
    '\t(generator "kicad_web_gui")',
    '\t(generator_version "10.0")',
    ...ordered.map((b) => `\t${b.rawBlock}`),
    ')',
  ].join('\n');
}

function matchesQuery(
  record: LibraryRecord,
  params: { search?: string; filters?: Record<string, string> },
): boolean {
  if (params.filters) {
    for (const [key, expected] of Object.entries(params.filters)) {
      if (!expected) continue;
      const actual = record.fields[key] ?? '';
      if (actual.toLocaleLowerCase() !== expected.toLocaleLowerCase()) {
        return false;
      }
    }
  }
  const q = params.search?.trim().toLocaleLowerCase();
  if (!q) return true;
  const haystack = [
    record.id,
    record.name,
    record.refPrefix,
    record.symbolLibId ?? '',
    record.footprintLibId ?? '',
    ...Object.values(record.fields),
  ]
    .join(' ')
    .toLocaleLowerCase();
  return haystack.includes(q);
}

function inferPreviewKind(name: string, refPrefix: string): PreviewKind {
  const lower = name.toLocaleLowerCase();
  if (refPrefix === 'D' || lower.includes('diode') || lower.includes('schottky')) {
    return lower.includes('led') ? 'led' : 'diode';
  }
  if (refPrefix === 'R' || lower.includes('res') || lower.startsWith('r_')) return 'resistor';
  if (refPrefix === 'C' || lower.includes('cap') || lower.startsWith('c_')) return 'capacitor';
  if (refPrefix === 'L' || lower.includes('ind')) return 'inductor';
  if (refPrefix === 'J' || lower.includes('conn') || lower.includes('usb')) return 'connector';
  if (lower.includes('reg') || lower.includes('ldo') || lower.includes('ap2112') || lower.includes('1117')) {
    return 'regulator';
  }
  return 'ic';
}

const STANDARD_PARTS: Array<{
  id: string;
  name: string;
  refPrefix: string;
  footprintLibId: string;
  previewKind: PreviewKind;
  fields: Record<string, string>;
}> = [
  {
    id: 'Device:R',
    name: '10 kΩ',
    refPrefix: 'R',
    footprintLibId: 'Resistor_SMD:R_0603_1608Metric',
    previewKind: 'resistor',
    fields: {
      Description: 'Resistor, 10 kΩ, 0603, 1%',
      'Part Number': 'R_0603_10K',
      ElementType: 'Passives',
      ElementSubType: 'Resistors',
      Type: '0603',
      'Power/Voltage': '0.1 W / 50 V',
      Footprint: 'Resistor_SMD:R_0603_1608Metric',
      Scope: 'Standard',
    },
  },
  {
    id: 'Device:C',
    name: '100 nF',
    refPrefix: 'C',
    footprintLibId: 'Capacitor_SMD:C_0603_1608Metric',
    previewKind: 'capacitor',
    fields: {
      Description: 'MLCC Capacitor, 100 nF, X7R, 50 V',
      'Part Number': 'C_0603_100N',
      ElementType: 'Passives',
      ElementSubType: 'Capacitors',
      Type: '0603',
      'Power/Voltage': '50 V',
      Footprint: 'Capacitor_SMD:C_0603_1608Metric',
      Scope: 'Standard',
    },
  },
  {
    id: 'Device:L',
    name: '4.7 µH',
    refPrefix: 'L',
    footprintLibId: 'Inductor_SMD:L_0805_2012Metric',
    previewKind: 'inductor',
    fields: {
      Description: 'Power Inductor, 4.7 µH, shielded',
      'Part Number': 'L_0805_4U7',
      ElementType: 'Passives',
      ElementSubType: 'Inductors',
      Type: '0805',
      'Power/Voltage': '1.2 A',
      Footprint: 'Inductor_SMD:L_0805_2012Metric',
      Scope: 'Standard',
    },
  },
  {
    id: 'Device:LED',
    name: 'LED Green',
    refPrefix: 'D',
    footprintLibId: 'LED_SMD:LED_0603_1608Metric',
    previewKind: 'led',
    fields: {
      Description: 'Status LED, Green, 0603',
      'Part Number': 'LED_0603_G',
      ElementType: 'Diodes',
      ElementSubType: 'LED',
      Type: '0603',
      'Power/Voltage': '20 mA / 2.1 V',
      Footprint: 'LED_SMD:LED_0603_1608Metric',
      Scope: 'Standard',
    },
  },
  {
    id: 'Regulator_Linear:AP2112K-3.3',
    name: 'AP2112K-3.3',
    refPrefix: 'U',
    footprintLibId: 'Package_TO_SOT_SMD:SOT-23-5',
    previewKind: 'regulator',
    fields: {
      Description: 'LDO Voltage Regulator, 3.3 V, 600 mA',
      'Part Number': 'AP2112K-3.3TRG1',
      ElementType: 'Semiconductors',
      ElementSubType: 'Regulators',
      Type: 'SOT-23-5',
      'Power/Voltage': '3.3 V / 600 mA',
      Footprint: 'Package_TO_SOT_SMD:SOT-23-5',
      Scope: 'Standard',
    },
  },
  {
    id: 'MCU_ST_STM32F0:STM32F072CBTx',
    name: 'STM32F072CBT6',
    refPrefix: 'U',
    footprintLibId: 'Package_QFP:LQFP-48_7x7mm_P0.5mm',
    previewKind: 'ic',
    fields: {
      Description: 'ARM Cortex-M0 MCU, 128 KB Flash, USB',
      'Part Number': 'STM32F072CBT6',
      ElementType: 'Semiconductors',
      ElementSubType: 'Microcontrollers',
      Type: 'LQFP-48',
      'Power/Voltage': '3.3 V',
      Footprint: 'Package_QFP:LQFP-48_7x7mm_P0.5mm',
      Scope: 'Standard',
    },
  },
  {
    id: 'Connector_USB:USB_C_Receptacle_USB2.0',
    name: 'USB-C 2.0',
    refPrefix: 'J',
    footprintLibId: 'Connector_USB:USB_C_Receptacle_GCT_USB4105-xx-A',
    previewKind: 'connector',
    fields: {
      Description: 'USB Type-C 2.0 16-pin SMD Receptacle',
      'Part Number': 'USB4105-GF-A',
      ElementType: 'Connectors',
      ElementSubType: 'USB',
      Type: 'SMD-16P',
      'Power/Voltage': '5 V / 3 A',
      Footprint: 'Connector_USB:USB_C_Receptacle_GCT_USB4105-xx-A',
      Scope: 'Standard',
    },
  },
];

export class StandardLibraryProvider implements LibraryProvider {
  readonly id = 'standard-libs';
  readonly label = 'Standard & Project Libraries';
  readonly scope = 'project' as const;

  constructor(
    private readonly getProjectFiles?: () => ReadonlyMap<string, Uint8Array> | undefined,
  ) {}

  async listFields(): Promise<LibraryFieldDef[]> {
    return [
      { id: 'Description', label: 'Description', groupable: false, defaultVisible: true },
      { id: 'Part Number', label: 'Part Number', groupable: false, defaultVisible: true },
      { id: 'ElementType', label: 'ElementType', groupable: true, defaultVisible: false },
      { id: 'ElementSubType', label: 'ElementSubType', groupable: true, defaultVisible: false },
      { id: 'Type', label: 'Type', groupable: true, defaultVisible: false },
      { id: 'Power/Voltage', label: 'Power/Voltage', groupable: true, defaultVisible: false },
      { id: 'Footprint', label: 'Footprint', groupable: false, defaultVisible: false },
      { id: 'Scope', label: 'Scope', groupable: true, defaultVisible: false },
    ];
  }

  async query(
    params: { search?: string; filters?: Record<string, string>; limit?: number },
    signal?: AbortSignal,
  ): Promise<LibraryRecord[]> {
    throwIfAborted(signal);
    const catalog = this.collectAllParts();
    const matched = catalog
      .map((item) => item.record)
      .filter((rec) => matchesQuery(rec, params));
    const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : matched.length;
    return matched.slice(0, limit);
  }

  async getPreview(
    recordId: string,
    signal?: AbortSignal,
  ): Promise<{ symbolSvg?: string; footprintSvg?: string }> {
    throwIfAborted(signal);
    const part = this.findPart(recordId);
    if (!part) {
      throw new Error(`Library record not found: ${recordId}`);
    }
    return {
      symbolSvg: renderSymbolSvg(part.previewKind, part.record.name, part.record.refPrefix),
      footprintSvg: renderFootprintSvg(
        part.previewKind,
        part.record.footprintLibId || part.record.name,
      ),
    };
  }

  async resolvePayload(recordId: string, signal?: AbortSignal): Promise<KiCadLibraryPayload> {
    throwIfAborted(signal);
    const part = this.findPart(recordId);
    if (!part) {
      throw new Error(`Library record not found: ${recordId}`);
    }
    const { record } = part;
    return {
      recordId: record.id,
      name: record.name,
      refPrefix: record.refPrefix,
      symbolLibId: record.symbolLibId,
      footprintLibId: record.footprintLibId,
      fields: { ...record.fields },
      symbolData: part.symbolData ?? buildDefaultSymbolSexpr(record),
      footprintData: part.footprintData ?? buildDefaultFootprintSexpr(record),
    };
  }

  private findPart(recordId: string): InternalPartDef | undefined {
    return this.collectAllParts().find((item) => item.record.id === recordId);
  }

  private collectAllParts(): InternalPartDef[] {
    const parts: InternalPartDef[] = STANDARD_PARTS.map((entry) => ({
      previewKind: entry.previewKind,
      record: {
        id: entry.id,
        providerId: this.id,
        name: entry.name,
        refPrefix: entry.refPrefix,
        symbolLibId: entry.id,
        footprintLibId: entry.footprintLibId,
        fields: { ...entry.fields },
      },
    }));

    const projectFiles = this.getProjectFiles?.();
    if (!projectFiles) {
      return parts;
    }

    const seen = new Set(parts.map((p) => p.record.id));
    for (const [path, bytes] of projectFiles) {
      if (/\.kicad_sym$/i.test(path)) {
        const text = decoder.decode(bytes);
        const libName = (path.split('/').at(-1) ?? path).replace(/\.kicad_sym$/i, '');
        const extractedBlocks = extractSymbolBlocksFromKicadSym(text);
        const blocksByName = new Map<string, ExtractedSymbolBlock>();
        for (const blk of extractedBlocks) {
          if (!blocksByName.has(blk.name)) {
            blocksByName.set(blk.name, blk);
          }
        }
        const resolveProp = (blk: ExtractedSymbolBlock, key: string): string | undefined => {
          const seenProps = new Set<string>();
          let cur: ExtractedSymbolBlock | undefined = blk;
          while (cur && !seenProps.has(cur.name)) {
            seenProps.add(cur.name);
            const val = cur.properties.get(key);
            if (val !== undefined) return val;
            cur = cur.extendsName ? blocksByName.get(cur.extendsName) : undefined;
          }
          return undefined;
        };

        for (const blk of extractedBlocks) {
          const symName = blk.name;
          const id = `Project:${libName}:${symName}`;
          if (seen.has(id)) continue;
          seen.add(id);

          const rawRef = resolveProp(blk, 'Reference')?.trim() || '';
          const refPrefix = rawRef.replace(/\?+$/, '') || 'U';
          const value = resolveProp(blk, 'Value')?.trim() || symName;
          const footprint = resolveProp(blk, 'Footprint')?.trim() || '';
          const desc =
            resolveProp(blk, 'Description')?.trim() ||
            resolveProp(blk, 'ki_description')?.trim() ||
            `Project symbol from ${path}`;
          const symbolData = buildWrappedSymbolLibSexpr(blk, blocksByName);

          parts.push({
            previewKind: inferPreviewKind(symName, refPrefix),
            symbolData,
            record: {
              id,
              providerId: this.id,
              name: symName,
              refPrefix,
              symbolLibId: `${libName}:${symName}`,
              ...(footprint ? { footprintLibId: footprint } : {}),
              fields: {
                Description: desc,
                Value: value,
                'Part Number': value,
                ElementType: 'Project',
                ElementSubType: 'Symbols',
                Type: libName,
                'Power/Voltage': '',
                Footprint: footprint,
                Scope: 'Project',
              },
            },
          });
        }
      } else if (/\.kicad_mod$/i.test(path)) {
        const text = decoder.decode(bytes);
        const fpName = (path.split('/').at(-1) ?? path).replace(/\.kicad_mod$/i, '');
        const id = `ProjectFP:${fpName}`;
        if (seen.has(id)) continue;
        seen.add(id);
        parts.push({
          previewKind: inferPreviewKind(fpName, 'U'),
          footprintData: text,
          record: {
            id,
            providerId: this.id,
            name: fpName,
            refPrefix: 'U',
            footprintLibId: fpName,
            fields: {
              Description: `Project footprint from ${path}`,
              'Part Number': fpName,
              ElementType: 'Project',
              ElementSubType: 'Footprints',
              Type: fpName,
              'Power/Voltage': '',
              Footprint: fpName,
              Scope: 'Project',
            },
          },
        });
      }
    }

    return parts;
  }
}

const LIBSQL_SEED_PARTS: Array<{
  id: string;
  name: string;
  refPrefix: string;
  symbolLibId: string;
  footprintLibId: string;
  previewKind: PreviewKind;
  fields: Record<string, string>;
}> = [
  {
    id: 'LibSql:MBRD835LG',
    name: 'MBRD835LG',
    refPrefix: 'D',
    symbolLibId: 'Device:D_Schottky',
    footprintLibId: 'Package_TO_SOT_SMD:TO-252-3_TabPin2',
    previewKind: 'diode',
    fields: {
      Description: 'Диод Шоттки, 35 В, 8 А',
      'Part Number': 'MBRD835LG',
      ElementType: 'Диоды',
      ElementSubType: 'Шоттки',
      Type: 'DPAK',
      'Power/Voltage': '35 В / 8 А',
      код_компонента: '00-00412891',
      Datasheet: 'https://www.onsemi.com/pdf/datasheet/mbrd835lt4-d.pdf',
    },
  },
  {
    id: 'LibSql:BAS40',
    name: 'BAS40',
    refPrefix: 'D',
    symbolLibId: 'Device:D_Schottky',
    footprintLibId: 'Package_TO_SOT_SMD:SOT-23',
    previewKind: 'diode',
    fields: {
      Description: 'Диод Шоттки, 40 В',
      'Part Number': 'BAS40',
      ElementType: 'Диоды',
      ElementSubType: 'Шоттки',
      Type: 'SOT-23',
      'Power/Voltage': '40 В',
      код_компонента: '00-00381044',
      Datasheet: 'https://www.nxp.com/docs/en/data-sheet/BAS40_SERIES.pdf',
    },
  },
  {
    id: 'LibSql:B340A',
    name: 'B340A',
    refPrefix: 'D',
    symbolLibId: 'Device:D_Schottky',
    footprintLibId: 'Diode_SMD:D_SMA',
    previewKind: 'diode',
    fields: {
      Description: 'Диод Шоттки, 40 В, 3 А',
      'Part Number': 'B340A-13-F',
      ElementType: 'Диоды',
      ElementSubType: 'Шоттки',
      Type: 'SMA',
      'Power/Voltage': '40 В / 3 А',
      код_компонента: '00-00419205',
      Datasheet: 'https://www.diodes.com/assets/Datasheets/ds30891.pdf',
    },
  },
  {
    id: 'LibSql:R_10K_0603',
    name: '10 kΩ',
    refPrefix: 'R',
    symbolLibId: 'Device:R',
    footprintLibId: 'Resistor_SMD:R_0603_1608Metric',
    previewKind: 'resistor',
    fields: {
      Description: 'Резистор, 10 кОм, 1%',
      'Part Number': 'RC0603FR-0710KL',
      ElementType: 'Пассивные',
      ElementSubType: 'Резисторы',
      Type: '0603',
      'Power/Voltage': '0,1 Вт',
      код_компонента: '00-00104512',
      Datasheet: 'https://www.yageo.com/upload/media/product/productsearch/datasheet/rchip/PYu-RC_Group_51_RoHS_L_12.pdf',
    },
  },
  {
    id: 'LibSql:R_1K_0603',
    name: '1 kΩ',
    refPrefix: 'R',
    symbolLibId: 'Device:R',
    footprintLibId: 'Resistor_SMD:R_0603_1608Metric',
    previewKind: 'resistor',
    fields: {
      Description: 'Резистор, 1 кОм, 1%',
      'Part Number': 'RC0603FR-071KL',
      ElementType: 'Пассивные',
      ElementSubType: 'Резисторы',
      Type: '0603',
      'Power/Voltage': '0,1 Вт',
      код_компонента: '00-00104501',
      Datasheet: 'https://www.yageo.com/upload/media/product/productsearch/datasheet/rchip/PYu-RC_Group_51_RoHS_L_12.pdf',
    },
  },
  {
    id: 'LibSql:C_100N_0603',
    name: '100 nF',
    refPrefix: 'C',
    symbolLibId: 'Device:C',
    footprintLibId: 'Capacitor_SMD:C_0603_1608Metric',
    previewKind: 'capacitor',
    fields: {
      Description: 'Конденсатор, 100 нФ, X7R',
      'Part Number': 'CL10B104KB8NNNC',
      ElementType: 'Пассивные',
      ElementSubType: 'Конденсаторы',
      Type: '0603',
      'Power/Voltage': '50 В',
      код_компонента: '00-00210884',
      Datasheet: 'https://product.samsungsem.com/mlcc/CL10B104KB8NNN.pdf',
    },
  },
  {
    id: 'LibSql:C_10U_0805',
    name: '10 µF',
    refPrefix: 'C',
    symbolLibId: 'Device:C',
    footprintLibId: 'Capacitor_SMD:C_0805_2012Metric',
    previewKind: 'capacitor',
    fields: {
      Description: 'Конденсатор, 10 мкФ, X5R',
      'Part Number': 'GRM21BR61E106KA73L',
      ElementType: 'Пассивные',
      ElementSubType: 'Конденсаторы',
      Type: '0805',
      'Power/Voltage': '25 В',
      код_компонента: '00-00211309',
      Datasheet: 'https://search.murata.co.jp/Ceramy/image/img/A01X/G101/ENG/GRM21BR61E106KA73-01.pdf',
    },
  },
  {
    id: 'LibSql:AP2112K-3.3',
    name: 'AP2112K-3.3',
    refPrefix: 'U',
    symbolLibId: 'Regulator_Linear:AP2112K-3.3',
    footprintLibId: 'Package_TO_SOT_SMD:SOT-23-5',
    previewKind: 'regulator',
    fields: {
      Description: 'Стабилизатор 3,3 В, LDO, 600 мА',
      'Part Number': 'AP2112K-3.3TRG1',
      ElementType: 'Полупроводники',
      ElementSubType: 'Стабилизаторы',
      Type: 'SOT-23-5',
      'Power/Voltage': '3,3 В / 600 мА',
      код_компонента: '00-00501122',
      Datasheet: 'https://www.diodes.com/assets/Datasheets/AP2112.pdf',
    },
  },
  {
    id: 'LibSql:AMS1117-3.3',
    name: 'AMS1117-3.3',
    refPrefix: 'U',
    symbolLibId: 'Regulator_Linear:AMS1117-3.3',
    footprintLibId: 'Package_TO_SOT_SMD:SOT-223-3_TabPin2',
    previewKind: 'regulator',
    fields: {
      Description: 'Линейный стабилизатор 3,3 В, 1 А',
      'Part Number': 'AMS1117-3.3',
      ElementType: 'Полупроводники',
      ElementSubType: 'Стабилизаторы',
      Type: 'SOT-223',
      'Power/Voltage': '3,3 В / 1 А',
      код_компонента: '00-00501908',
      Datasheet: 'http://www.advanced-monolithic.com/pdf/ds1117.pdf',
    },
  },
];

export interface KicadDblLibraryConfig {
  meta?: { version?: number };
  name?: string;
  description?: string;
  libraries?: Array<{
    name: string;
    table?: string;
    key?: string;
    symbols?: string;
    footprints?: string;
    fields?: Array<{
      column: string;
      name: string;
      visible_on_add?: boolean;
      visible_in_chooser?: boolean;
    }>;
  }>;
}

export class SqliteDblLibraryProvider implements LibraryProvider {
  readonly id = 'sqlite-dbl';
  readonly label = 'LibSql';
  readonly scope = 'global' as const;

  private readonly parts: InternalPartDef[] = [];
  private readonly extraFields: LibraryFieldDef[] = [];

  constructor(dblConfig?: string | Uint8Array | KicadDblLibraryConfig) {
    for (const item of LIBSQL_SEED_PARTS) {
      this.parts.push({
        previewKind: item.previewKind,
        record: {
          id: item.id,
          providerId: this.id,
          name: item.name,
          refPrefix: item.refPrefix,
          symbolLibId: item.symbolLibId,
          footprintLibId: item.footprintLibId,
          fields: { ...item.fields },
        },
      });
    }
    if (dblConfig) {
      this.loadDblConfig(dblConfig);
    }
  }

  loadDblConfig(input: string | Uint8Array | KicadDblLibraryConfig): void {
    const rawText = input instanceof Uint8Array ? decoder.decode(input) : input;
    const parsed: KicadDblLibraryConfig =
      typeof rawText === 'string' ? (JSON.parse(rawText) as KicadDblLibraryConfig) : rawText;

    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.libraries)) {
      throw new Error('Invalid .kicad_dbl configuration: missing libraries array.');
    }

    const baseFieldIds = new Set([
      'Description',
      'Part Number',
      'ElementType',
      'ElementSubType',
      'Type',
      'Power/Voltage',
      'код_компонента',
      'Datasheet',
    ]);
    for (const lib of parsed.libraries) {
      if (!Array.isArray(lib.fields)) continue;
      for (const field of lib.fields) {
        if (!field.name || baseFieldIds.has(field.name)) continue;
        baseFieldIds.add(field.name);
        this.extraFields.push({
          id: field.name,
          label: field.name,
          groupable: true,
          defaultVisible: Boolean(field.visible_in_chooser),
        });
      }
    }
  }

  addRecords(records: LibraryRecord[]): void {
    for (const rec of records) {
      const idx = this.parts.findIndex((p) => p.record.id === rec.id);
      const entry: InternalPartDef = {
        previewKind: inferPreviewKind(rec.name, rec.refPrefix),
        record: { ...rec, providerId: this.id, fields: { ...rec.fields } },
      };
      if (idx >= 0) {
        this.parts[idx] = entry;
      } else {
        this.parts.push(entry);
      }
    }
  }

  async listFields(): Promise<LibraryFieldDef[]> {
    return [
      { id: 'Description', label: 'Description', groupable: false, defaultVisible: true },
      { id: 'Part Number', label: 'Part Number', groupable: false, defaultVisible: true },
      { id: 'ElementType', label: 'ElementType', groupable: true, defaultVisible: false },
      { id: 'ElementSubType', label: 'ElementSubType', groupable: true, defaultVisible: false },
      { id: 'Type', label: 'Type', groupable: true, defaultVisible: false },
      { id: 'Power/Voltage', label: 'Power/Voltage', groupable: true, defaultVisible: false },
      { id: 'код_компонента', label: 'код_компонента', groupable: false, defaultVisible: false },
      { id: 'Datasheet', label: 'Datasheet', groupable: false, defaultVisible: false },
      ...this.extraFields,
    ];
  }

  async query(
    params: { search?: string; filters?: Record<string, string>; limit?: number },
    signal?: AbortSignal,
  ): Promise<LibraryRecord[]> {
    throwIfAborted(signal);
    const matched = this.parts
      .map((item) => item.record)
      .filter((rec) => matchesQuery(rec, params));
    const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : matched.length;
    return matched.slice(0, limit);
  }

  async getPreview(
    recordId: string,
    signal?: AbortSignal,
  ): Promise<{ symbolSvg?: string; footprintSvg?: string }> {
    throwIfAborted(signal);
    const part = this.parts.find((item) => item.record.id === recordId);
    if (!part) {
      throw new Error(`LibSql record not found: ${recordId}`);
    }
    return {
      symbolSvg: renderSymbolSvg(part.previewKind, part.record.name, part.record.refPrefix),
      footprintSvg: renderFootprintSvg(
        part.previewKind,
        part.record.footprintLibId || part.record.name,
      ),
    };
  }

  async resolvePayload(recordId: string, signal?: AbortSignal): Promise<KiCadLibraryPayload> {
    throwIfAborted(signal);
    const part = this.parts.find((item) => item.record.id === recordId);
    if (!part) {
      throw new Error(`LibSql record not found: ${recordId}`);
    }
    const { record } = part;
    return {
      recordId: record.id,
      name: record.name,
      refPrefix: record.refPrefix,
      symbolLibId: record.symbolLibId,
      footprintLibId: record.footprintLibId,
      fields: { ...record.fields },
      symbolData: part.symbolData ?? buildDefaultSymbolSexpr(record),
      footprintData: part.footprintData ?? buildDefaultFootprintSexpr(record),
    };
  }
}
