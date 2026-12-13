import type {
  CursorStyle,
  DisplayUnits,
  EditorGridSettings,
  EditorProfileSettings,
  GridStyle,
  LibraryScopeFilter,
  LibrarySourceConfig,
  LibrarySourceFormat,
  LibrarySourceKind,
  LibrarySourceScope,
  LibrarySourceStatus,
  LibraryUiProfileSettings,
  MagneticOption,
  MenuBarMode,
  RoutingMode,
  UserProfileV1,
} from '@kicad-web-gui/protocol';

export const USER_PROFILE_SCHEMA_VERSION = 1 as const;

export type DeepPartial<T> = T extends ReadonlyArray<unknown>
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_GRID_STYLES = new Set<GridStyle>(['dots', 'lines', 'small_crosses']);
const VALID_DISPLAY_UNITS = new Set<DisplayUnits>(['mm', 'mil', 'in']);
const VALID_CURSOR_STYLES = new Set<CursorStyle>(['small_cross', 'full_cross']);
const VALID_ROUTING_MODES = new Set<RoutingMode>(['highlight', 'shove', 'walkaround']);
const VALID_MAGNETIC_OPTIONS = new Set<MagneticOption>(['off', 'routing', 'always']);
const VALID_LIBRARY_SOURCE_KINDS = new Set<LibrarySourceKind>([
  'kicad_sym',
  'kicad_lib',
  'kicad_pretty',
  'folder',
  'sqlite_dbl',
  'http',
]);
const VALID_LIBRARY_SOURCE_FORMATS = new Set<LibrarySourceFormat>([
  'kicad_sym',
  'kicad_lib',
  'kicad_sch_embedded',
  'kicad_pretty',
  'kicad_mod',
  'sqlite_dbl',
  'sqlite_auto',
  'postgres_dbl',
  'mysql_dbl',
  'odbc_dbl',
  'http',
  'httplib',
  'sym_lib_table',
  'fp_lib_table',
  'folder',
]);
const VALID_LIBRARY_SOURCE_SCOPES = new Set<LibrarySourceScope>(['project', 'global']);
const VALID_LIBRARY_SOURCE_STATUSES = new Set<LibrarySourceStatus>([
  'ready',
  'needs_reconnect',
  'needs_db',
  'needs_bridge',
  'missing_local',
  'indexing',
  'error',
  'disabled',
]);
const VALID_LIBRARY_SCOPE_FILTERS = new Set<LibraryScopeFilter>(['all', 'project', 'global']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalizePositiveClamped(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return clamp(value, min, max);
}

function normalizePresetsMm(value: unknown, fallback: readonly number[]): number[] {
  if (!Array.isArray(value)) {
    return [...fallback];
  }
  const unique = new Set<number>();
  for (const item of value) {
    if (typeof item === 'number' && Number.isFinite(item) && item > 0) {
      unique.add(item);
    }
  }
  if (unique.size === 0) {
    return [...fallback];
  }
  return [...unique].sort((a, b) => a - b);
}

function normalizeGridSettings(
  raw: unknown,
  fallback: EditorGridSettings,
): EditorGridSettings {
  if (!isPlainObject(raw)) {
    return { ...fallback, presetsMm: [...fallback.presetsMm] };
  }
  return {
    visible: typeof raw.visible === 'boolean' ? raw.visible : fallback.visible,
    stepMm: normalizePositiveClamped(raw.stepMm, fallback.stepMm, 0.001, 254),
    presetsMm: normalizePresetsMm(raw.presetsMm, fallback.presetsMm),
    style:
      typeof raw.style === 'string' && VALID_GRID_STYLES.has(raw.style as GridStyle)
        ? (raw.style as GridStyle)
        : fallback.style,
    minSpacingPx: normalizePositiveClamped(raw.minSpacingPx, fallback.minSpacingPx, 2, 200),
    overridesEnabled:
      typeof raw.overridesEnabled === 'boolean'
        ? raw.overridesEnabled
        : fallback.overridesEnabled,
  };
}

function normalizeOptionalBoolean(value: unknown, fallback: boolean | undefined): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  return fallback;
}

