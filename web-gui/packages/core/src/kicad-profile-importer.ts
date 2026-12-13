import type {
  CursorStyle,
  DisplayUnits,
  EditorGridSettings,
  EditorProfileSettings,
  GridStyle,
  MagneticOption,
  ProfileImportReport,
  RoutingMode,
  UserProfileV1,
} from '@kicad-web-gui/protocol';
import {
  type DeepPartial,
  createDefaultUserProfile,
  mergeUserProfile,
} from './profile.js';

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const EXPECTED_META_VERSIONS: Record<string, number> = {
  'kicad_common.json': 6,
  'eeschema.json': 3,
  'pcbnew.json': 5,
  'symbol_editor.json': 1,
  'fpedit.json': 5,
};

const DIMENSION_RE =
  /^\s*([+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:e[+-]?\d+)?)\s*(mm|мм|mils?|милс?|in(?:ch(?:es)?)?|дюйм(?:а|ов)?|"|u?m|µm|μm|мкм)?(?:\s*\([^)]*\))?\s*$/iu;
const COLOR_STRING_RE = /^(?:#[0-9a-f]{3,8}|rgba?\(\s*[\d.,\s%]+\))$/i;

const KICAD_DEFAULT_GRID_PRESETS_MM: Record<'sch' | 'sym' | 'pcb' | 'fp', readonly number[]> = {
  sch: [2.54, 1.27, 0.635, 0.254],
  sym: [2.54, 1.27, 0.635, 0.254],
  pcb: [
    25.4, 12.7, 6.35, 2.54, 1.27, 0.635, 0.508, 0.254, 0.127, 0.0508, 0.0254,
    5, 2.5, 1, 0.5, 0.25, 0.2, 0.1, 0.05, 0.025, 0.01,
  ],
  fp: [
    25.4, 12.7, 6.35, 2.54, 1.27, 0.635, 0.508, 0.254, 0.127, 0.0508, 0.0254,
    5, 2.5, 1, 0.5, 0.25, 0.2, 0.1, 0.05, 0.025, 0.01,
  ],
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function roundClean(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

export function parseKiCadDimensionToMm(
  raw: unknown,
  defaultUnit: DisplayUnits = 'mm',
): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    if (defaultUnit === 'mil') return roundClean(raw * 0.0254);
    if (defaultUnit === 'in') return roundClean(raw * 25.4);
    return roundClean(raw);
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.replace(/[\u00a0\u202f]/g, ' ').trim();
  if (!normalized) {
    return null;
  }
  const match = DIMENSION_RE.exec(normalized);
  if (!match) {
    return null;
  }
  const numeric = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }
  const unit = (match[2] ?? defaultUnit).toLowerCase();
  if (unit === 'mil' || unit === 'mils' || unit === 'мил' || unit === 'милс') {
    return roundClean(numeric * 0.0254);
  }
  if (
    unit === 'in' ||
    unit === 'inch' ||
    unit === 'inches' ||
    unit === '"' ||
    unit.startsWith('дюйм')
  ) {
    return roundClean(numeric * 25.4);
  }
  if (unit === 'um' || unit === 'µm' || unit === 'μm' || unit === 'мкм') {
    return roundClean(numeric * 0.001);
  }
  return roundClean(numeric);
}

function mapUnits(raw: unknown): DisplayUnits | undefined {
  if (raw === 0 || raw === 'in' || raw === 'inch') return 'in';
  if (raw === 1 || raw === 'mm') return 'mm';
  if (raw === 5 || raw === 'mil' || raw === 'mils') return 'mil';
  return undefined;
}

function mapGridStyle(raw: unknown): GridStyle | undefined {
  if (raw === 0 || raw === 'dots') return 'dots';
  if (raw === 1 || raw === 'lines') return 'lines';
  if (raw === 2 || raw === 'small_crosses' || raw === 'small_cross') return 'small_crosses';
  return undefined;
}

function mapCursorStyle(raw: unknown): CursorStyle | undefined {
  if (raw === 0 || raw === 'small_cross') return 'small_cross';
  if (raw === 1 || raw === 2 || raw === 'full_cross') return 'full_cross';
  return undefined;
}

function mapMagneticOption(raw: unknown): MagneticOption | undefined {
  if (raw === 0 || raw === 'off') return 'off';
  if (raw === 1 || raw === 'routing') return 'routing';
  if (raw === 2 || raw === 'always') return 'always';
  return undefined;
}

function mapClearanceOption(raw: unknown): MagneticOption | undefined {
  if (raw === 0 || raw === 'off') return 'off';
  if (raw === 1 || raw === 2 || raw === 3 || raw === 'routing') return 'routing';
  if (raw === 4 || raw === 'always') return 'always';
  return undefined;
}

function mapPnsMode(raw: unknown): RoutingMode | undefined {
  if (raw === 0 || raw === 'highlight') return 'highlight';
  if (raw === 1 || raw === 'shove') return 'shove';
  if (raw === 2 || raw === 'walkaround') return 'walkaround';
  return undefined;
}

function resolveCanonicalConfigPath(rawPath: string): {
  kind: 'config' | 'color' | 'unknown';
  canonical: string;
  colorThemeName?: string;
} {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    return { kind: 'unknown', canonical: normalized };
  }
  const basename = segments[segments.length - 1];
  const lowerBase = basename.toLowerCase();

  if (Object.hasOwn(EXPECTED_META_VERSIONS, lowerBase)) {
    return { kind: 'config', canonical: lowerBase };
  }

  if (segments.length >= 2) {
    const parent = segments[segments.length - 2].toLowerCase();
    if (parent === 'colors' && lowerBase.endsWith('.json') && lowerBase.length > 5) {
      return {
        kind: 'color',
        canonical: `colors/${basename}`,
        colorThemeName: basename.slice(0, -5),
      };
    }
  }

  return { kind: 'unknown', canonical: normalized };
}

function decodeText(raw: Uint8Array | string): string {
  return typeof raw === 'string' ? raw : utf8Decoder.decode(raw);
}

function recordSkippedWxAndSystemKeys(
  canonical: string,
  json: Record<string, unknown>,
  skippedItems: string[],
): void {
  for (const key of ['aui', 'aui_panels', 'do_not_show_again']) {
    if (Object.hasOwn(json, key)) {
      skippedItems.push(`${canonical}:${key}`);
    }
  }

  if (isPlainObject(json.window)) {
    for (const key of ['pos_x', 'pos_y', 'size_x', 'size_y', 'maximized']) {
      if (Object.hasOwn(json.window, key)) {
        skippedItems.push(`${canonical}:window.${key}`);
      }
    }
  }

  if (isPlainObject(json.system)) {
    for (const key of Object.keys(json.system)) {
      if (
        /^last_.*_dir$/i.test(key) ||
        key === 'working_dir' ||
        key === 'text_editor' ||
        key === 'file_explorer' ||
        key === 'pdf_viewer_name' ||
        key === 'file_history'
      ) {
        skippedItems.push(`${canonical}:system.${key}`);
      }
    }
  }
}

function extractCommonEditorSettings(
  json: Record<string, unknown>,
  editorKind: 'sch' | 'sym' | 'pcb' | 'fp',
): DeepPartial<EditorProfileSettings> {
  const patch: DeepPartial<EditorProfileSettings> = {};
  let defaultUnit: DisplayUnits = 'mm';

  if (isPlainObject(json.system)) {
    const units = mapUnits(json.system.units);
    if (units) {
      patch.units = units;
      defaultUnit = units;
    }
  }

  if (isPlainObject(json.window)) {
    if (isPlainObject(json.window.cursor)) {
      const cursorStyle = mapCursorStyle(json.window.cursor.cross_hair_mode);
      if (cursorStyle) {
        patch.cursorStyle = cursorStyle;
      }
    }

    if (isPlainObject(json.window.grid)) {
      const gridRaw = json.window.grid;
      const gridPatch: Partial<EditorGridSettings> = {};

      if (typeof gridRaw.show === 'boolean') {
        gridPatch.visible = gridRaw.show;
      }
      const style = mapGridStyle(gridRaw.style);
      if (style) {
        gridPatch.style = style;
      }
      if (
        typeof gridRaw.min_spacing === 'number' &&
        Number.isFinite(gridRaw.min_spacing) &&
        gridRaw.min_spacing > 0
      ) {
        gridPatch.minSpacingPx = gridRaw.min_spacing;
      }
      if (typeof gridRaw.overrides_enabled === 'boolean') {
        gridPatch.overridesEnabled = gridRaw.overrides_enabled;
      }

      let parsedByIndex: Array<number | null> = [];
      if (Array.isArray(gridRaw.sizes) && gridRaw.sizes.length > 0) {
        parsedByIndex = gridRaw.sizes.map((entry) => {
          if (isPlainObject(entry)) {
            return (
              parseKiCadDimensionToMm(entry.x, defaultUnit) ??
              parseKiCadDimensionToMm(entry.y, defaultUnit) ??
              parseKiCadDimensionToMm(entry.name, defaultUnit)
            );
          }
          return parseKiCadDimensionToMm(entry, defaultUnit);
        });
        const presets = parsedByIndex.filter((v): v is number => v !== null);
        if (presets.length > 0) {
          gridPatch.presetsMm = presets;
        }
      } else {
        parsedByIndex = [...KICAD_DEFAULT_GRID_PRESETS_MM[editorKind]];
      }

      if (typeof gridRaw.last_size === 'number' && Number.isInteger(gridRaw.last_size)) {
        if (gridRaw.last_size >= 0 && gridRaw.last_size < parsedByIndex.length) {
          const selected = parsedByIndex[gridRaw.last_size];
          if (selected !== null) {
            gridPatch.stepMm = selected;
          }
        } else {
          const userGrid =
            parseKiCadDimensionToMm(gridRaw.user_grid_x, defaultUnit) ??
            parseKiCadDimensionToMm(gridRaw.user_grid_y, defaultUnit);
          if (userGrid !== null) {
            gridPatch.stepMm = userGrid;
          }
        }
      } else if (gridPatch.stepMm === undefined) {
        const userGrid =
          parseKiCadDimensionToMm(gridRaw.user_grid_x, defaultUnit) ??
          parseKiCadDimensionToMm(gridRaw.user_grid_y, defaultUnit);
        if (userGrid !== null) {
          gridPatch.stepMm = userGrid;
        }
      }

      if (Object.keys(gridPatch).length > 0) {
        patch.grid = gridPatch;
      }
    }
  }

  return patch;
}

function extractColorOverrides(
  canonical: string,
  node: unknown,
  prefix: string,
  out: Record<string, string>,
  skippedItems: string[],
): void {
  if (!isPlainObject(node)) {
    return;
  }
  for (const [key, val] of Object.entries(node)) {
    if (UNSAFE_KEYS.has(key)) {
      continue;
    }
    if (prefix === '' && (key === 'meta' || key === 'name')) {
      continue;
    }
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (COLOR_STRING_RE.test(trimmed)) {
        out[fullKey] = trimmed;
      } else {
        skippedItems.push(`${canonical}:${fullKey}`);
      }
    } else if (isPlainObject(val)) {
      extractColorOverrides(canonical, val, fullKey, out, skippedItems);
    } else {
      skippedItems.push(`${canonical}:${fullKey}`);
    }
  }
}

