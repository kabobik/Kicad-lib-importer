import type {
  ProjectRef,
  ProjectSnapshot,
  WorkspaceInputKind,
  WorkspaceProvider,
} from '@kicad-web-gui/protocol';
import { validateProjectPath } from '@kicad-web-gui/core';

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

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sanitizeStem(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'untitled';
}

function escapeSexprString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export class NewProjectProvider implements WorkspaceProvider {
  readonly id = 'new-project';
  readonly labelKey = 'providers.newProject';
  readonly inputKind: WorkspaceInputKind = 'instant';
  readonly capabilities: WorkspaceProvider['capabilities'] = {
    canBrowse: false,
    canSaveInPlace: false,
    canCreateProject: true,
  };

  createProjectSnapshot(projectName = 'Untitled'): ProjectSnapshot {
    const displayName = projectName.trim() || 'Untitled';
    const stem = sanitizeStem(displayName);
    const proPath = validateProjectPath(`${stem}.kicad_pro`);
    const schPath = validateProjectPath(`${stem}.kicad_sch`);
    const pcbPath = validateProjectPath(`${stem}.kicad_pcb`);
    const schUuid = makeUuid();
    const pcbUuid = makeUuid();
    const projectId = `new-${makeUuid()}`;
    const safeTitle = escapeSexprString(displayName);

    const kicadPro = {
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
        ipc2581: { dist: '', distpn: '', internal_id: '', mfg: '', mpn: '' },
        layer_presets: [],
      },
      boards: [],
      cvpcb: { equivalence_files: [] },
      libraries: { pinned_footprint_libs: [], pinned_symbol_libs: [] },
      meta: {
        filename: proPath,
        version: 3,
      },
      net_settings: {
        classes: [
          {
            clearance: 0.2,
            name: 'Default',
            track_width: 0.25,
            via_diameter: 0.6,
            via_drill: 0.3,
          },
        ],
        meta: { version: 4 },
        net_colors: null,
        netclass_assignments: null,
      },
      pcbnew: {
        last_paths: {
          gencad: '',
          idf: '',
          netlist: '',
          plot: '',
          pos_files: '',
          specctra_dsn: '',
          step: '',
          svg: '',
          vrml: '',
        },
        page_layout_descr_file: '',
      },
      schematic: {
        annotate_start_num: 0,
        legacy_lib_dir: '',
        legacy_lib_list: [],
        meta: { version: 1 },
        net_format_name: 'Pcbnew',
        page_layout_descr_file: '',
        top_level_sheets: [
          {
            filename: schPath,
            name: displayName,
            uuid: schUuid,
          },
        ],
      },
      sheets: [[schUuid, displayName]],
      text_variables: {},
    };

    const kicadSch = [
      '(kicad_sch',
      '\t(version 20260306)',
      '\t(generator "eeschema")',
      '\t(generator_version "10.0")',
      `\t(uuid "${schUuid}")`,
      '\t(paper "A4")',
      '\t(title_block',
      `\t\t(title "${safeTitle}")`,
      '\t)',
      '\t(lib_symbols)',
      '\t(sheet_instances',
      '\t\t(path "/"',
      '\t\t\t(page "1")',
      '\t\t)',
      '\t)',
      '\t(embedded_fonts no)',
      ')',
      '',
    ].join('\n');

    const kicadPcb = [
      '(kicad_pcb',
      '\t(version 20260206)',
      '\t(generator "pcbnew")',
      '\t(generator_version "10.0")',
      `\t(uuid "${pcbUuid}")`,
      '\t(general',
      '\t\t(thickness 1.6)',
      '\t\t(legacy_teardrops no)',
      '\t)',
      '\t(paper "A4")',
      '\t(title_block',
      `\t\t(title "${safeTitle}")`,
      '\t)',
      '\t(layers',
      '\t\t(0 "F.Cu" signal)',
      '\t\t(2 "B.Cu" signal)',
      '\t\t(5 "F.SilkS" user "F.Silkscreen")',
      '\t\t(7 "B.SilkS" user "B.Silkscreen")',
      '\t\t(1 "F.Mask" user)',
      '\t\t(3 "B.Mask" user)',
      '\t\t(25 "Edge.Cuts" user)',
      '\t\t(31 "F.CrtYd" user "F.Courtyard")',
      '\t\t(29 "B.CrtYd" user "B.Courtyard")',
      '\t\t(35 "F.Fab" user)',
      '\t\t(33 "B.Fab" user)',
      '\t)',
      '\t(setup',
      '\t\t(pad_to_mask_clearance 0)',
      '\t\t(allow_soldermask_bridges_in_footprints no)',
      '\t)',
      '\t(net 0 "")',
      '\t(embedded_fonts no)',
      ')',
      '',
    ].join('\n');

    const files = new Map<string, Uint8Array>([
      [proPath, encoder.encode(`${JSON.stringify(kicadPro, null, 2)}\n`)],
      [schPath, encoder.encode(kicadSch)],
      [pcbPath, encoder.encode(kicadPcb)],
    ]);

    return {
      ref: {
        providerId: this.id,
        id: projectId,
        name: displayName,
        manifestPath: proPath,
      },
      files,
    };
  }

  async openProject(ref: ProjectRef, signal?: AbortSignal): Promise<ProjectSnapshot> {
    throwIfAborted(signal);
    const snapshot = this.createProjectSnapshot(ref.name || 'Untitled');
    if (ref.id) {
      snapshot.ref.id = ref.id;
    }
    return snapshot;
  }
}