function normalizeEditorSettings(
  raw: unknown,
  fallback: EditorProfileSettings,
  mode: 'sch' | 'pcb',
): EditorProfileSettings {
  if (!isPlainObject(raw)) {
    return {
      ...fallback,
      grid: { ...fallback.grid, presetsMm: [...fallback.grid.presetsMm] },
    };
  }

  const base: EditorProfileSettings = {
    grid: normalizeGridSettings(raw.grid, fallback.grid),
    units:
      typeof raw.units === 'string' && VALID_DISPLAY_UNITS.has(raw.units as DisplayUnits)
        ? (raw.units as DisplayUnits)
        : fallback.units,
    cursorStyle:
      typeof raw.cursorStyle === 'string' &&
      VALID_CURSOR_STYLES.has(raw.cursorStyle as CursorStyle)
        ? (raw.cursorStyle as CursorStyle)
        : fallback.cursorStyle,
  };

  if (mode === 'pcb') {
    base.trackFill = normalizeOptionalBoolean(raw.trackFill, fallback.trackFill);
    base.viaFill = normalizeOptionalBoolean(raw.viaFill, fallback.viaFill);
    base.padFill = normalizeOptionalBoolean(raw.padFill, fallback.padFill);
    base.padNumbers = normalizeOptionalBoolean(raw.padNumbers, fallback.padNumbers);
    base.padClearance = normalizeOptionalBoolean(raw.padClearance, fallback.padClearance);
    base.ratsnestGlobal = normalizeOptionalBoolean(raw.ratsnestGlobal, fallback.ratsnestGlobal);
    base.ratsnestFootprint = normalizeOptionalBoolean(
      raw.ratsnestFootprint,
      fallback.ratsnestFootprint,
    );
    base.showPageBorders = normalizeOptionalBoolean(raw.showPageBorders, fallback.showPageBorders);
  } else {
    base.showHiddenPins = normalizeOptionalBoolean(raw.showHiddenPins, fallback.showHiddenPins);
    base.showHiddenFields = normalizeOptionalBoolean(
      raw.showHiddenFields,
      fallback.showHiddenFields,
    );
    base.showDirectiveLabels = normalizeOptionalBoolean(
      raw.showDirectiveLabels,
      fallback.showDirectiveLabels,
    );
    base.showErcErrors = normalizeOptionalBoolean(raw.showErcErrors, fallback.showErcErrors);
    base.showErcWarnings = normalizeOptionalBoolean(raw.showErcWarnings, fallback.showErcWarnings);
    base.showErcExclusions = normalizeOptionalBoolean(
      raw.showErcExclusions,
      fallback.showErcExclusions,
    );
    base.showPinElectricalType = normalizeOptionalBoolean(
      raw.showPinElectricalType,
      fallback.showPinElectricalType,
    );
  }

  return base;
}

function normalizeStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainObject(raw)) {
    return out;
  }
  for (const [key, val] of Object.entries(raw)) {
    if (UNSAFE_KEYS.has(key) || typeof val !== 'string') {
      continue;
    }
    out[key] = val;
  }
  return out;
}

function normalizeBooleanRecord(raw: unknown): Record<string, boolean> | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const out: Record<string, boolean> = {};
  let hasEntry = false;
  for (const [key, val] of Object.entries(raw)) {
    if (UNSAFE_KEYS.has(key) || typeof val !== 'boolean') {
      continue;
    }
    out[key] = val;
    hasEntry = true;
  }
  return hasEntry ? out : undefined;
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      continue;
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || UNSAFE_KEYS.has(trimmed) || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeUiLibrary(raw: unknown): LibraryUiProfileSettings | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const out: LibraryUiProfileSettings = {};
  const visibleFields = normalizeStringArray(raw.visibleFields);
  if (visibleFields !== undefined) {
    out.visibleFields = visibleFields;
  }
  const columnOrder = normalizeStringArray(raw.columnOrder);
  if (columnOrder !== undefined) {
    out.columnOrder = columnOrder;
  }
  const groupBy = normalizeStringArray(raw.groupBy);
  if (groupBy !== undefined) {
    out.groupBy = groupBy;
  }
  if (
    typeof raw.scopeFilter === 'string' &&
    VALID_LIBRARY_SCOPE_FILTERS.has(raw.scopeFilter as LibraryScopeFilter)
  ) {
    out.scopeFilter = raw.scopeFilter as LibraryScopeFilter;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeLibraryLocation(rawLocation: string): string {
  // Strip user:pass@ (or user@) from URI authority, e.g. postgresql://user:pass@host:5432/db
  let sanitized = rawLocation.replace(
    /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/,
    '$1',
  );
  // Strip ODBC credential key=value segments (Pwd, Password, Uid, User, Username, User ID)
  sanitized = sanitized
    .replace(
      /(?:^|;)\s*(?:Pwd|Password|Uid|User\s+ID|Username|User)\s*=\s*(?:\{[^}]*\}|"[^"]*"|'[^']*'|[^;]*)/gi,
      '',
    )
    .replace(/^;+|;+$/g, '')
    .replace(/;{2,}/g, ';')
    .trim();
  return sanitized;
}

