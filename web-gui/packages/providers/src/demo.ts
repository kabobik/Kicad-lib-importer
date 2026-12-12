import type {
  ProjectRef,
  ProjectSnapshot,
  ProjectSummary,
  WorkspaceInputKind,
  WorkspaceProvider,
} from '@kicad-web-gui/protocol';

const encoder = new TextEncoder();

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  throw err;
}

function encodeFiles(entries: Record<string, string>): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const [path, content] of Object.entries(entries)) {
    files.set(path, encoder.encode(content));
  }
  return files;
}

function schSymbol(params: {
  libId: string;
  ref: string;
  value: string;
  footprint: string;
  x: number;
  y: number;
  uuid: string;
  instances?: Array<{ project: string; path: string; ref: string }>;
}): string {
  const { libId, ref, value, footprint, x, y, uuid, instances } = params;
  const instanceBlock =
    instances && instances.length > 0
      ? [
          '\t\t(instances',
          `\t\t\t(project "${instances[0].project}"`,
          ...instances.map(
            (inst) =>
              `\t\t\t\t(path "${inst.path}"\n\t\t\t\t\t(reference "${inst.ref}")\n\t\t\t\t\t(unit 1)\n\t\t\t\t)`,
          ),
          '\t\t\t)',
          '\t\t)',
        ].join('\n')
      : '';

  return [
    '\t(symbol',
    `\t\t(lib_id "${libId}")`,
    `\t\t(at ${x} ${y} 0)`,
    '\t\t(unit 1)',
    '\t\t(exclude_from_sim no)',
    '\t\t(in_bom yes)',
    '\t\t(on_board yes)',
    '\t\t(dnp no)',
    `\t\t(uuid "${uuid}")`,
    `\t\t(property "Reference" "${ref}" (at ${x} ${y - 4} 0) (effects (font (size 1.27 1.27))))`,
    `\t\t(property "Value" "${value}" (at ${x} ${y + 4} 0) (effects (font (size 1.27 1.27))))`,
    `\t\t(property "Footprint" "${footprint}" (at ${x} ${y + 6} 0) (hide yes) (effects (font (size 1.27 1.27))))`,
    '\t\t(property "Datasheet" "" (at 0 0 0) (hide yes) (effects (font (size 1.27 1.27))))',
    instanceBlock,
    '\t)',
  ]
    .filter(Boolean)
    .join('\n');
}

