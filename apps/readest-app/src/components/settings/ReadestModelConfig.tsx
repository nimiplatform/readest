'use client';

import { useTranslation } from '@/hooks/useTranslation';
import { BoxedList, SettingLabel } from './primitives';

export function ReadestModelConfig() {
  if (!process.env['NEXT_PUBLIC_NIMI_CARRIER']) return null;
  return <ConnectedModelConfig />;
}

function ConnectedModelConfig() {
  const translate = useTranslation();
  return (
    <BoxedList title={translate('Nimi Models')}>
      <div className='flex min-h-14 items-center justify-between gap-3 pe-4'>
        <div className='flex min-w-0 flex-col gap-0.5'>
          <SettingLabel>{translate('Nimi Account')}</SettingLabel>
        </div>
        <nimi-status-pill variant='compact' align='end' />
      </div>
      <div className='flex min-h-14 items-center justify-between gap-3 pe-4'>
        <div className='flex min-w-0 flex-col gap-0.5'>
          <SettingLabel>{translate('Reading Assistant')}</SettingLabel>
        </div>
        <nimi-model-pill slot-id='main' />
      </div>
      <div className='flex min-h-14 items-center justify-between gap-3 pe-4'>
        <div className='flex min-w-0 flex-col gap-0.5'>
          <SettingLabel>{translate('Book Embeddings')}</SettingLabel>
        </div>
        <nimi-model-pill slot-id='embed' />
      </div>
      <div className='flex min-h-14 items-center justify-between gap-3 pe-4'>
        <div className='flex min-w-0 flex-col gap-0.5'>
          <SettingLabel>{translate('Read-Aloud Speech')}</SettingLabel>
        </div>
        <nimi-model-pill slot-id='speech' />
      </div>
    </BoxedList>
  );
}
