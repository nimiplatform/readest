'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { NimiAppWebView, NimiShellElement } from '@nimiplatform/app-shell';
import { NimiThemeProvider, TooltipProvider } from '@nimiplatform/kit/ui';
import { NimiAppChrome } from '@nimiplatform/kit/ui/app-chrome';
import { attachReadestShell, readAdmittedWebView } from '@/services/nimi/session';
import { useTranslation } from '@/hooks/useTranslation';
import i18n from '@/i18n/i18n';
import { useAIChatStore } from '@/store/aiChatStore';
import { ReadestWebViewContext } from '@/services/nimi/web-view';
import appPackage from '../../package.json';

export default function NimiReaderSession({ children }: { children: ReactNode }) {
  const [webView, setWebView] = useState<NimiAppWebView | null>(null);
  const [activeShell, setActiveShell] = useState<NimiShellElement>();
  const _ = useTranslation();
  const language = i18n.language?.startsWith('zh') ? 'zh' : 'en';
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

      let previous: string | undefined;
      const sync = () => {
        const view = readAdmittedWebView(shell);
        const identity = shell.snapshot.identity;
        const key = web
          ? view?.viewKey
          : identity.status === 'signed-in'
            ? identity.viewKey
            : undefined;
        if (previous && previous !== key) {
          useAIChatStore.setState(useAIChatStore.getInitialState(), true);
        }
        previous = key;
        setWebView(view);
      };
      sync();
      setActiveShell(shell);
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
  }, [web]);

  useEffect(() => {
    const slots = activeShell?.bootstrap.aiSlots;
    if (!activeShell || !slots) return;
    const labels: Record<string, string> = {
      main: _('AI Assistant'),
      embed: _('Embedding Model'),
      speech: _('TTS'),
    };
    activeShell.setDeclaredSlots(
      language === 'en'
        ? slots
        : slots.map((slot) => ({ ...slot, label: labels[slot.slotId] ?? slot.label })),
    );
  }, [activeShell, language, _]);

  if (failure) return <p role='alert'>{failure}</p>;
  if (!activeShell) return null;

  if (web) {
    if (!webView) return null;
    return (
      <ReadestWebViewContext.Provider value={webView} key={webView.viewKey}>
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
