// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { ReedyBackend } from '@/services/ai/adapters/ReedyBackend';
import { DEFAULT_AI_SETTINGS } from '@/services/ai/constants';
import { exportReedyMetricsBundle } from '@/services/reedy/instrumentation';
import type { AppService } from '@/types/system';

it('opens no database for an unused backend and shares one migrated handle across concurrent readers and metrics', async () => {
  const db = { select: vi.fn(async () => []), close: vi.fn() };
  const openDatabase = vi.fn(async () => db);
  const service = { openDatabase } as unknown as AppService;
  const first = new ReedyBackend(service, DEFAULT_AI_SETTINGS);
  const second = new ReedyBackend(service, DEFAULT_AI_SETTINGS);
  expect(openDatabase).not.toHaveBeenCalled();
  const results = await Promise.all([
    first.isIndexed('book-a'),
    second.isIndexed('book-b'),
    exportReedyMetricsBundle(service),
  ]);
  expect(results.slice(0, 2)).toEqual([false, false]);
  expect(openDatabase).toHaveBeenCalledOnce();
  expect(db.close).not.toHaveBeenCalled();
});