function normalizeLibrarySources(raw: unknown): LibrarySourceConfig[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: LibrarySourceConfig[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      continue;
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || UNSAFE_KEYS.has(id) || seen.has(id)) {
      continue;
    }
    if (
      typeof entry.kind !== 'string' ||
      !VALID_LIBRARY_SOURCE_KINDS.has(entry.kind as LibrarySourceKind)
    ) {
      continue;
    }
    seen.add(id);
    const name =
      typeof entry.name === 'string' && entry.name.trim().length > 0
        ? entry.name.trim()
        : id;
    const scope: LibrarySourceScope =
      typeof entry.scope === 'string' &&
      VALID_LIBRARY_SOURCE_SCOPES.has(entry.scope as LibrarySourceScope)
        ? (entry.scope as LibrarySourceScope)
        : 'global';
    const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : true;

    const normalized: LibrarySourceConfig = {
      id,
      name,
      kind: entry.kind as LibrarySourceKind,
      scope,
      enabled,
    };
    if (
      typeof entry.format === 'string' &&
      VALID_LIBRARY_SOURCE_FORMATS.has(entry.format as LibrarySourceFormat)
    ) {
      normalized.format = entry.format as LibrarySourceFormat;
    }
    if (typeof entry.location === 'string' && entry.location.length > 0) {
      const safeLoc = sanitizeLibraryLocation(entry.location);
      if (safeLoc.length > 0) {
        normalized.location = safeLoc;
      }
    }
    if (typeof entry.description === 'string' && entry.description.trim().length > 0) {
      normalized.description = entry.description.trim();
    }
    if (
      typeof entry.itemCount === 'number' &&
      Number.isFinite(entry.itemCount) &&
      entry.itemCount >= 0
    ) {
      normalized.itemCount = Math.floor(entry.itemCount);
    }
    if (typeof entry.updatedAt === 'string' && entry.updatedAt.trim().length > 0) {
      normalized.updatedAt = entry.updatedAt;
    }
    if (
      typeof entry.status === 'string' &&
      VALID_LIBRARY_SOURCE_STATUSES.has(entry.status as LibrarySourceStatus)
    ) {
      normalized.status = entry.status as LibrarySourceStatus;
    }
    if (typeof entry.error === 'string' && entry.error.length > 0) {
      normalized.error = entry.error;
    }
    if (typeof entry.readonly === 'boolean') {
      normalized.readonly = entry.readonly;
    }
    if (typeof entry.hasToken === 'boolean') {
      normalized.hasToken = entry.hasToken;
    }
    if (typeof entry.hasCredentials === 'boolean') {
      normalized.hasCredentials = entry.hasCredentials;
    }
    if (typeof entry.embedded === 'boolean') {
      normalized.embedded = entry.embedded;
    }
    out.push(normalized);
  }
  return out;
}

function createDefaultSchLikeEditor(): EditorProfileSettings {
  return {
    grid: {
      visible: true,
      stepMm: 1.27,
      presetsMm: [0.254, 0.508, 1.27, 2.54, 5.08],
      style: 'dots',
      minSpacingPx: 10,
      overridesEnabled: true,
    },
    units: 'mm',
    cursorStyle: 'small_cross',
    showHiddenPins: false,
    showHiddenFields: false,
    showDirectiveLabels: true,
    showErcErrors: true,
    showErcWarnings: true,
    showErcExclusions: false,
    showPinElectricalType: true,
  };
}

