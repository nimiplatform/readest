// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const { generateTextMock, getFromCacheMock, storeInCacheMock, isTauriMock, auth } = vi.hoisted(
  () => ({
    generateTextMock: vi.fn(),
    getFromCacheMock: vi.fn(),
    storeInCacheMock: vi.fn(),
    isTauriMock: vi.fn(() => false),
    auth: { token: null as string | null },
  }),
);

vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateText: generateTextMock,
}));
const session = vi.hoisted(() => ({ current: new AbortController(), revision: 'one' }));
vi.mock('@/services/nimi/session', () => ({
  getReadestNimiScope: () => ({ signal: session.current.signal }),
}));
vi.mock('@/services/ai/providers', () => ({
  getReadingModel: async () => ({
    model: 'reading-test',
    abortSignal: session.current.signal,
    cacheKey: session.revision,
  }),
}));
vi.mock('@/services/translators/cache', () => ({
  getFromCache: getFromCacheMock,
  storeInCache: storeInCacheMock,
}));
vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  isTauriAppPlatform: isTauriMock,
}));
vi.mock('@/utils/supabase', () => ({ supabase: { auth: {}, from: vi.fn() } }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ token: auth.token }) }));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig: {} }) }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (s: string) => s }));
vi.mock('@/services/sync/replicaPublish', () => ({
  publishReplicaUpsert: vi.fn(),
  publishReplicaDelete: vi.fn(),
}));

import { useTranslator } from '@/hooks/useTranslator';
import { useCustomTranslatorStore } from '@/store/customTranslatorStore';
import { getTranslators } from '@/services/translators';
import type { CustomTranslator } from '@/types/translation';

const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url');
const sessionToken = (claims: object) => `${encode({ alg: 'none' })}.${encode(claims)}.sig`;

const llm: CustomTranslator = {
  id: 'llm',
  type: 'openai-compatible',
  name: 'My LLM',
  baseUrl: 'https://llm.example.com/v1',
  model: 'm1',
  addedAt: 1,
  updatedAt: 1,
};
const deepl: CustomTranslator = {
  id: 'dl',
  type: 'deepl',
  name: 'My DeepL',
  apiKey: 'k:fx',
  addedAt: 1,
  updatedAt: 1,
};

describe('custom translators in the registry and useTranslator', () => {
  beforeEach(() => {
    session.current = new AbortController();
    session.revision = 'one';
    generateTextMock.mockReset();
    getFromCacheMock.mockReset().mockResolvedValue(null);
    storeInCacheMock.mockReset().mockResolvedValue(undefined);
    isTauriMock.mockReturnValue(false);
    auth.token = sessionToken({ plan: 'plus' });
    useCustomTranslatorStore.setState({ translators: [llm, deepl], prompts: [], loaded: true });
  });

  it('exposes only Nimi even if old settings contain provider keys', () => {
    expect(getTranslators().map((t) => t.name)).toEqual(['custom:nimi']);
  });

  it('does not reuse a translation after a revision-only model change', async () => {
    const entries = new Map<string, string>();
    getFromCacheMock.mockImplementation(async (_text, _from, _to, key) => entries.get(key));
    storeInCacheMock.mockImplementation(async (_text, value, _from, _to, key) =>
      entries.set(key, value),
    );
    generateTextMock
      .mockResolvedValueOnce({ text: 'Bonjour' })
      .mockResolvedValueOnce({ text: 'Salut' });
    const { result } = renderHook(() =>
      useTranslator({ provider: 'custom:nimi', targetLang: 'fr' }),
    );
    await act(async () => {
      expect(await result.current.translate(['Hello'])).toEqual(['Bonjour']);
      expect(await result.current.translate(['Hello'])).toEqual(['Bonjour']);
      session.revision = 'two';
      expect(await result.current.translate(['Hello'])).toEqual(['Salut']);
    });
    expect(generateTextMock).toHaveBeenCalledTimes(2);
  });

  it('rejects cached translation when access ends during the lookup', async () => {
    const { result } = renderHook(() =>
      useTranslator({ provider: 'custom:nimi', targetLang: 'fr' }),
    );
    getFromCacheMock.mockImplementation(async () => {
      session.current.abort();
      return 'private';
    });
    await expect(result.current.translate(['Hello'])).rejects.toMatchObject({ name: 'AbortError' });
    expect(generateTextMock).not.toHaveBeenCalled();
  });

  it('caches custom translations under a prompt-aware key and forwards the book context', async () => {
    generateTextMock.mockResolvedValue({ text: 'Bonjour' });
    const { result } = renderHook(() =>
      useTranslator({ provider: 'custom:llm', targetLang: 'fr', bookTitle: 'Candide' }),
    );
    await waitFor(() => expect(result.current.translator?.name).toBe('custom:nimi'));
    let out: string[] = [];
    await act(async () => {
      out = await result.current.translate(['Hello']);
    });
    expect(out).toEqual(['Bonjour']);
    expect(generateTextMock.mock.calls[0]![0].system).toContain('Candide');
    const cacheKey = storeInCacheMock.mock.calls[0]![4] as string;
    expect(cacheKey).toMatch(/^custom:nimi#/);
  });

  it('resolves a previously saved service selection to the Nimi translator', () => {
    const { result } = renderHook(() =>
      useTranslator({ provider: 'custom:removed', targetLang: 'fr' }),
    );
    expect(result.current.translator?.name).toBe('custom:nimi');
  });
});
