import type {
  CursorStyle,
  DisplayUnits,
  EditorGridSettings,
  GridStyle,
  MagneticOption,
  RoutingMode,
  UserProfileV1,
} from '@kicad-web-gui/protocol';
import { normalizeUserProfile } from './profile.js';

function mapUnitsToKiCad(units: DisplayUnits): number {
  switch (units) {
    case 'in':
      return 0;
    case 'mil':
      return 5;
    case 'mm':
    default:
      return 1;
  }
}

function mapGridStyleToKiCad(style: GridStyle): number {
  switch (style) {
    case 'lines':
      return 1;
    case 'small_crosses':
      return 2;
    case 'dots':
    default:
      return 0;
  }
}

function mapCursorStyleToKiCad(cursor: CursorStyle): number {
  return cursor === 'full_cross' ? 1 : 0;
}

function mapMagneticToKiCad(option: MagneticOption): number {
  switch (option) {
    case 'off':
      return 0;
    case 'always':
      return 2;
    case 'routing':
    default:
      return 1;
  }
}

function mapClearanceToKiCad(option: MagneticOption): number {
  switch (option) {
    case 'off':
      return 0;
    case 'always':
      return 4;
    case 'routing':
    default:
      return 1;
  }
}

function mapPnsModeToKiCad(mode: RoutingMode): number {
  switch (mode) {
    case 'highlight':
      return 0;
    case 'shove':
      return 1;
    case 'walkaround':
    default:
      return 2;
  }
}

function buildGridConfig(grid: EditorGridSettings): {
  show: boolean;
  style: number;
  min_spacing: number;
  overrides_enabled: boolean;
  sizes: Array<{ name: string; x: string; y: string }>;
  last_size: number;
} {
  const values = [...grid.presetsMm];
  const existingIdx = values.findIndex((v) => Math.abs(v - grid.stepMm) < 1e-9);
  if (existingIdx < 0) {
    values.push(grid.stepMm);
    values.sort((a, b) => a - b);
  }
  const lastSizeIdx = Math.max(
    0,
    values.findIndex((v) => Math.abs(v - grid.stepMm) < 1e-9),
  );

  return {
    show: grid.visible,
    style: mapGridStyleToKiCad(grid.style),
    min_spacing: grid.minSpacingPx,
    overrides_enabled: grid.overridesEnabled,
    sizes: values.map((mm) => {
      const dim = `${mm} mm`;
      return { name: dim, x: dim, y: dim };
    }),
    last_size: lastSizeIdx,
  };
}

export function buildKiCadConfigFilesFromProfile(
  profile: UserProfileV1,
): Map<string, string> {
  const normalized = normalizeUserProfile(profile);
  const { editors, input, routing, appearance } = normalized;
  const out = new Map<string, string>();

  out.set(
    'kicad_common.json',
    JSON.stringify({
      meta: { version: 6 },
      do_not_show_again: {
        update_check_prompt: true,
        data_collection_prompt: true,
      },
      input: {
        center_on_zoom: input.centerOnZoom,
        zoom_acceleration: input.zoomAcceleration,
        reverse_scroll_zoom: input.reverseScrollZoom,
        auto_pan: input.autoPan,
        horizontal_pan: input.horizontalPan,
        reverse_scroll_pan_h: input.reverseScrollPanH,
      },
      appearance: {
        hicontrast_dimming_factor: appearance.hicontrastDimmingFactor,
      },
    }),
  );

  out.set(
    'eeschema.json',
    JSON.stringify({
      meta: { version: 3 },
      system: {
        units: mapUnitsToKiCad(editors.sch.units),
      },
      window: {
        grid: buildGridConfig(editors.sch.grid),
        cursor: {
          cross_hair_mode: mapCursorStyleToKiCad(editors.sch.cursorStyle),
        },
      },
      appearance: {
        color_theme: appearance.colorTheme,
        show_hidden_pins: Boolean(editors.sch.showHiddenPins),
        show_hidden_fields: Boolean(editors.sch.showHiddenFields),
        show_directive_labels: editors.sch.showDirectiveLabels ?? true,
        show_erc_errors: editors.sch.showErcErrors ?? true,
        show_erc_warnings: editors.sch.showErcWarnings ?? true,
        show_erc_exclusions: Boolean(editors.sch.showErcExclusions),
      },
    }),
  );

  out.set(
    'pcbnew.json',
    JSON.stringify({
      meta: { version: 5 },
      system: {
        units: mapUnitsToKiCad(editors.pcb.units),
      },
      window: {
        grid: buildGridConfig(editors.pcb.grid),
        cursor: {
          cross_hair_mode: mapCursorStyleToKiCad(editors.pcb.cursorStyle),
        },
      },
      appearance: {
        color_theme: appearance.colorTheme,
      },
      pcb_display: {
        track_fill: editors.pcb.trackFill ?? true,
        via_fill: editors.pcb.viaFill ?? true,
        pad_fill: editors.pcb.padFill ?? true,
        pad_numbers: editors.pcb.padNumbers ?? true,
        pad_clearance: editors.pcb.padClearance ?? true,
        ratsnest_global: editors.pcb.ratsnestGlobal ?? true,
        ratsnest_footprint: editors.pcb.ratsnestFootprint ?? true,
        show_page_borders: editors.pcb.showPageBorders ?? true,
        track_clearance_mode: mapClearanceToKiCad(routing.showClearance),
      },
      editing: {
        magnetic_pads: mapMagneticToKiCad(routing.magneticPads),
        magnetic_tracks: mapMagneticToKiCad(routing.magneticTracks),
      },
      tools: {
        pns: {
          mode: mapPnsModeToKiCad(routing.mode),
        },
      },
    }),
  );

  out.set(
    'symbol_editor.json',
    JSON.stringify({
      meta: { version: 1 },
      system: {
        units: mapUnitsToKiCad(editors.sym.units),
      },
      window: {
        grid: buildGridConfig(editors.sym.grid),
        cursor: {
          cross_hair_mode: mapCursorStyleToKiCad(editors.sym.cursorStyle),
        },
      },
      appearance: {
        color_theme: appearance.colorTheme,
      },
      show_pin_electrical_type: editors.sym.showPinElectricalType ?? true,
      show_hidden_lib_pins: Boolean(editors.sym.showHiddenPins),
      show_hidden_lib_fields: Boolean(editors.sym.showHiddenFields),
    }),
  );

  out.set(
    'fpedit.json',
    JSON.stringify({
      meta: { version: 5 },
      system: {
        units: mapUnitsToKiCad(editors.fp.units),
      },
      window: {
        grid: buildGridConfig(editors.fp.grid),
        cursor: {
          cross_hair_mode: mapCursorStyleToKiCad(editors.fp.cursorStyle),
        },
      },
      appearance: {
        color_theme: appearance.colorTheme,
      },
      editing: {
        magnetic_pads: mapMagneticToKiCad(routing.magneticPads),
      },
    }),
  );

  return out;
}