function buildAtlasControlFiles(): Map<string, Uint8Array> {
  const controlUuid = 'a1b2c3d4-0001-4000-8000-000000000001';
  const powerSheetUuid = 'a1b2c3d4-0001-4000-8000-000000000002';
  const powerSchUuid = 'a1b2c3d4-0001-4000-8000-000000000003';
  const pcbUuid = 'a1b2c3d4-0001-4000-8000-000000000004';

  const atlasPro = {
    board: {
      design_settings: {
        defaults: {
          board_outline_line_width: 0.1,
          copper_line_width: 0.25,
          courtyard_line_width: 0.05,
          fab_line_width: 0.1,
          silk_line_width: 0.12,
        },
        rules: {
          min_clearance: 0.2,
          min_track_width: 0.2,
          min_via_annular_width: 0.15,
          min_via_diameter: 0.6,
        },
      },
    },
    boards: [['atlas.kicad_pcb', 'atlas']],
    libraries: { pinned_footprint_libs: ['Atlas'], pinned_symbol_libs: ['MCU'] },
    meta: {
      filename: 'atlas-control.kicad_pro',
      version: 3,
    },
    net_settings: {
      classes: [
        { clearance: 0.2, name: 'Default', track_width: 0.25, via_diameter: 0.6, via_drill: 0.3 },
        { clearance: 0.25, name: 'Power', track_width: 0.5, via_diameter: 0.8, via_drill: 0.4 },
      ],
      meta: { version: 4 },
    },
    pcbnew: { page_layout_descr_file: '' },
    schematic: {
      meta: { version: 1 },
      page_layout_descr_file: '',
      top_level_sheets: [
        {
          filename: 'control.kicad_sch',
          name: 'Control',
          uuid: controlUuid,
        },
      ],
    },
    sheets: [
      [controlUuid, 'Control'],
      [`${controlUuid}/${powerSheetUuid}`, 'Power'],
    ],
    text_variables: {},
  };

  const controlSch = [
    '(kicad_sch',
    '\t(version 20260306)',
    '\t(generator "eeschema")',
    '\t(generator_version "10.0")',
    `\t(uuid "${controlUuid}")`,
    '\t(paper "A4")',
    '\t(title_block (title "Atlas Control - Main") (rev "1.0"))',
    '\t(lib_symbols)',
    '\t(sheet',
    '\t\t(at 45.72 48.26)',
    '\t\t(size 38.1 25.4)',
    `\t\t(uuid "${powerSheetUuid}")`,
    '\t\t(property "Sheetname" "Power" (at 45.72 47.0 0) (effects (font (size 1.27 1.27))))',
    '\t\t(property "Sheetfile" "power.kicad_sch" (at 45.72 75.0 0) (effects (font (size 1.27 1.27))))',
    `\t\t(instances (project "atlas-control" (path "/${controlUuid}" (page "2"))))`,
    '\t)',
    schSymbol({
      libId: 'MCU:STM32F072CBT6',
      ref: 'U1',
      value: 'STM32F072CBT6',
      footprint: 'Package_QFP:LQFP-48_7x7mm_P0.5mm',
      x: 132.08,
      y: 76.2,
      uuid: 'a1b2c3d4-0002-4000-8000-000000000011',
    }),
    schSymbol({
      libId: 'Device:Crystal',
      ref: 'Y1',
      value: '8 MHz',
      footprint: 'Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm',
      x: 78.74,
      y: 86.36,
      uuid: 'a1b2c3d4-0002-4000-8000-000000000012',
    }),
    schSymbol({
      libId: 'Device:R',
      ref: 'R1',
      value: '10 kΩ',
      footprint: 'Resistor_SMD:R_0603_1608Metric',
      x: 185.42,
      y: 86.36,
      uuid: 'a1b2c3d4-0002-4000-8000-000000000013',
    }),
    '\t(wire (pts (xy 88.9 86.36) (xy 116.84 86.36)) (stroke (width 0) (type default)))',
    '\t(wire (pts (xy 147.32 86.36) (xy 177.8 86.36)) (stroke (width 0) (type default)))',
    '\t(label "+3V3" (at 177.8 86.36 0) (effects (font (size 1.27 1.27))))',
    '\t(sheet_instances (path "/" (page "1")))',
    '\t(embedded_fonts no)',
    ')',
    '',
  ].join('\n');

  const powerSch = [
    '(kicad_sch',
    '\t(version 20260306)',
    '\t(generator "eeschema")',
    '\t(generator_version "10.0")',
    `\t(uuid "${powerSchUuid}")`,
    '\t(paper "A4")',
    '\t(title_block (title "Atlas Control - Power") (rev "1.0"))',
    '\t(lib_symbols)',
    schSymbol({
      libId: 'Connector_USB:USB_C_Receptacle_USB2.0',
      ref: 'J1',
      value: 'USB-C',
      footprint: 'Connector_USB:USB_C_Receptacle_GCT_USB4105-xx-A',
      x: 55.88,
      y: 76.2,
      uuid: 'a1b2c3d4-0003-4000-8000-000000000021',
    }),
    schSymbol({
      libId: 'Regulator_Linear:AP2112K-3.3',
      ref: 'U2',
      value: 'AP2112K-3.3',
      footprint: 'Package_TO_SOT_SMD:SOT-23-5',
      x: 132.08,
      y: 76.2,
      uuid: 'a1b2c3d4-0003-4000-8000-000000000022',
    }),
    schSymbol({
      libId: 'Device:C',
      ref: 'C1',
      value: '1 µF',
      footprint: 'Capacitor_SMD:C_0603_1608Metric',
      x: 96.52,
      y: 101.6,
      uuid: 'a1b2c3d4-0003-4000-8000-000000000023',
    }),
    schSymbol({
      libId: 'Device:C',
      ref: 'C2',
      value: '1 µF',
      footprint: 'Capacitor_SMD:C_0603_1608Metric',
      x: 167.64,
      y: 101.6,
      uuid: 'a1b2c3d4-0003-4000-8000-000000000024',
    }),
    schSymbol({
      libId: 'Device:R',
      ref: 'R5',
      value: '1 kΩ',
      footprint: 'Resistor_SMD:R_0603_1608Metric',
      x: 198.12,
      y: 86.36,
      uuid: 'a1b2c3d4-0003-4000-8000-000000000025',
    }),
    schSymbol({
      libId: 'Device:LED',
      ref: 'D1',
      value: 'STATUS',
      footprint: 'LED_SMD:LED_0603_1608Metric',
      x: 198.12,
      y: 111.76,
      uuid: 'a1b2c3d4-0003-4000-8000-000000000026',
    }),
    '\t(wire (pts (xy 71.12 73.66) (xy 116.84 73.66)) (stroke (width 0) (type default)))',
    '\t(wire (pts (xy 147.32 73.66) (xy 198.12 73.66)) (stroke (width 0) (type default)))',
    '\t(label "+3V3" (at 177.8 73.66 0) (effects (font (size 1.27 1.27))))',
    '\t(label "GND" (at 132.08 119.38 0) (effects (font (size 1.27 1.27))))',
    '\t(embedded_fonts no)',
    ')',
    '',
  ].join('\n');

  const atlasPcb = [
    '(kicad_pcb',
    '\t(version 20260206)',
    '\t(generator "pcbnew")',
    '\t(generator_version "10.0")',
    `\t(uuid "${pcbUuid}")`,
    '\t(general (thickness 1.6) (legacy_teardrops no))',
    '\t(paper "A4")',
    '\t(title_block (title "Atlas Control") (rev "1.0"))',
    '\t(layers',
    '\t\t(0 "F.Cu" signal)',
    '\t\t(2 "B.Cu" signal)',
    '\t\t(1 "F.Mask" user)',
    '\t\t(3 "B.Mask" user)',
    '\t\t(5 "F.SilkS" user "F.Silkscreen")',
    '\t\t(25 "Edge.Cuts" user)',
    '\t\t(31 "F.CrtYd" user "F.Courtyard")',
    '\t)',
    '\t(setup (pad_to_mask_clearance 0))',
    '\t(net 0 "")',
    '\t(net 1 "+3V3")',
    '\t(net 2 "GND")',
    '\t(net 3 "USB_D+")',
    '\t(net 4 "USB_D-")',
    '\t(footprint "Package_QFP:LQFP-48_7x7mm_P0.5mm" (layer "F.Cu") (at 140 100) (property "Reference" "U1") (property "Value" "STM32F072CBT6"))',
    '\t(footprint "Package_TO_SOT_SMD:SOT-23-5" (layer "F.Cu") (at 115 92) (property "Reference" "U2") (property "Value" "AP2112K-3.3"))',
    '\t(footprint "Connector_USB:USB_C_Receptacle" (layer "F.Cu") (at 95 98) (property "Reference" "J1") (property "Value" "USB-C"))',
    '\t(footprint "Resistor_SMD:R_0603_1608Metric" (layer "F.Cu") (at 108 82) (property "Reference" "R1") (property "Value" "10 kΩ"))',
    '\t(footprint "Capacitor_SMD:C_0603_1608Metric" (layer "F.Cu") (at 122 86) (property "Reference" "C1") (property "Value" "1 µF"))',
    '\t(footprint "Capacitor_SMD:C_0603_1608Metric" (layer "F.Cu") (at 122 98) (property "Reference" "C2") (property "Value" "1 µF"))',
    '\t(footprint "Resistor_SMD:R_0603_1608Metric" (layer "F.Cu") (at 156 80) (property "Reference" "R5") (property "Value" "1 kΩ"))',
    '\t(footprint "LED_SMD:LED_0603_1608Metric" (layer "F.Cu") (at 162 80) (property "Reference" "D1") (property "Value" "STATUS"))',
    '\t(gr_rect (start 90 70) (end 175 125) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))',
    '\t(segment (start 115 92) (end 140 100) (width 0.4) (layer "F.Cu") (net 1))',
    '\t(segment (start 140 100) (end 156 80) (width 0.25) (layer "F.Cu") (net 1))',
    '\t(via (at 128 96) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2))',
    '\t(embedded_fonts no)',
    ')',
    '',
  ].join('\n');

  const mcuSym = [
    '(kicad_symbol_lib',
    '\t(version 20241209)',
    '\t(generator "kicad_symbol_editor")',
    '\t(generator_version "10.0")',
    '\t(symbol "STM32F072CBT6"',
    '\t\t(property "Reference" "U" (at 0 12.7 0) (effects (font (size 1.27 1.27))))',
    '\t\t(property "Value" "STM32F072CBT6" (at 0 -12.7 0) (effects (font (size 1.27 1.27))))',
    '\t\t(property "Footprint" "Package_QFP:LQFP-48_7x7mm_P0.5mm" (at 0 0 0) (effects (font (size 1.27 1.27) hide)))',
    '\t\t(symbol "STM32F072CBT6_0_1"',
    '\t\t\t(rectangle (start -10.16 10.16) (end 10.16 -10.16) (stroke (width 0.254) (type default)) (fill (type background)))',
    '\t\t)',
    '\t\t(symbol "STM32F072CBT6_1_1"',
    '\t\t\t(pin power_in line (at -12.7 7.62 0) (length 2.54) (name "VDD" (effects (font (size 1.27 1.27)))) (number "24" (effects (font (size 1.27 1.27)))))',
    '\t\t\t(pin power_in line (at -12.7 -7.62 0) (length 2.54) (name "VSS" (effects (font (size 1.27 1.27)))) (number "23" (effects (font (size 1.27 1.27)))))',
    '\t\t\t(pin bidirectional line (at 12.7 2.54 180) (length 2.54) (name "PA11" (effects (font (size 1.27 1.27)))) (number "32" (effects (font (size 1.27 1.27)))))',
    '\t\t\t(pin bidirectional line (at 12.7 -2.54 180) (length 2.54) (name "PA12" (effects (font (size 1.27 1.27)))) (number "33" (effects (font (size 1.27 1.27)))))',
    '\t\t)',
    '\t)',
    ')',
    '',
  ].join('\n');

  const lqfp48Mod = [
    '(footprint "LQFP-48"',
    '\t(version 20241229)',
    '\t(generator "pcbnew")',
    '\t(generator_version "10.0")',
    '\t(layer "F.Cu")',
    '\t(descr "LQFP-48, 7x7mm, 0.5mm pitch")',
    '\t(property "Reference" "REF**" (at 0 -5.2 0) (layer "F.SilkS"))',
    '\t(property "Value" "LQFP-48" (at 0 5.2 0) (layer "F.Fab"))',
    '\t(fp_rect (start -3.5 -3.5) (end 3.5 3.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))',
    '\t(fp_rect (start -4.7 -4.7) (end 4.7 4.7) (stroke (width 0.05) (type solid)) (layer "F.CrtYd"))',
    '\t(pad "1" smd roundrect (at -4.1 -2.75 0) (size 1.2 0.3) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))',
    '\t(pad "23" smd roundrect (at 2.75 4.1 90) (size 1.2 0.3) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))',
    '\t(pad "24" smd roundrect (at 3.25 4.1 90) (size 1.2 0.3) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))',
    '\t(embedded_fonts no)',
    ')',
    '',
  ].join('\n');

  const symLibTable = [
    '(sym_lib_table',
    '\t(version 7)',
    '\t(lib (name "MCU") (type "KiCad") (uri "${KIPRJMOD}/MCU.kicad_sym") (options "") (descr ""))',
    ')',
    '',
  ].join('\n');

  const fpLibTable = [
    '(fp_lib_table',
    '\t(version 7)',
    '\t(lib (name "Atlas") (type "KiCad") (uri "${KIPRJMOD}") (options "") (descr ""))',
    ')',
    '',
  ].join('\n');

  return encodeFiles({
    'atlas-control.kicad_pro': `${JSON.stringify(atlasPro, null, 2)}\n`,
    'control.kicad_sch': controlSch,
    'power.kicad_sch': powerSch,
    'atlas.kicad_pcb': atlasPcb,
    'MCU.kicad_sym': mcuSym,
    'LQFP-48.kicad_mod': lqfp48Mod,
    'sym-lib-table': symLibTable,
    'fp-lib-table': fpLibTable,
  });
}

