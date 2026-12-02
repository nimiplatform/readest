import { describe, expect, it } from 'vitest';
import { DEFAULT_AI_SETTINGS } from '@/services/ai/constants';

describe('Reading assistant defaults', () => {
  it('keeps spoiler protection on without provisioning a third-party endpoint', () => {
    expect(DEFAULT_AI_SETTINGS.spoilerProtection).toBe(true);
    expect(DEFAULT_AI_SETTINGS).not.toHaveProperty('ollamaBaseUrl');
    expect(DEFAULT_AI_SETTINGS).not.toHaveProperty('provider');
  });
});
