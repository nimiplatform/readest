'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { NimiAppWebView, NimiShellElement } from '@nimiplatform/app-shell';
import { NimiThemeProvider, TooltipProvider } from '@nimiplatform/kit/ui';
import { NimiAppChrome } from '@nimiplatform/kit/ui/app-chrome';
import { attachReadestShell } from '@/services/nimi/session';
import { ReadestWebViewContext } from '@/services/nimi/web-view';
import appPackage from '../../package.json';

function toWebView(shell: NimiShellElement): NimiAppWebView {
  return {
    viewKey: shell.snapshot.webView?.viewKey ?? shell.scope?.viewKey ?? 'initial',
    scope: shell.scope,
  };
}

export default function NimiReaderSession({ children }: { children: ReactNode }) {
  const [webView, setWebView] = useState<NimiAppWebView>({ viewKey: 'initial', scope: null });
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState<string>();
  const web = process.env['NEXT_PUBLIC_NIMI_CARRIER'] === 'web';

  useEffect(() => {
    const controller = new AbortController();
    let detachShell: (() => void) | undefined;
    let disposeEntry: (() => void) | undefined;
    let removeListeners: (() => void) | undefined;

    async function start() {
      const result =
        process.env['NEXT_PUBLIC_NIMI_CARRIER'] === 'web'
          ? await (await import('@/services/nimi/web')).initReadestWebShell(controller.signal)
          : await (await import('@/services/nimi/desktop')).initReadestDesktopShell();
      if (controller.signal.aborted) {
        result.dispose();
        return;
      }
      const { shell } = result;
      disposeEntry = result.dispose;
      detachShell = attachReadestShell(shell);

      const sync = () => {
        setWebView(toWebView(shell));
      };
      sync();
      setReady(true);
      shell.addEventListener('nimi:ready', sync);
      shell.addEventListener('nimi:scope-change', sync);
      shell.addEventListener('nimi:state-change', sync);
      removeListeners = () => {
        shell.removeEventListener('nimi:ready', sync);
        shell.removeEventListener('nimi:scope-change', sync);
        shell.removeEventListener('nimi:state-change', sync);
      };
    }

    void start().catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setFailure(error instanceof Error ? error.message : String(error));
      }
    });

    return () => {
      controller.abort();
      removeListeners?.();
      detachShell?.();
      disposeEntry?.();
    };
  }, []);

  if (failure) return <p role='alert'>{failure}</p>;
  if (!ready) return null;

  const language =
    typeof navigator !== 'undefined' && navigator.language.startsWith('zh') ? 'zh' : 'en';

  if (web) {
    return (
      <ReadestWebViewContext.Provider value={webView}>
        <div id='readest-workspace'>{children}</div>
      </ReadestWebViewContext.Provider>
    );
  }

  return (
    <NimiThemeProvider>
      <TooltipProvider>
        <NimiAppChrome
          metadata={{
            name: 'Readest',
            version: appPackage.version,
            license: 'AGPL-3.0-or-later',
          }}
          locale={language}
        />
        {children}
      </TooltipProvider>
    </NimiThemeProvider>
  );
}
