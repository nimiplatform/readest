// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrossOriginIsolationRequiredError } from '@/services/database/webDatabaseService';

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  env: {
    appService: { loadLibraryBooks: async () => [] },
    envConfig: {},
  },
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => mocks.env,
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: null }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));

vi.mock('@/services/statistics/statisticsDb', () => ({
  StatisticsDb: {
    open: mocks.open,
  },
}));

vi.mock('@/components/Dialog', () => ({
  default: ({
    id,
    isOpen,
    title,
    children,
  }: {
    id?: string;
    isOpen: boolean;
    title?: string;
    children?: React.ReactNode;
  }) => (
    <div id={id} data-open={String(isOpen)} role='dialog' aria-label={title}>
      {children}
    </div>
  ),
}));

import ReadingStatsDialog, {
  setReadingStatsDialogVisible,
} from '@/components/stats/ReadingStatsDialog';
import BookStatsSection from '@/components/stats/BookStatsSection';

describe('Reading Statistics honest UX when cross-origin isolation is unavailable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows a clear non-COI explanation notice in ReadingStatsDialog instead of generic failure or fake empty stats', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.open.mockRejectedValueOnce(new CrossOriginIsolationRequiredError());

    render(<ReadingStatsDialog />);
    act(() => {
      setReadingStatsDialogVisible(true);
    });

    await waitFor(() => {
      expect(
        screen.getByText('Reading statistics are unavailable in this browser context'),
      ).toBeTruthy();
    });
    expect(
      screen.getByText(/Local Web reading statistics require cross-origin isolation/i),
    ).toBeTruthy();
    expect(screen.queryByText('Failed to load reading statistics')).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('still shows generic error message in ReadingStatsDialog for non-COI database errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.open.mockRejectedValueOnce(new Error('disk I/O error'));

    render(<ReadingStatsDialog />);
    act(() => {
      setReadingStatsDialogVisible(true);
    });

    await waitFor(() => {
      expect(screen.getByText('Failed to load reading statistics')).toBeTruthy();
    });
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('shows a clear non-COI notice in BookStatsSection instead of rendering a silently blank panel', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.open.mockRejectedValueOnce(new CrossOriginIsolationRequiredError());

    render(
      <BookStatsSection
        book={{ hash: 'book-1', title: 'Nimi Harbor Chronicles', author: 'Clara Meridian' }}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          'Reading statistics require cross-origin isolation in this browser or the desktop app.',
        ),
      ).toBeTruthy();
    });
    expect(screen.queryByText('No reading statistics yet')).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('shows error notice in BookStatsSection on non-COI failure instead of silent blank panel', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.open.mockRejectedValueOnce(new Error('corrupted sqlite header'));

    render(
      <BookStatsSection
        book={{ hash: 'book-2', title: 'Nimi Harbor Chronicles', author: 'Clara Meridian' }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Failed to load reading statistics')).toBeTruthy();
    });
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});