function createDefaultPcbLikeEditor(): EditorProfileSettings {
  return {
    grid: {
      visible: true,
      stepMm: 0.5,
      presetsMm: [0.05, 0.1, 0.25, 0.5, 1.0, 1.27, 2.54],
      style: 'dots',
      minSpacingPx: 10,
      overridesEnabled: true,
    },
    units: 'mm',
    cursorStyle: 'small_cross',
    trackFill: true,
    viaFill: true,
    padFill: true,
    padNumbers: true,
    padClearance: true,
    ratsnestGlobal: true,
    ratsnestFootprint: true,
    showPageBorders: true,
  };
}

export function createDefaultUserProfile(nowIso?: string): UserProfileV1 {
  const updatedAt =
    typeof nowIso === 'string' && nowIso.trim().length > 0
      ? nowIso
      : new Date().toISOString();

  return {
    schemaVersion: USER_PROFILE_SCHEMA_VERSION,
    updatedAt,
    editors: {
      sch: createDefaultSchLikeEditor(),
      pcb: createDefaultPcbLikeEditor(),
      sym: createDefaultSchLikeEditor(),
      fp: createDefaultPcbLikeEditor(),
    },
    input: {
      centerOnZoom: true,
      zoomAcceleration: false,
      reverseScrollZoom: false,
      autoPan: false,
      horizontalPan: true,
      reverseScrollPanH: false,
    },
    routing: {
      mode: 'walkaround',
      magneticPads: 'routing',
      magneticTracks: 'routing',
      showClearance: 'routing',
    },
    appearance: {
      colorTheme: '_builtin_default',
      hicontrastDimmingFactor: 0.45,
    },
    hotkeys: {},
    ui: {
      menuBarMode: 'compact',
    },
    libraries: [],
  };
}

