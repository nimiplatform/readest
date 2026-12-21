'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { NimiAppWebView, NimiShellElement } from '@nimiplatform/app-shell';
import { NimiThemeProvider, TooltipProvider } from '@nimiplatform/kit/ui';
import { NimiAppChrome } from '@nimiplatform/kit/ui/app-chrome';
import { attachReadestShell, readAdmittedWebView } from '@/services/nimi/session';
import {
  clearPrivateReadestState,
  readStoredWebAccountId,
  writeStoredWebAccountId,
} from '@/services/nimi/private-state';
import { useTranslation } from '@/hooks/useTranslation';
import i18n from '@/i18n/i18n';
import { ReadestWebViewContext } from '@/services/nimi/web-view';
import appPackage from '../../package.json';

function readShellAccountKey(shell: NimiShellElement): string | undefined {
  const identity = shell.snapshot.identity;
  if (identity.status !== 'signed-in') return undefined;
  return identity.user?.accountId || identity.viewKey;
}

export default function NimiReaderSession({ children }: { children: ReactNode }) {
  const [webView, setWebView] = useState<NimiAppWebView | null>(null);
  const [activeShell, setActiveShell] = useState<NimiShellElement>();
  const [workspaceEpoch, setWorkspaceEpoch] = useState(0);
  const [revokedLock, setRevokedLock] = useState(false);
  const [awaitingIdentity, setAwaitingIdentity] = useState(
    () => process.env['NEXT_PUBLIC_NIMI_CARRIER'] === 'web' && readStoredWebAccountId() !== null,
  );
  const [clearingPrivateState, setClearingPrivateState] = useState(false);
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

      let previousAccountKey: string | undefined;
      let clearSequence = 0;
      let pendingClearNextAccount: string | undefined;
      let clearInFlight = false;

      const clearSession = (
        clearPersistedLibrary: boolean,
        bumpWorkspace: boolean,
        nextWebAccountId?: string,
      ) => {
        const sequence = ++clearSequence;
        pendingClearNextAccount = nextWebAccountId;
        clearInFlight = true;
        if (web && clearPersistedLibrary) {
          setClearingPrivateState(true);
        }
        const task = clearPrivateReadestState({
          web,
          clearPersistedLibrary: web && clearPersistedLibrary,
        });
        if (bumpWorkspace) {
          setWorkspaceEpoch((epoch) => epoch + 1);
        }
        void task.finally(() => {
          if (controller.signal.aborted || clearSequence !== sequence) return;
          clearInFlight = false;
          const nextId = pendingClearNextAccount;
          pendingClearNextAccount = undefined;
          if (web && nextId) {
            writeStoredWebAccountId(nextId);
          }
          setClearingPrivateState(false);
        });
      };

      const sync = () => {
        const view = readAdmittedWebView(shell);
        const { identity, pendingRevocation } = shell.snapshot;
        const accountKey = readShellAccountKey(shell);

        if (pendingRevocation) {
          setRevokedLock(true);
          setWebView(null);
          const hadPrivate =
            Boolean(previousAccountKey) || (web && readStoredWebAccountId() !== null);
          previousAccountKey = undefined;
          if (hadPrivate) {
            clearSession(true, web);
          }
          setAwaitingIdentity(false);
          return;
        }

        if (web) {
          const storedAccount = readStoredWebAccountId();
          if (identity.status === 'checking') {
            setAwaitingIdentity(storedAccount !== null);
            setWebView(view);
            return;
          }
          setAwaitingIdentity(false);

          if (identity.status === 'signed-in' && accountKey) {
            if (view?.scope || shell.scope) {
              setRevokedLock(false);
            }
            const switchedAccount =
              (storedAccount !== null && storedAccount !== accountKey) ||
              (previousAccountKey !== undefined && previousAccountKey !== accountKey);
            previousAccountKey = accountKey;
            setWebView(view);
            if (switchedAccount) {
              clearSession(true, true, accountKey);
            } else if (clearInFlight) {
              pendingClearNextAccount = accountKey;
            } else {
              writeStoredWebAccountId(accountKey);
            }
            return;
          }

          // Signed-out or unavailable: only clear if a prior signed-in account left private state.
          const hadPrivate = Boolean(previousAccountKey) || storedAccount !== null;
          previousAccountKey = undefined;
          setWebView(null);
          if (hadPrivate) {
            clearSession(true, true);
          }
          return;
        }

        // Desktop carrier: OS profile isolates persisted libraries per account;
        // clear in-memory private AI/session caches when the account changes.
        if (previousAccountKey && previousAccountKey !== accountKey) {
          clearSession(false, false);
        }
        previousAccountKey = accountKey;
        setWebView(view);
      };

      detachShell = attachReadestShell(shell, {
        onSessionCleared({ reason, retained }) {
          if (retained) return;
          if (reason === 'revoked') {
            setRevokedLock(true);
          } else if (reason === 'signed-out') {
            setRevokedLock(false);
          }
          const hadPrivate =
            Boolean(previousAccountKey) || (web && readStoredWebAccountId() !== null);
          previousAccountKey = undefined;
          setWebView(null);
          if (hadPrivate) {
            clearSession(true, web);
          }
        },
        onRevoked() {
          setRevokedLock(true);
          setWebView(null);
        },
      });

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
    if (
      revokedLock ||
      activeShell.snapshot.pendingRevocation ||
      awaitingIdentity ||
      clearingPrivateState
    ) {
      return null;
    }
    return (
      <ReadestWebViewContext.Provider value={webView ?? undefined} key={`web-${workspaceEpoch}`}>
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
