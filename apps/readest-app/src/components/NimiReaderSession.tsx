'use client';

import { useEffect, useState, type ReactNode } from 'react';
import {
  NimiAppAccessGate,
  NimiAppSessionProvider,
  type NimiAppSession,
} from '@nimiplatform/kit/auth/app';
import { NimiThemeProvider, TooltipProvider } from '@nimiplatform/kit/ui';
import { NimiAppChrome } from '@nimiplatform/kit/ui/app-chrome';
import { attachReadestSession } from '@/services/nimi/session';
import { ReadestWebViewContext } from '@/services/nimi/web-view';
import appPackage from '../../package.json';

export default function NimiReaderSession({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<NimiAppSession>();
  const [failure, setFailure] = useState<string>();
  const web = process.env['NEXT_PUBLIC_NIMI_CARRIER'] === 'web';
  useEffect(() => {
    let retired = false;
    let dispose: (() => void) | undefined;
    async function start() {
      const entry = web
        ? await import('@/services/nimi/web')
        : await import('@/services/nimi/desktop');
      if (retired) return;
      const current = await entry.createReadestSession();
      if (retired) {
        current.dispose();
        return;
      }
      dispose = attachReadestSession(current);
      setSession(current);
      await current.start();
    }
    void start().catch((error: unknown) => {
      if (!retired) setFailure(error instanceof Error ? error.message : String(error));
    });
    return () => {
      retired = true;
      dispose?.();
    };
  }, [web]);
  if (failure) return <p role='alert'>{failure}</p>;
  if (!session) return null;
  const language = navigator.language.startsWith('zh') ? 'zh' : 'en';
  return (
    <NimiThemeProvider accentPack='nimi-accent'>
      <TooltipProvider>
        <NimiAppSessionProvider session={session}>
          {web ? (
            <NimiAppAccessGate
              title='Readest'
              language={language}
              webApp={{
                iconUrl: '/icon.png',
                description:
                  language === 'zh'
                    ? '打开电子书，批注喜欢的段落，或带着问题回到原文。'
                    : 'Open an ebook, mark a passage, and ask questions about what you read.',
                introductionUrl: '/apps/readest',
              }}
              retainWebView
            >
              {(view) => (
                <ReadestWebViewContext.Provider value={view}>
                  {children}
                </ReadestWebViewContext.Provider>
              )}
            </NimiAppAccessGate>
          ) : (
            <>
              <NimiAppChrome
                metadata={{
                  name: 'Readest',
                  version: appPackage.version,
                  license: 'AGPL-3.0-or-later',
                }}
                locale={language}
              />
              <NimiAppAccessGate title='Readest' language={language}>
                {() => children}
              </NimiAppAccessGate>
            </>
          )}
        </NimiAppSessionProvider>
      </TooltipProvider>
    </NimiThemeProvider>
  );
}