function buildComplexHierarchyFiles(): Map<string, Uint8Array> {
  const rootUuid = '5b9623a5-6d01-41fc-9865-e1bc779418c8';
  const verticalUuid = '00000000-0000-0000-0000-00004b3a1333';
  const horizontalUuid = '00000000-0000-0000-0000-00004b3a13a4';
  const ampliUuid = '994297ef-4ddc-40ea-b4d6-64ee58be7864';
  const pcbUuid = 'd3020b4f-31ab-42b0-9c9a-56e35c627801';

  const pro = {
    board: {
      design_settings: {
        defaults: {
          board_outline_line_width: 0.1,
          copper_line_width: 0.3,
          courtyard_line_width: 0.05,
          fab_line_width: 0.1,
          silk_line_width: 0.15,
        },
      },
    },
    boards: [],
    libraries: { pinned_footprint_libs: [], pinned_symbol_libs: [] },
    meta: {
      filename: 'complex_hierarchy.kicad_pro',
      version: 3,
    },
    net_settings: {
      classes: [
        { clearance: 0.25, name: 'Default', track_width: 0.3, via_diameter: 0.8, via_drill: 0.4 },
      ],
      meta: { version: 4 },
    },
    pcbnew: { page_layout_descr_file: '' },
    schematic: {
      meta: { version: 1 },
      page_layout_descr_file: '',
      top_level_sheets: [
        {
          filename: 'complex_hierarchy.kicad_sch',
          name: 'complex_hierarchy',
          uuid: rootUuid,
        },
      ],
    },
    sheets: [
      [rootUuid, ''],
      [`${rootUuid}/${verticalUuid}`, 'ampli_ht_vertical'],
      [`${rootUuid}/${horizontalUuid}`, 'ampli_ht_horizontal'],
    ],
    text_variables: {},
  };

  const rootSch = [
    '(kicad_sch',
    '\t(version 20260306)',
    '\t(generator "eeschema")',
    '\t(generator_version "10.0")',
    `\t(uuid "${rootUuid}")`,
    '\t(paper "A4")',
    '\t(title_block (title "Complex hierarchy: demo") (date "2017-01-15"))',
    '\t(lib_symbols)',
    '\t(sheet',
    '\t\t(at 71.12 111.76)',
    '\t\t(size 50.8 36.83)',
    `\t\t(uuid "${verticalUuid}")`,
    '\t\t(property "Sheetname" "ampli_ht_vertical" (at 71.12 110.9975 0) (effects (font (size 1.524 1.524))))',
    '\t\t(property "Sheetfile" "ampli_ht.kicad_sch" (at 71.12 149.2001 0) (effects (font (size 1.524 1.524))))',
    `\t\t(instances (project "complex_hierarchy" (path "/${rootUuid}" (page "2"))))`,
    '\t)',
    '\t(sheet',
    '\t\t(at 154.94 111.76)',
    '\t\t(size 50.8 36.83)',
    `\t\t(uuid "${horizontalUuid}")`,
    '\t\t(property "Sheetname" "ampli_ht_horizontal" (at 154.94 110.9975 0) (effects (font (size 1.524 1.524))))',
    '\t\t(property "Sheetfile" "ampli_ht.kicad_sch" (at 154.94 149.2001 0) (effects (font (size 1.524 1.524))))',
    `\t\t(instances (project "complex_hierarchy" (path "/${rootUuid}" (page "3"))))`,
    '\t)',
    schSymbol({
      libId: 'complex_hierarchy:CONN_01X02',
      ref: 'P1',
      value: 'CONN_01X02',
      footprint: 'TerminalBlock_Altech:Altech_AK300_1x02_P5.00mm_45-Degree',
      x: 40.64,
      y: 127.0,
      uuid: '00000000-0000-0000-0000-00004b3a1101',
    }),
    '\t(sheet_instances (path "/" (page "1")))',
    '\t(embedded_fonts no)',
    ')',
    '',
  ].join('\n');

  const ampliSch = [
    '(kicad_sch',
    '\t(version 20260306)',
    '\t(generator "eeschema")',
    '\t(generator_version "10.0")',
    `\t(uuid "${ampliUuid}")`,
    '\t(paper "A4")',
    '\t(title_block (title "Complex hierarchy: demo") (date "2017-01-15") (rev "1"))',
    '\t(lib_symbols)',
    schSymbol({
      libId: 'complex_hierarchy:R',
      ref: 'R201',
      value: '10K',
      footprint: 'Resistor_THT:R_Axial_DIN0204_L3.6mm_D1.6mm_P7.62mm_Horizontal',
      x: 114.3,
      y: 96.52,
      uuid: '00000000-0000-0000-0000-00004b617b11',
      instances: [
        {
          project: 'complex_hierarchy',
          path: `/${rootUuid}/${verticalUuid}`,
          ref: 'R201',
        },
        {
          project: 'complex_hierarchy',
          path: `/${rootUuid}/${horizontalUuid}`,
          ref: 'R301',
        },
      ],
    }),
    schSymbol({
      libId: 'complex_hierarchy:R',
      ref: 'R207',
      value: '220K',
      footprint: 'Resistor_THT:R_Axial_DIN0204_L3.6mm_D1.6mm_P7.62mm_Horizontal',
      x: 165.1,
      y: 116.84,
      uuid: '00000000-0000-0000-0000-00004b617b88',
      instances: [
        {
          project: 'complex_hierarchy',
          path: `/${rootUuid}/${verticalUuid}`,
          ref: 'R207',
        },
        {
          project: 'complex_hierarchy',
          path: `/${rootUuid}/${horizontalUuid}`,
          ref: 'R307',
        },
      ],
    }),
    schSymbol({
      libId: 'complex_hierarchy:Q_NPN_EBC',
      ref: 'Q201',
      value: '2N2222',
      footprint: 'complex_hierarchy:TO-92_HandSolder',
      x: 139.7,
      y: 111.76,
      uuid: '00000000-0000-0000-0000-00004b617c01',
      instances: [
        {
          project: 'complex_hierarchy',
          path: `/${rootUuid}/${verticalUuid}`,
          ref: 'Q201',
        },
        {
          project: 'complex_hierarchy',
          path: `/${rootUuid}/${horizontalUuid}`,
          ref: 'Q301',
        },
      ],
    }),
    '\t(wire (pts (xy 114.3 101.6) (xy 139.7 101.6)) (stroke (width 0) (type default)))',
    '\t(label "+12V" (at 139.7 86.36 0) (effects (font (size 1.27 1.27))))',
    '\t(label "GND" (at 139.7 132.08 0) (effects (font (size 1.27 1.27))))',
    '\t(embedded_fonts no)',
    ')',
    '',
  ].join('\n');

  const pcb = [
    '(kicad_pcb',
    '\t(version 20260206)',
    '\t(generator "pcbnew")',
    '\t(generator_version "10.0")',
    `\t(uuid "${pcbUuid}")`,
    '\t(general (thickness 1.6) (legacy_teardrops no))',
    '\t(paper "A4")',
    '\t(title_block (title "Actionneur_piezo") (company "KiCad devs") (comment 1 "Demo"))',
    '\t(layers',
    '\t\t(0 "F.Cu" power "top_copper")',
    '\t\t(2 "B.Cu" signal "bottom_copper")',
    '\t\t(5 "F.SilkS" user "F.Silkscreen")',
    '\t\t(1 "F.Mask" user)',
    '\t\t(3 "B.Mask" user)',
    '\t\t(25 "Edge.Cuts" user)',
    '\t\t(31 "F.CrtYd" user "F.Courtyard")',
    '\t)',
    '\t(setup (pad_to_mask_clearance 0))',
    '\t(net 0 "")',
    '\t(net 1 "+12V")',
    '\t(net 2 "-VAA")',
    '\t(net 3 "GND")',
    '\t(footprint "Resistor_THT:R_Axial_DIN0204" (layer "F.Cu") (at 105 90) (property "Reference" "R201") (property "Value" "10K"))',
    '\t(footprint "Resistor_THT:R_Axial_DIN0204" (layer "F.Cu") (at 145 90) (property "Reference" "R301") (property "Value" "10K"))',
    '\t(footprint "complex_hierarchy:TO-92_HandSolder" (layer "F.Cu") (at 115 108) (property "Reference" "Q201") (property "Value" "2N2222"))',
    '\t(footprint "complex_hierarchy:TO-92_HandSolder" (layer "F.Cu") (at 155 108) (property "Reference" "Q301") (property "Value" "2N2222"))',
    '\t(gr_rect (start 85 75) (end 175 130) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))',
    '\t(segment (start 105 90) (end 115 108) (width 0.3) (layer "F.Cu") (net 1))',
    '\t(segment (start 145 90) (end 155 108) (width 0.3) (layer "F.Cu") (net 1))',
    '\t(embedded_fonts no)',
    ')',
    '',
  ].join('\n');

  const symLib = [
    '(kicad_symbol_lib',
    '\t(version 20241209)',
    '\t(generator "kicad_symbol_editor")',
    '\t(generator_version "10.0")',
    '\t(symbol "R"',
    '\t\t(property "Reference" "R" (at 2.032 0 90) (effects (font (size 1.27 1.27))))',
    '\t\t(property "Value" "R" (at 0 0 90) (effects (font (size 1.27 1.27))))',
    '\t\t(symbol "R_0_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none))))',
    '\t\t(symbol "R_1_1"',
    '\t\t\t(pin passive line (at 0 3.81 270) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))',
    '\t\t\t(pin passive line (at 0 -3.81 90) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))',
    '\t\t)',
    '\t)',
    ')',
    '',
  ].join('\n');

  const fpMod = [
    '(footprint "TO-92_HandSolder"',
    '\t(version 20241229)',
    '\t(generator "pcbnew")',
    '\t(layer "F.Cu")',
    '\t(property "Reference" "REF**" (at 0 -3.5 0) (layer "F.SilkS"))',
    '\t(property "Value" "TO-92_HandSolder" (at 0 3.5 0) (layer "F.Fab"))',
    '\t(pad "1" thru_hole rect (at -1.27 0) (size 1.3 1.3) (drill 0.7) (layers "*.Cu" "*.Mask"))',
    '\t(pad "2" thru_hole circle (at 0 -1.27) (size 1.3 1.3) (drill 0.7) (layers "*.Cu" "*.Mask"))',
    '\t(pad "3" thru_hole circle (at 1.27 0) (size 1.3 1.3) (drill 0.7) (layers "*.Cu" "*.Mask"))',
    '\t(embedded_fonts no)',
    ')',
    '',
  ].join('\n');

  const symLibTable = [
    '(sym_lib_table',
    '\t(version 7)',
    '\t(lib (name "complex_hierarchy") (type "KiCad") (uri "${KIPRJMOD}/complex_hierarchy.kicad_sym") (options "") (descr ""))',
    ')',
    '',
  ].join('\n');

  const fpLibTable = [
    '(fp_lib_table',
    '\t(version 7)',
    '\t(lib (name "complex_hierarchy") (type "KiCad") (uri "${KIPRJMOD}/complex_hierarchy.pretty") (options "") (descr ""))',
    ')',
    '',
  ].join('\n');

  return encodeFiles({
    'complex_hierarchy.kicad_pro': `${JSON.stringify(pro, null, 2)}\n`,
    'complex_hierarchy.kicad_sch': rootSch,
    'ampli_ht.kicad_sch': ampliSch,
    'complex_hierarchy.kicad_pcb': pcb,
    'complex_hierarchy.kicad_sym': symLib,
    'complex_hierarchy.pretty/TO-92_HandSolder.kicad_mod': fpMod,
    'sym-lib-table': symLibTable,
    'fp-lib-table': fpLibTable,
  });
}