export function importKiCadDesktopProfile(
  files: ReadonlyMap<string, Uint8Array | string>,
  currentProfile?: UserProfileV1,
): {
  profilePatch: DeepPartial<UserProfileV1>;
  merged: UserProfileV1;
  report: ProfileImportReport;
} {
  const baseProfile = currentProfile ?? createDefaultUserProfile();
  const report: ProfileImportReport = {
    importedSections: [],
    importedFiles: [],
    skippedItems: [],
    warnings: [],
  };

  const importedSectionSet = new Set<string>();
  const addSection = (section: string): void => {
    if (!importedSectionSet.has(section)) {
      importedSectionSet.add(section);
      report.importedSections.push(section);
    }
  };

  const profilePatch: DeepPartial<UserProfileV1> = {};
  const parsedConfigs = new Map<string, Record<string, unknown>>();
  const parsedColors: Array<{
    canonical: string;
    themeName: string;
    json: Record<string, unknown>;
  }> = [];

  for (const [rawPath, rawContent] of files) {
    const resolved = resolveCanonicalConfigPath(rawPath);
    if (resolved.kind === 'unknown') {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeText(rawContent));
    } catch (err) {
      report.warnings.push(
        `${resolved.canonical}: failed to parse JSON (${err instanceof Error ? err.message : String(err)})`,
      );
      continue;
    }

    if (!isPlainObject(parsed)) {
      report.warnings.push(`${resolved.canonical}: JSON root must be an object`);
      continue;
    }

    if (resolved.kind === 'config') {
      const expectedVersion = EXPECTED_META_VERSIONS[resolved.canonical];
      if (isPlainObject(parsed.meta) && parsed.meta.version !== undefined) {
        if (parsed.meta.version !== expectedVersion) {
          report.warnings.push(
            `${resolved.canonical}: unknown meta.version ${String(parsed.meta.version)} (expected ${expectedVersion}); extracting recognized fields`,
          );
        }
      }
      parsedConfigs.set(resolved.canonical, parsed);
    } else if (resolved.kind === 'color' && resolved.colorThemeName) {
      parsedColors.push({
        canonical: resolved.canonical,
        themeName: resolved.colorThemeName,
        json: parsed,
      });
    }
  }

  // 1. kicad_common.json
  const commonJson = parsedConfigs.get('kicad_common.json');
  if (commonJson) {
    report.importedFiles.push('kicad_common.json');
    recordSkippedWxAndSystemKeys('kicad_common.json', commonJson, report.skippedItems);

    if (isPlainObject(commonJson.input)) {
      const inputRaw = commonJson.input;
      const inputPatch: Partial<UserProfileV1['input']> = {};
      if (typeof inputRaw.center_on_zoom === 'boolean') {
        inputPatch.centerOnZoom = inputRaw.center_on_zoom;
      }
      if (typeof inputRaw.zoom_acceleration === 'boolean') {
        inputPatch.zoomAcceleration = inputRaw.zoom_acceleration;
      }
      if (typeof inputRaw.reverse_scroll_zoom === 'boolean') {
        inputPatch.reverseScrollZoom = inputRaw.reverse_scroll_zoom;
      }
      if (typeof inputRaw.auto_pan === 'boolean') {
        inputPatch.autoPan = inputRaw.auto_pan;
      }
      if (typeof inputRaw.horizontal_pan === 'boolean') {
        inputPatch.horizontalPan = inputRaw.horizontal_pan;
      }
      if (typeof inputRaw.reverse_scroll_pan_h === 'boolean') {
        inputPatch.reverseScrollPanH = inputRaw.reverse_scroll_pan_h;
      }
      if (Object.keys(inputPatch).length > 0) {
        profilePatch.input = inputPatch;
        addSection('input');
      }
    }

    if (isPlainObject(commonJson.appearance)) {
      const appPatch: Partial<UserProfileV1['appearance']> = {
        ...(profilePatch.appearance as Partial<UserProfileV1['appearance']> | undefined),
      };
      let changed = false;
      if (
        typeof commonJson.appearance.hicontrast_dimming_factor === 'number' &&
        Number.isFinite(commonJson.appearance.hicontrast_dimming_factor) &&
        commonJson.appearance.hicontrast_dimming_factor > 0
      ) {
        appPatch.hicontrastDimmingFactor = commonJson.appearance.hicontrast_dimming_factor;
        changed = true;
      }
      if (
        typeof commonJson.appearance.color_theme === 'string' &&
        commonJson.appearance.color_theme.trim().length > 0 &&
        !appPatch.colorTheme
      ) {
        appPatch.colorTheme = commonJson.appearance.color_theme.trim();
        changed = true;
      }
      if (changed) {
        profilePatch.appearance = appPatch;
        addSection('appearance');
      }
    }
  }

  // 2. eeschema.json -> editors.sch + appearance.colorTheme
  const eeschemaJson = parsedConfigs.get('eeschema.json');
  if (eeschemaJson) {
    report.importedFiles.push('eeschema.json');
    recordSkippedWxAndSystemKeys('eeschema.json', eeschemaJson, report.skippedItems);

    const schPatch = extractCommonEditorSettings(eeschemaJson, 'sch');
    if (isPlainObject(eeschemaJson.appearance)) {
      const app = eeschemaJson.appearance;
      if (typeof app.show_hidden_pins === 'boolean') schPatch.showHiddenPins = app.show_hidden_pins;
      if (typeof app.show_hidden_fields === 'boolean') {
        schPatch.showHiddenFields = app.show_hidden_fields;
      }
      if (typeof app.show_directive_labels === 'boolean') {
        schPatch.showDirectiveLabels = app.show_directive_labels;
      }
      if (typeof app.show_erc_errors === 'boolean') schPatch.showErcErrors = app.show_erc_errors;
      if (typeof app.show_erc_warnings === 'boolean') {
        schPatch.showErcWarnings = app.show_erc_warnings;
      }
      if (typeof app.show_erc_exclusions === 'boolean') {
        schPatch.showErcExclusions = app.show_erc_exclusions;
      }
      if (typeof app.color_theme === 'string' && app.color_theme.trim().length > 0) {
        profilePatch.appearance = {
          ...(profilePatch.appearance as Partial<UserProfileV1['appearance']> | undefined),
          colorTheme: app.color_theme.trim(),
        };
        addSection('appearance');
      }
    }

    if (Object.keys(schPatch).length > 0) {
      profilePatch.editors = { ...(profilePatch.editors ?? {}), sch: schPatch };
      addSection('editors.sch');
    }
  }

  // 3. pcbnew.json -> editors.pcb + routing + appearance.colorTheme
  const pcbnewJson = parsedConfigs.get('pcbnew.json');
  if (pcbnewJson) {
    report.importedFiles.push('pcbnew.json');
    recordSkippedWxAndSystemKeys('pcbnew.json', pcbnewJson, report.skippedItems);

    const pcbPatch = extractCommonEditorSettings(pcbnewJson, 'pcb');
    const routingPatch: Partial<UserProfileV1['routing']> = {
      ...(profilePatch.routing as Partial<UserProfileV1['routing']> | undefined),
    };
    let hasRouting = false;

    if (isPlainObject(pcbnewJson.pcb_display)) {
      const disp = pcbnewJson.pcb_display;
      if (typeof disp.track_fill === 'boolean') pcbPatch.trackFill = disp.track_fill;
      if (typeof disp.via_fill === 'boolean') pcbPatch.viaFill = disp.via_fill;
      if (typeof disp.pad_fill === 'boolean') pcbPatch.padFill = disp.pad_fill;
      if (typeof disp.pad_numbers === 'boolean') pcbPatch.padNumbers = disp.pad_numbers;
      if (typeof disp.pad_clearance === 'boolean') pcbPatch.padClearance = disp.pad_clearance;
      if (typeof disp.ratsnest_global === 'boolean') pcbPatch.ratsnestGlobal = disp.ratsnest_global;
      if (typeof disp.ratsnest_footprint === 'boolean') {
        pcbPatch.ratsnestFootprint = disp.ratsnest_footprint;
      }
      if (typeof disp.show_page_borders === 'boolean') {
        pcbPatch.showPageBorders = disp.show_page_borders;
      }
      const showClearance = mapClearanceOption(disp.track_clearance_mode);
      if (showClearance) {
        routingPatch.showClearance = showClearance;
        hasRouting = true;
      }
    }

    if (isPlainObject(pcbnewJson.editing)) {
      const magneticPads = mapMagneticOption(pcbnewJson.editing.magnetic_pads);
      if (magneticPads) {
        routingPatch.magneticPads = magneticPads;
        hasRouting = true;
      }
      const magneticTracks = mapMagneticOption(pcbnewJson.editing.magnetic_tracks);
      if (magneticTracks) {
        routingPatch.magneticTracks = magneticTracks;
        hasRouting = true;
      }
    }

    if (isPlainObject(pcbnewJson.tools) && isPlainObject(pcbnewJson.tools.pns)) {
      const mode = mapPnsMode(pcbnewJson.tools.pns.mode);
      if (mode) {
        routingPatch.mode = mode;
        hasRouting = true;
      }
    }

    if (
      isPlainObject(pcbnewJson.appearance) &&
      typeof pcbnewJson.appearance.color_theme === 'string' &&
      pcbnewJson.appearance.color_theme.trim().length > 0 &&
      !profilePatch.appearance?.colorTheme
    ) {
      profilePatch.appearance = {
        ...(profilePatch.appearance as Partial<UserProfileV1['appearance']> | undefined),
        colorTheme: pcbnewJson.appearance.color_theme.trim(),
      };
      addSection('appearance');
    }

    if (Object.keys(pcbPatch).length > 0) {
      profilePatch.editors = { ...(profilePatch.editors ?? {}), pcb: pcbPatch };
      addSection('editors.pcb');
    }
    if (hasRouting) {
      profilePatch.routing = routingPatch;
      addSection('routing');
    }
  }

  // 4. symbol_editor.json -> editors.sym
  const symJson = parsedConfigs.get('symbol_editor.json');
  if (symJson) {
    report.importedFiles.push('symbol_editor.json');
    recordSkippedWxAndSystemKeys('symbol_editor.json', symJson, report.skippedItems);

    const symPatch = extractCommonEditorSettings(symJson, 'sym');
    if (typeof symJson.show_pin_electrical_type === 'boolean') {
      symPatch.showPinElectricalType = symJson.show_pin_electrical_type;
    }
    if (typeof symJson.show_hidden_lib_pins === 'boolean') {
      symPatch.showHiddenPins = symJson.show_hidden_lib_pins;
    }
    if (typeof symJson.show_hidden_lib_fields === 'boolean') {
      symPatch.showHiddenFields = symJson.show_hidden_lib_fields;
    }

    if (
      isPlainObject(symJson.appearance) &&
      typeof symJson.appearance.color_theme === 'string' &&
      symJson.appearance.color_theme.trim().length > 0 &&
      !profilePatch.appearance?.colorTheme
    ) {
      profilePatch.appearance = {
        ...(profilePatch.appearance as Partial<UserProfileV1['appearance']> | undefined),
        colorTheme: symJson.appearance.color_theme.trim(),
      };
      addSection('appearance');
    }

    if (Object.keys(symPatch).length > 0) {
      profilePatch.editors = { ...(profilePatch.editors ?? {}), sym: symPatch };
      addSection('editors.sym');
    }
  }

  // 5. fpedit.json -> editors.fp
  const fpJson = parsedConfigs.get('fpedit.json');
  if (fpJson) {
    report.importedFiles.push('fpedit.json');
    recordSkippedWxAndSystemKeys('fpedit.json', fpJson, report.skippedItems);

    const fpPatch = extractCommonEditorSettings(fpJson, 'fp');
    if (isPlainObject(fpJson.editing) && !profilePatch.routing?.magneticPads) {
      const magneticPads = mapMagneticOption(fpJson.editing.magnetic_pads);
      if (magneticPads) {
        profilePatch.routing = {
          ...(profilePatch.routing as Partial<UserProfileV1['routing']> | undefined),
          magneticPads,
        };
        addSection('routing');
      }
    }

    if (
      isPlainObject(fpJson.appearance) &&
      typeof fpJson.appearance.color_theme === 'string' &&
      fpJson.appearance.color_theme.trim().length > 0 &&
      !profilePatch.appearance?.colorTheme
    ) {
      profilePatch.appearance = {
        ...(profilePatch.appearance as Partial<UserProfileV1['appearance']> | undefined),
        colorTheme: fpJson.appearance.color_theme.trim(),
      };
      addSection('appearance');
    }

    if (Object.keys(fpPatch).length > 0) {
      profilePatch.editors = { ...(profilePatch.editors ?? {}), fp: fpPatch };
      addSection('editors.fp');
    }
  }

  // 6. colors/*.json
  if (parsedColors.length > 0) {
    const requestedTheme = profilePatch.appearance?.colorTheme;
    const customColors: Record<string, string> = {};
    for (const colorFile of parsedColors) {
      const fileThemeName =
        typeof colorFile.json.name === 'string' && colorFile.json.name.trim().length > 0
          ? colorFile.json.name.trim()
          : colorFile.themeName;
      const matchesRequested =
        !requestedTheme ||
        requestedTheme === '_builtin_default' ||
        colorFile.themeName === requestedTheme ||
        fileThemeName === requestedTheme;

      if (!matchesRequested) {
        report.skippedItems.push(colorFile.canonical);
        continue;
      }

      report.importedFiles.push(colorFile.canonical);
      const extracted: Record<string, string> = {};
      extractColorOverrides(
        colorFile.canonical,
        colorFile.json,
        '',
        extracted,
        report.skippedItems,
      );
      if (Object.keys(extracted).length > 0) {
        Object.assign(customColors, extracted);
        addSection('colors');
      }
    }

    if (Object.keys(customColors).length > 0) {
      profilePatch.appearance = {
        ...(profilePatch.appearance as Partial<UserProfileV1['appearance']> | undefined),
        customColors,
      };
      addSection('appearance');
    }
  }

  const merged = mergeUserProfile(baseProfile, profilePatch);
  return { profilePatch, merged, report };
}
