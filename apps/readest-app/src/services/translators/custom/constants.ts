export const CUSTOM_TRANSLATOR_PREFIX = 'custom:';

export const isCustomTranslatorName = (name: string | undefined): boolean =>
  !!name?.startsWith(CUSTOM_TRANSLATOR_PREFIX);

export const NIMI_TRANSLATOR: import('@/types/translation').CustomTranslator = {
  id: 'nimi',
  type: 'nimi',
  name: 'Nimi',
  addedAt: 0,
  updatedAt: 0,
};
