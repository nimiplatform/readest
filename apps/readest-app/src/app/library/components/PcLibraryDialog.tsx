'use client';

import { useEffect, useRef, useState } from 'react';
import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import { clearCurrentAccountLocalLibrary } from '@/services/nimi/private-state';
import {
  runPcLibraryOperation,
  usePcLibraryOperation,
  useReadestWebAccountId,
  useReadestWebView,
} from '@/services/nimi/web-view';
import { getActiveWebAccountId } from '@/services/webAppService';
import {
  getPcBooks,
  LIBRARY_INTEGRATION,
  readPcBook,
  type PcBook,
} from '@/services/nimi/library-integration';

export default function PcLibraryDialog({
  onClose,
  onImport,
}: {
  onClose(): void;
  onImport(file: File): Promise<void>;
}) {
  const _ = useTranslation();
  const webView = useReadestWebView();
  const scope = webView?.scope;
  const activeAccountId = useReadestWebAccountId() ?? getActiveWebAccountId();
  const transfer = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => transfer.current?.abort(), []);
  const [targets, setTargets] = useState<Array<{ targetRef: string; displayName: string }>>([]);
  const [selected, choose] = useState('');
  const [books, setBooks] = useState<PcBook[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [confirmClearLocal, setConfirmClearLocal] = useState(false);
  const pcOperation = usePcLibraryOperation();
  const clearingLocal = pcOperation === 'clear';
  const [clearStatus, setClearStatus] = useState('');
  useEffect(() => {
    setTargets([]);
    choose('');
    setBooks([]);
    if (!scope) {
      setError(_('Connect to Nimi Home to browse a PC library.'));
      setBusy(false);
      return;
    }
    setBusy(true);
    setError('');
    let active = true;
    void scope.client.integration
      .listCatalog()
      .then((all) => {
        if (!active || scope.signal.aborted) return;
        const rows = all.filter(
          (row) =>
            row.integrationId === LIBRARY_INTEGRATION &&
            row.available &&
            ['library.books.list', 'library.book.read'].every((op) =>
              row.permittedOperations.includes(op),
            ),
        );
        setTargets(rows);
        if (rows.length === 1) choose(rows[0]!.targetRef);
      })
      .catch((e) => {
        if (active && !scope.signal.aborted) setError(String(e));
      })
      .finally(() => {
        if (active && !scope.signal.aborted) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [scope]);
  useEffect(() => {
    if (!selected || !scope) return;
    let active = true;
    setBooks([]);
    setBusy(true);
    setError('');
    void getPcBooks(scope, selected)
      .then((rows) => {
        if (active && !scope.signal.aborted) setBooks(rows);
      })
      .catch((e) => {
        if (active && !scope.signal.aborted) setError(String(e));
      })
      .finally(() => {
        if (active && !scope.signal.aborted) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [scope, selected]);
  const importBook = async (book: PcBook) => {
    if (!scope) return;
    const current = new AbortController();
    transfer.current = current;
    const signal = AbortSignal.any([scope.signal, current.signal]);
    setClearStatus('');
    setError('');
    try {
      const file = await readPcBook({ ...scope, signal }, selected, book);
      signal.throwIfAborted();
      await onImport(file);
      if (!signal.aborted) onClose();
    } catch (error) {
      if (!current.signal.aborted && !scope.signal.aborted) {
        setError(String(error));
      }
    }
  };
  const handleConfirmClearLocal = async () => {
    if (!activeAccountId) return;
    setError('');
    setClearStatus('');
    try {
      await clearCurrentAccountLocalLibrary(activeAccountId);
      setConfirmClearLocal(false);
      setClearStatus(_("Cleared this account's copies from this browser."));
    } catch (clearError) {
      setError(clearError instanceof Error ? clearError.message : String(clearError));
    }
  };
  return (
    <Dialog isOpen onClose={onClose} title={_('From PC library')}>
      <div className='flex flex-col gap-3 pb-4'>
        <p>{_('Import a copy of a book from Readest on your PC.')}</p>
        <p className='text-base-content/70 text-xs'>
          {_('Imported copies stay in this browser and do not live-sync with your PC library.')}
        </p>
        {!!targets.length && (
          <select
            className='select eink-bordered'
            aria-label={_('PC library')}
            value={selected}
            disabled={busy || !!pcOperation}
            onChange={(event) => choose(event.target.value)}
          >
            <option value=''>{_('Choose a library')}</option>
            {targets.map((target) => (
              <option key={target.targetRef} value={target.targetRef}>
                {target.displayName}
              </option>
            ))}
          </select>
        )}
        {busy && <p role='status'>{_('Loading…')}</p>}
        {pcOperation === 'import' && <p role='status'>{_('Importing…')}</p>}
        {error && <p role='alert'>{error}</p>}
        {!busy && !error && !targets.length && (
          <p>
            {_(
              'Open Readest on your PC and allow this browser to list and read books in Nimi Home.',
            )}
          </p>
        )}
        {!busy && !error && selected && !books.length && (
          <p>{_('No local books in this library.')}</p>
        )}
        <ul className='max-h-72 overflow-y-auto'>
          {books.map((book) => (
            <li key={book.hash}>
              <button
                className='btn btn-ghost w-full justify-start'
                disabled={busy || !!pcOperation || confirmClearLocal}
                onClick={() => void runPcLibraryOperation('import', () => importBook(book))}
              >
                {book.title}
              </button>
            </li>
          ))}
        </ul>
        {activeAccountId && (
          <>
            <hr aria-hidden='true' className='border-base-200' />
            <div className='flex flex-col gap-2'>
              {confirmClearLocal ? (
                <>
                  <p className='text-base-content/80 text-xs leading-relaxed'>
                    {_(
                      "Remove this account's PC-imported copies, notes, highlights, and reading progress from this browser. Locally imported device books and other accounts are kept.",
                    )}
                  </p>
                  <div className='flex items-center justify-end gap-2'>
                    <button
                      type='button'
                      className='btn btn-ghost btn-sm eink-bordered'
                      disabled={clearingLocal}
                      onClick={() => setConfirmClearLocal(false)}
                    >
                      {_('Cancel')}
                    </button>
                    <button
                      type='button'
                      className='btn btn-error btn-sm'
                      disabled={!!pcOperation}
                      onClick={() => void runPcLibraryOperation('clear', handleConfirmClearLocal)}
                    >
                      {clearingLocal ? _('Clearing…') : _('Confirm Clear')}
                    </button>
                  </div>
                </>
              ) : (
                <button
                  type='button'
                  className='btn btn-ghost btn-sm eink-bordered text-error w-full justify-start'
                  disabled={!!pcOperation}
                  onClick={() => {
                    setClearStatus('');
                    setConfirmClearLocal(true);
                  }}
                >
                  {_('Clear account copies on this device')}
                </button>
              )}
              {clearStatus && (
                <p role='status' className='text-base-content/70 text-xs'>
                  {clearStatus}
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
