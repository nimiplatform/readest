import { readingTranslator } from '../custom';
import type { TranslationProvider } from '../types';

export type TranslatorName = string;
export const getTranslators = (): TranslationProvider[] => [readingTranslator];
// Previously saved service names retain their reading language and prompt.
export const getTranslator = (_name: TranslatorName): TranslationProvider => readingTranslator;

/**
 * Single source of truth for "can this provider actually be used right now?".
 * Used by auto-selection / fallback logic in `useTranslator`, the settings
 * panel, and the translator popup. Disabled providers (e.g. temporarily down
 * upstream services) are still returned from `getTranslators()` so the UI can
 * render them greyed out, but this predicate excludes them so they can never
 * be chosen or fallen back to.
 */
export const isTranslatorAvailable = (
  translator: TranslationProvider,
  hasToken: boolean,
  hasPremium: boolean,
): boolean => {
  if (translator.disabled) return false;
  if (translator.premiumRequired && !hasPremium) return false;
  if (translator.quotaExceeded) return false;
  if (translator.authRequired && !hasToken) return false;
  return true;
};

/**
 * Builds the user-facing dropdown label for a provider, appending a short
 * status suffix when the provider is unavailable. Kept next to
 * `isTranslatorAvailable` so the two stay in sync when a new unavailability
 * reason is added. The `_` translation function is passed in so this module
 * stays free of React imports.
 */
export const getTranslatorDisplayLabel = (
  translator: TranslationProvider,
  hasToken: boolean,
  hasPremium: boolean,
  _: (key: string) => string,
): string => {
  if (translator.disabled) {
    return translator.requiresApp
      ? `${translator.label} (${_('App only')})`
      : `${translator.label}`;
  }
  if (translator.premiumRequired && !hasPremium) {
    return `${translator.label} (${_('Premium')})`;
  }
  if (translator.authRequired && !hasToken) {
    return `${translator.label} (${_('Login Required')})`;
  }
  if (translator.quotaExceeded) {
    return `${translator.label} (${_('Quota Exceeded')})`;
  }
  return translator.label;
};
