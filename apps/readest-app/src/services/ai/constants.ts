import type { AISettings } from './types';

export const DEFAULT_AI_SETTINGS: AISettings = {
  enabled: false,
  spoilerProtection: true,
  maxContextChunks: 10,
  indexingMode: 'on-demand',
  reedy: { enabled: false },
};
