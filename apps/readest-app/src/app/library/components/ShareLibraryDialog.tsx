'use client';

import { useSyncExternalStore } from 'react';
import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import {
  getLibrarySharingStatus,
  startLibrarySharing,
  stopLibrarySharing,
  subscribeLibrarySharing,
} from '@/services/nimi/library-sharing';

export default function ShareLibraryDialog({ onClose }: { onClose(): void }) {
  const _ = useTranslation();
  const status = useSyncExternalStore(subscribeLibrarySharing, getLibrarySharingStatus, () => '');
  const active = status === 'starting' || status === 'sharing';
  return (
    <Dialog isOpen onClose={onClose} title={_('Share this PC library')}>
      <div className='flex flex-col gap-3 pb-5'>
        <p>
          {_(
            'While sharing, apps permitted in Nimi Home can list local book titles and import complete books from this library. Sharing stops when you disconnect, change accounts, or close Readest.',
          )}
        </p>
        {status === 'sharing' && <p role='status'>{_('Sharing this library')}</p>}
        {status === 'starting' && <p role='status'>{_('Connecting…')}</p>}
        {status && !active && <p role='alert'>{status}</p>}
        <button
          className='btn btn-contrast'
          onClick={active ? stopLibrarySharing : startLibrarySharing}
        >
          {active ? _('Stop sharing') : _('Start sharing')}
        </button>
      </div>
    </Dialog>
  );
}
