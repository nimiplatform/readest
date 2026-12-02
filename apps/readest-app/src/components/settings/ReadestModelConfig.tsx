import { useNimiAppSession } from '@nimiplatform/kit/auth/app';
import { AppModelConfigSurface } from '@nimiplatform/kit/features/model-config';
import { useTranslation } from '@/hooks/useTranslation';

export function ReadestModelConfig() {
  return process.env['NEXT_PUBLIC_NIMI_CARRIER'] ? <ConnectedModelConfig /> : null;
}

function ConnectedModelConfig() {
  const { snapshot } = useNimiAppSession();
  const translate = useTranslation();
  if (snapshot.runtime.status !== 'connected')
    return <p>{translate('Connect to Nimi Home to choose models.')}</p>;
  return (
    <AppModelConfigSurface
      appId='io.github.nimiplatform.readest'
      scope={snapshot.runtime.scope}
      language={document.documentElement.lang || navigator.language}
      capabilityContracts={['text.generate', 'text.embed', 'audio.synthesize']}
      contentLayer='dialog'
    />
  );
}
