import { expect, it, vi } from 'vitest';
import { getReadingModel } from '@/services/ai/providers';

it('does not contact a proxy or use an upstream credential when the Nimi session is disconnected', async () => {
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected network call'));
  try {
    await expect(getReadingModel()).rejects.toThrow('Connect Readest');
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});
