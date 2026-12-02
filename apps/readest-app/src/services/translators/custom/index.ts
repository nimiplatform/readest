import { createNimiTranslator } from './nimi';
import { NIMI_TRANSLATOR } from './constants';
export * from './constants';
export * from './prompts';

export const readingTranslator = createNimiTranslator(NIMI_TRANSLATOR);
