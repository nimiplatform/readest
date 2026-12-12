// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const loadStorageKey = async (url?: string) => {
  vi.resetModules();
  if (url) vi.stubEnv('SUPABASE_URL', url);
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-key');
  const { supabase } = await import('@/utils/supabase');
  if (!supabase) throw new Error('Expected a configured client');
  return (supabase.auth as unknown as { storageKey: string }).storageKey;
};

describe('supabase session storage key', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps the reading app usable with no cloud account service', async () => {
    vi.resetModules();
    for (const key of [
      'SUPABASE_URL',
      'SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_SUPABASE_URL',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_DEFAULT_SUPABASE_URL_BASE64',
      'NEXT_PUBLIC_DEFAULT_SUPABASE_KEY_BASE64',
    ])
      vi.stubEnv(key, undefined);
    const { supabase, readCachedReadestSession } = await import('@/utils/supabase');
    expect(supabase).toBeNull();
    expect(readCachedReadestSession()).toBeNull();
  });

  it('uses the supplied public Cloud defaults without changing the original session key', async () => {
    vi.resetModules();
    vi.stubEnv('SUPABASE_URL', undefined);
    vi.stubEnv('SUPABASE_ANON_KEY', undefined);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', undefined);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', undefined);
    vi.stubEnv('NEXT_PUBLIC_DEFAULT_SUPABASE_URL_BASE64', btoa('https://readest.supabase.co'));
    vi.stubEnv('NEXT_PUBLIC_DEFAULT_SUPABASE_KEY_BASE64', btoa('test-anon-key'));
    const { supabase } = await import('@/utils/supabase');
    expect(supabase?.auth).toMatchObject({ storageKey: 'sb-readest-auth-token' });
  });

  it.each([
    'https://readest.supabase.co',
    'https://vbsyxfusjjqdxkjqlysc.supabase.co',
    'https://auth.readest.com',
  ])('keeps the original session key for Readest Cloud at %s', async (url) => {
    expect(await loadStorageKey(url)).toBe('sb-readest-auth-token');
  });

  it('keeps the host-derived key for a self-hosted instance', async () => {
    expect(await loadStorageKey('http://localhost:54321')).toBe('sb-localhost-auth-token');
  });
});