interface DemoProjectDef {
  id: string;
  aliases: string[];
  name: string;
  manifestPath: string;
  hint: string;
  buildFiles: () => Map<string, Uint8Array>;
}

const DEMO_PROJECTS: DemoProjectDef[] = [
  {
    id: 'atlas-control',
    aliases: ['atlas-control', 'atlas'],
    name: 'Atlas Control',
    manifestPath: 'atlas-control.kicad_pro',
    hint: 'STM32F072 · 2 sheets · PCB',
    buildFiles: buildAtlasControlFiles,
  },
  {
    id: 'complex-hierarchy',
    aliases: ['complex-hierarchy', 'complex_hierarchy'],
    name: 'Complex Hierarchy',
    manifestPath: 'complex_hierarchy.kicad_pro',
    hint: 'Multi-instance sheet demo (R201 / R301)',
    buildFiles: buildComplexHierarchyFiles,
  },
];

export class DemoProvider implements WorkspaceProvider {
  readonly id = 'demo';
  readonly labelKey = 'providers.demo';
  readonly inputKind: WorkspaceInputKind = 'instant';
  readonly capabilities: WorkspaceProvider['capabilities'] = {
    canBrowse: true,
    canSaveInPlace: false,
    canCreateProject: false,
  };

  async listProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
    throwIfAborted(signal);
    return DEMO_PROJECTS.map((demo) => ({
      providerId: this.id,
      id: demo.id,
      name: demo.name,
      manifestPath: demo.manifestPath,
      hint: demo.hint,
    }));
  }

  async openProject(ref: ProjectRef, signal?: AbortSignal): Promise<ProjectSnapshot> {
    throwIfAborted(signal);
    const demo =
      DEMO_PROJECTS.find(
        (item) => item.id === ref.id || item.aliases.includes(ref.id) || item.name === ref.name,
      ) ?? null;
    if (!demo) {
      throw new Error(`Unknown demo project: ${ref.id || ref.name}`);
    }
    return {
      ref: {
        providerId: this.id,
        id: demo.id,
        name: demo.name,
        manifestPath: demo.manifestPath,
      },
      files: demo.buildFiles(),
    };
  }
}
