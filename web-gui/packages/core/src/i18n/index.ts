import { create } from 'zustand';
import en from './en.json';
import ru from './ru.json';

export type Locale = 'en' | 'ru';
export const LOCALE_STORAGE_KEY = 'kicad-web-gui.locale.v1';

export type TranslationDictionary = typeof en;

export const dictionaries: Record<Locale, TranslationDictionary> = {
  en,
  ru,
};

export type Translator = (key: string, params?: Record<string, string | number>) => string;

function lookupKey(dict: Record<string, unknown>, key: string): string | undefined {
  const parts = key.split('.');
  let current: unknown = dict;
  for (const part of parts) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, part)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === 'string' ? current : undefined;
}

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) {
    return template;
  }
  return template.replace(/\{(\w+)\}/g, (full, name: string) => {
    if (Object.hasOwn(params, name) && params[name] !== undefined) {
      return String(params[name]);
    }
    return full;
  });
}

/**
 * Creates a translator function `t(key, params?)` for the specified locale with `{param}` interpolation
 * and fallback to `en` if a key is missing.
 */
export function createTranslator(locale: Locale = 'en'): Translator {
  const primary = dictionaries[locale] ?? dictionaries.en;
  const fallback = dictionaries.en;

  return (key: string, params?: Record<string, string | number>): string => {
    const raw =
      lookupKey(primary as unknown as Record<string, unknown>, key) ??
      lookupKey(fallback as unknown as Record<string, unknown>, key);
    if (raw === undefined) {
      return key;
    }
    return interpolate(raw, params);
  };
}

/**
 * Formats a numeric value using locale-specific decimal formatting (`10.5` in `en`, `10,5` in `ru`).
 */
export function formatNumber(
  value: number,
  locale: Locale = 'en',
  maxDigits: number = 2,
): string {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  const intlLocale = locale === 'ru' ? 'ru-RU' : 'en-US';
  return new Intl.NumberFormat(intlLocale, {
    maximumFractionDigits: maxDigits,
    useGrouping: false,
  }).format(value);
}

export function readPersistedLocale(): Locale {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    const saved = storage?.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'en' || saved === 'ru') {
      return saved;
    }
  } catch {
    // Ignore storage access errors in restricted browser contexts or headless environments.
  }
  return 'en';
}

export function persistLocale(locale: Locale): void {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    storage?.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage access errors in restricted browser contexts or headless environments.
  }
}

export interface LocaleState {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
}

export const useLocaleStore = create<LocaleState>((set, get) => ({
  locale: readPersistedLocale(),
  setLocale: (locale) => {
    const normalized: Locale = locale === 'ru' ? 'ru' : 'en';
    persistLocale(normalized);
    set({ locale: normalized });
  },
  toggleLocale: () => {
    const next: Locale = get().locale === 'en' ? 'ru' : 'en';
    persistLocale(next);
    set({ locale: next });
  },
}));