export function normalizeUserProfile(raw: unknown): UserProfileV1 {
  const defaults = createDefaultUserProfile();
  if (!isPlainObject(raw) || raw.schemaVersion !== USER_PROFILE_SCHEMA_VERSION) {
    return defaults;
  }

  const updatedAt =
    typeof raw.updatedAt === 'string' &&
    raw.updatedAt.trim().length > 0 &&
    !Number.isNaN(Date.parse(raw.updatedAt))
      ? raw.updatedAt
      : defaults.updatedAt;

  const rawEditors = isPlainObject(raw.editors) ? raw.editors : {};
  const rawInput = isPlainObject(raw.input) ? raw.input : {};
  const rawRouting = isPlainObject(raw.routing) ? raw.routing : {};
  const rawAppearance = isPlainObject(raw.appearance) ? raw.appearance : {};
  const rawUi = isPlainObject(raw.ui) ? raw.ui : {};

  const customColors = normalizeStringRecord(rawAppearance.customColors);
  const appearance: UserProfileV1['appearance'] = {
    colorTheme:
      typeof rawAppearance.colorTheme === 'string' && rawAppearance.colorTheme.trim().length > 0
        ? rawAppearance.colorTheme.trim()
        : defaults.appearance.colorTheme,
    hicontrastDimmingFactor: normalizePositiveClamped(
      rawAppearance.hicontrastDimmingFactor,
      defaults.appearance.hicontrastDimmingFactor,
      0.05,
      0.95,
    ),
  };
  if (Object.keys(customColors).length > 0) {
    appearance.customColors = customColors;
  }

  const menuBarMode: MenuBarMode = rawUi.menuBarMode === 'classic' ? 'classic' : 'compact';
  const ui: UserProfileV1['ui'] = {
    menuBarMode,
  };
  if (rawUi.locale === 'en' || rawUi.locale === 'ru') {
    ui.locale = rawUi.locale;
  }
  if (isPlainObject(rawUi.layout)) {
    const layout: NonNullable<UserProfileV1['ui']['layout']> = {};
    if (typeof rawUi.layout.leftOpen === 'boolean') layout.leftOpen = rawUi.layout.leftOpen;
    if (typeof rawUi.layout.rightOpen === 'boolean') layout.rightOpen = rawUi.layout.rightOpen;
    if (
      typeof rawUi.layout.leftWidth === 'number' &&
      Number.isFinite(rawUi.layout.leftWidth) &&
      rawUi.layout.leftWidth > 0
    ) {
      layout.leftWidth = rawUi.layout.leftWidth;
    }
    if (
      typeof rawUi.layout.rightWidth === 'number' &&
      Number.isFinite(rawUi.layout.rightWidth) &&
      rawUi.layout.rightWidth > 0
    ) {
      layout.rightWidth = rawUi.layout.rightWidth;
    }
    if (Object.keys(layout).length > 0) {
      ui.layout = layout;
    }
  }
  const libraryColumns = normalizeBooleanRecord(rawUi.libraryColumns);
  if (libraryColumns) {
    ui.libraryColumns = libraryColumns;
  }
  const uiLibrary = normalizeUiLibrary(rawUi.library);
  if (uiLibrary) {
    ui.library = uiLibrary;
  }

  return {
    schemaVersion: USER_PROFILE_SCHEMA_VERSION,
    updatedAt,
    editors: {
      sch: normalizeEditorSettings(rawEditors.sch, defaults.editors.sch, 'sch'),
      pcb: normalizeEditorSettings(rawEditors.pcb, defaults.editors.pcb, 'pcb'),
      sym: normalizeEditorSettings(rawEditors.sym, defaults.editors.sym, 'sch'),
      fp: normalizeEditorSettings(rawEditors.fp, defaults.editors.fp, 'pcb'),
    },
    input: {
      centerOnZoom:
        typeof rawInput.centerOnZoom === 'boolean'
          ? rawInput.centerOnZoom
          : defaults.input.centerOnZoom,
      zoomAcceleration:
        typeof rawInput.zoomAcceleration === 'boolean'
          ? rawInput.zoomAcceleration
          : defaults.input.zoomAcceleration,
      reverseScrollZoom:
        typeof rawInput.reverseScrollZoom === 'boolean'
          ? rawInput.reverseScrollZoom
          : defaults.input.reverseScrollZoom,
      autoPan:
        typeof rawInput.autoPan === 'boolean' ? rawInput.autoPan : defaults.input.autoPan,
      horizontalPan:
        typeof rawInput.horizontalPan === 'boolean'
          ? rawInput.horizontalPan
          : defaults.input.horizontalPan,
      reverseScrollPanH:
        typeof rawInput.reverseScrollPanH === 'boolean'
          ? rawInput.reverseScrollPanH
          : defaults.input.reverseScrollPanH,
    },
    routing: {
      mode:
        typeof rawRouting.mode === 'string' &&
        VALID_ROUTING_MODES.has(rawRouting.mode as RoutingMode)
          ? (rawRouting.mode as RoutingMode)
          : defaults.routing.mode,
      magneticPads:
        typeof rawRouting.magneticPads === 'string' &&
        VALID_MAGNETIC_OPTIONS.has(rawRouting.magneticPads as MagneticOption)
          ? (rawRouting.magneticPads as MagneticOption)
          : defaults.routing.magneticPads,
      magneticTracks:
        typeof rawRouting.magneticTracks === 'string' &&
        VALID_MAGNETIC_OPTIONS.has(rawRouting.magneticTracks as MagneticOption)
          ? (rawRouting.magneticTracks as MagneticOption)
          : defaults.routing.magneticTracks,
      showClearance:
        typeof rawRouting.showClearance === 'string' &&
        VALID_MAGNETIC_OPTIONS.has(rawRouting.showClearance as MagneticOption)
          ? (rawRouting.showClearance as MagneticOption)
          : defaults.routing.showClearance,
    },
    appearance,
    hotkeys: normalizeStringRecord(raw.hotkeys),
    ui,
    libraries: normalizeLibrarySources(raw.libraries),
  };
}

function assignDefined<T extends Record<string, unknown>>(
  base: T,
  patch: unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  if (!isPlainObject(patch)) {
    return out;
  }
  for (const [key, val] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(key) || val === undefined) {
      continue;
    }
    out[key] = val;
  }
  return out;
}

function mergeEditorPatch(
  base: EditorProfileSettings,
  patch: unknown,
): Record<string, unknown> {
  if (!isPlainObject(patch)) {
    return { ...base, grid: { ...base.grid, presetsMm: [...base.grid.presetsMm] } };
  }
  const mergedGrid = isPlainObject(patch.grid)
    ? assignDefined({ ...base.grid, presetsMm: [...base.grid.presetsMm] }, patch.grid)
    : { ...base.grid, presetsMm: [...base.grid.presetsMm] };
  return {
    ...assignDefined(base as unknown as Record<string, unknown>, patch),
    grid: mergedGrid,
  };
}

