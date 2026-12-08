import { afterEach, describe, expect, it, vi } from 'vitest';

const mockGetNimiShell = vi.fn();
const mockServePcLibrary = vi.fn();

vi.mock('@nimiplatform/app-shell', () => ({
  getNimiShell: () => mockGetNimiShell(),
}));

vi.mock('@/services/nimi/library-provider', () => ({
  servePcLibrary: (...args: unknown[]) => mockServePcLibrary(...args),
}));

import {
  getLibrarySharingStatus,
  startLibrarySharing,
  stopLibrarySharing,
  subscribeLibrarySharing,
} from '@/services/nimi/library-sharing';

describe('library-sharing', () => {
  afterEach(() => {
    stopLibrarySharing();
    mockGetNimiShell.mockReset();
    mockServePcLibrary.mockReset();
  });

  it('announces when Nimi Home is not connected', () => {
    mockGetNimiShell.mockReturnValue(null);
    const updates: string[] = [];
    const unsubscribe = subscribeLibrarySharing(() => updates.push(getLibrarySharingStatus()));

    startLibrarySharing();
    unsubscribe();

    expect(getLibrarySharingStatus()).toBe('Connect Readest to Nimi Home first.');
    expect(updates).toEqual(['Connect Readest to Nimi Home first.']);
    expect(mockServePcLibrary).not.toHaveBeenCalled();
  });

  it('starts, transitions to sharing, and clears status when stopped or scope aborts', async () => {
    const scopeController = new AbortController();
    const integration = { registerProvider: vi.fn() };
    mockGetNimiShell.mockReturnValue({
      scope: {
        signal: scopeController.signal,
        client: { integration },
      },
    });
    mockServePcLibrary.mockImplementation(
      (_integration: unknown, signal: AbortSignal, onReady: () => void) => {
        onReady();
        return new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    );

    const updates: string[] = [];
    const unsubscribe = subscribeLibrarySharing(() => updates.push(getLibrarySharingStatus()));

    startLibrarySharing();
    expect(getLibrarySharingStatus()).toBe('sharing');
    expect(mockServePcLibrary).toHaveBeenCalledTimes(1);
    expect(mockServePcLibrary.mock.calls[0]?.[0]).toBe(integration);

    scopeController.abort();
    expect(getLibrarySharingStatus()).toBe('');
    expect(updates).toEqual(['starting', 'sharing', '']);
    unsubscribe();
  });
});
