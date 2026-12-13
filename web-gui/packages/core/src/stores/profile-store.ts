import { create } from 'zustand';
import type {
  EditorGridSettings,
  EditorKind,
  ProfileProvider,
  UserProfileV1,
} from '@kicad-web-gui/protocol';
import { useLocaleStore } from '../i18n/index.js';
import {
  type DeepPartial,
  createDefaultUserProfile,
  mergeUserProfile,
  normalizeUserProfile,
} from '../profile.js';

const SAVE_DEBOUNCE_MS = 250;

export interface ProfileState {
  profile: UserProfileV1;
  provider: ProfileProvider | null;
  loaded: boolean;
  saving: boolean;
  lastError: string | null;

  setProvider: (provider: ProfileProvider | null) => void;
  initProfile: (provider: ProfileProvider) => Promise<UserProfileV1>;
  updateProfile: (patch: DeepPartial<UserProfileV1>) => UserProfileV1;
  updateEditorGrid: (
    editorKind: EditorKind,
    gridPatch: Partial<EditorGridSettings>,
  ) => UserProfileV1;
  replaceProfile: (next: UserProfileV1) => Promise<void>;
  resetProfile: () => Promise<UserProfileV1>;
  flushProfileSave: () => Promise<void>;
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let hasPendingWrite = false;
let inFlightSave: Promise<void> | null = null;

function clearDebounceTimer(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function syncLocaleFromProfile(profile: UserProfileV1): void {
  const locale = profile.ui.locale;
  if (locale === 'en' || locale === 'ru') {
    const localeStore = useLocaleStore.getState();
    if (localeStore.locale !== locale) {
      localeStore.setLocale(locale);
    }
  }
}

function arraysEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (Math.abs(a[i] - b[i]) > 1e-9) {
      return false;
    }
  }
  return true;
}

function isGridPatchNoOp(
  current: EditorGridSettings,
  patch: Partial<EditorGridSettings>,
): boolean {
  if (patch.visible !== undefined && patch.visible !== current.visible) {
    return false;
  }
  if (
    patch.stepMm !== undefined &&
    Number.isFinite(patch.stepMm) &&
    patch.stepMm > 0
  ) {
    const clampedStep = Math.max(0.001, Math.min(254, patch.stepMm));
    if (Math.abs(clampedStep - current.stepMm) > 1e-9) {
      return false;
    }
  }
  if (patch.style !== undefined && patch.style !== current.style) {
    return false;
  }
  if (
    patch.minSpacingPx !== undefined &&
    Number.isFinite(patch.minSpacingPx) &&
    patch.minSpacingPx > 0
  ) {
    const clampedSpacing = Math.max(2, Math.min(200, patch.minSpacingPx));
    if (Math.abs(clampedSpacing - current.minSpacingPx) > 1e-9) {
      return false;
    }
  }
  if (
    patch.overridesEnabled !== undefined &&
    patch.overridesEnabled !== current.overridesEnabled
  ) {
    return false;
  }
  if (patch.presetsMm !== undefined && !arraysEqual(patch.presetsMm, current.presetsMm)) {
    return false;
  }
  return true;
}

async function runSave(
  get: () => ProfileState,
  set: (partial: Partial<ProfileState>) => void,
  snapshot: UserProfileV1,
): Promise<void> {
  const previous = inFlightSave;
  let task: Promise<void> | null = null;
  task = (async () => {
    if (previous) {
      try {
        await previous;
      } catch {
        // Prior save error already captured
      }
    }
    const provider = get().provider;
    if (!provider) {
      return;
    }
    set({ saving: true, lastError: null });
    try {
      await provider.saveProfile(snapshot);
    } catch (err) {
      set({ lastError: err instanceof Error ? err.message : String(err) });
    } finally {
      if (inFlightSave === task) {
        inFlightSave = null;
        set({ saving: false });
      }
    }
  })();
  inFlightSave = task;
  await task;
}

export const useProfileStore = create<ProfileState>((set, get) => ({
  profile: createDefaultUserProfile(),
  provider: null,
  loaded: false,
  saving: false,
  lastError: null,

  setProvider: (provider) => {
    set({ provider });
  },

  initProfile: async (provider) => {
    clearDebounceTimer();
    hasPendingWrite = false;
    set({ provider, lastError: null });

    let next: UserProfileV1;
    let loadError: string | null = null;
    try {
      const raw = await provider.loadProfile();
      next = raw ? normalizeUserProfile(raw) : createDefaultUserProfile();
    } catch (err) {
      next = createDefaultUserProfile();
      loadError = err instanceof Error ? err.message : String(err);
    }

    syncLocaleFromProfile(next);
    set({
      profile: next,
      loaded: true,
      lastError: loadError,
    });
    return next;
  },

  updateProfile: (patch) => {
    const next = mergeUserProfile(get().profile, patch);
    set({ profile: next, lastError: null });
    syncLocaleFromProfile(next);

    if (get().provider) {
      hasPendingWrite = true;
      clearDebounceTimer();
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (!hasPendingWrite) {
          return;
        }
        hasPendingWrite = false;
        void runSave(get, set, get().profile);
      }, SAVE_DEBOUNCE_MS);
    }

    return next;
  },

  updateEditorGrid: (editorKind, gridPatch) => {
    const current = get().profile;
    const currentGrid = current.editors[editorKind].grid;
    if (isGridPatchNoOp(currentGrid, gridPatch)) {
      return current;
    }
    const editorsPatch: DeepPartial<UserProfileV1['editors']> = {};
    editorsPatch[editorKind] = { grid: gridPatch };
    return get().updateProfile({
      editors: editorsPatch,
    });
  },

  replaceProfile: async (next) => {
    clearDebounceTimer();
    hasPendingWrite = false;
    const normalized = normalizeUserProfile(next);
    set({ profile: normalized, loaded: true, lastError: null });
    syncLocaleFromProfile(normalized);
    if (get().provider) {
      await runSave(get, set, normalized);
    }
  },

  resetProfile: async () => {
    clearDebounceTimer();
    hasPendingWrite = false;
    const defaults = createDefaultUserProfile();
    const provider = get().provider;
    set({ profile: defaults, loaded: true, lastError: null });
    if (inFlightSave) {
      try {
        await inFlightSave;
      } catch {
        // Prior save error already captured
      }
      set({ lastError: null });
    }
    if (provider?.resetProfile) {
      set({ saving: true });
      try {
        await provider.resetProfile();
      } catch (err) {
        set({ lastError: err instanceof Error ? err.message : String(err) });
      } finally {
        set({ saving: false });
      }
    }
    return defaults;
  },

  flushProfileSave: async () => {
    clearDebounceTimer();
    if (hasPendingWrite) {
      hasPendingWrite = false;
      await runSave(get, set, get().profile);
      return;
    }
    if (inFlightSave) {
      await inFlightSave;
    }
  },
}));