export function mergeUserProfile(
  base: UserProfileV1,
  patch: DeepPartial<UserProfileV1> | Partial<UserProfileV1>,
  nowIso?: string,
): UserProfileV1 {
  const normalizedBase = normalizeUserProfile(base);
  const rawPatch = isPlainObject(patch) ? patch : {};
  const patchEditors = isPlainObject(rawPatch.editors) ? rawPatch.editors : {};
  const patchInput = isPlainObject(rawPatch.input) ? rawPatch.input : {};
  const patchRouting = isPlainObject(rawPatch.routing) ? rawPatch.routing : {};
  const patchAppearance = isPlainObject(rawPatch.appearance) ? rawPatch.appearance : {};
  const patchHotkeys = isPlainObject(rawPatch.hotkeys) ? rawPatch.hotkeys : {};
  const patchUi = isPlainObject(rawPatch.ui) ? rawPatch.ui : {};

  const mergedCustomColors =
    normalizedBase.appearance.customColors || isPlainObject(patchAppearance.customColors)
      ? assignDefined(
          normalizedBase.appearance.customColors ?? {},
          patchAppearance.customColors,
        )
      : undefined;

  const mergedLayout =
    normalizedBase.ui.layout || isPlainObject(patchUi.layout)
      ? assignDefined(
          (normalizedBase.ui.layout ?? {}) as Record<string, unknown>,
          patchUi.layout,
        )
      : undefined;

  const mergedLibraryColumns =
    normalizedBase.ui.libraryColumns || isPlainObject(patchUi.libraryColumns)
      ? assignDefined(
          normalizedBase.ui.libraryColumns ?? {},
          patchUi.libraryColumns,
        )
      : undefined;

  const mergedUiLibrary =
    normalizedBase.ui.library || isPlainObject(patchUi.library)
      ? assignDefined(
          (normalizedBase.ui.library ?? {}) as Record<string, unknown>,
          patchUi.library,
        )
      : undefined;

  const mergedLibraries = Array.isArray(rawPatch.libraries)
    ? rawPatch.libraries
    : normalizedBase.libraries;

  const updatedAt =
    typeof nowIso === 'string' && nowIso.trim().length > 0
      ? nowIso
      : new Date().toISOString();

  return normalizeUserProfile({
    schemaVersion: USER_PROFILE_SCHEMA_VERSION,
    updatedAt,
    editors: {
      sch: mergeEditorPatch(normalizedBase.editors.sch, patchEditors.sch),
      pcb: mergeEditorPatch(normalizedBase.editors.pcb, patchEditors.pcb),
      sym: mergeEditorPatch(normalizedBase.editors.sym, patchEditors.sym),
      fp: mergeEditorPatch(normalizedBase.editors.fp, patchEditors.fp),
    },
    input: assignDefined(
      normalizedBase.input as unknown as Record<string, unknown>,
      patchInput,
    ),
    routing: assignDefined(
      normalizedBase.routing as unknown as Record<string, unknown>,
      patchRouting,
    ),
    appearance: {
      ...assignDefined(
        normalizedBase.appearance as unknown as Record<string, unknown>,
        patchAppearance,
      ),
      ...(mergedCustomColors ? { customColors: mergedCustomColors } : {}),
    },
    hotkeys: assignDefined(normalizedBase.hotkeys, patchHotkeys),
    ui: {
      ...assignDefined(
        normalizedBase.ui as unknown as Record<string, unknown>,
        patchUi,
      ),
      ...(mergedLayout ? { layout: mergedLayout } : {}),
      ...(mergedLibraryColumns ? { libraryColumns: mergedLibraryColumns } : {}),
      ...(mergedUiLibrary ? { library: mergedUiLibrary } : {}),
    },
    libraries: mergedLibraries,
  });
}

export function computeProjectLocalStateKey(
  manifestPath?: string,
  projectName?: string,
  projectId?: string,
): string {
  const candidates = [manifestPath, projectName, projectId];
  for (const raw of candidates) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const normalizedSlashes = trimmed.replace(/\\/g, '/');
    const safeSegments = normalizedSlashes
      .split('/')
      .map((seg) => seg.trim())
      .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..' && !UNSAFE_KEYS.has(seg));

    const joined = safeSegments.join('_');
    const sanitized = joined
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^[._-]+/, '')
      .replace(/[._-]+$/, '')
      .slice(0, 120);

    if (sanitized && sanitized !== '.' && sanitized !== '..') {
      return sanitized;
    }
  }
  return 'default-project';
}
