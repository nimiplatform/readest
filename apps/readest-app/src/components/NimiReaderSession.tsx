'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { NimiAppWebView, NimiShellElement } from '@nimiplatform/app-shell';
import { NimiThemeProvider, TooltipProvider } from '@nimiplatform/kit/ui';
import { NimiAppChrome } from '@nimiplatform/kit/ui/app-chrome';
import { attachReadestShell, readAdmittedWebView } from '@/services/nimi/session';
import {
  cancelPendingWebAccountLibraryHydration,
  clearPrivateReadestState,
  hydrateActiveWebAccountLibrary,
  readStoredWebAccountId,
  writeStoredWebAccountId,
  type PrivateStatePersistedScope,
} from '@/services/nimi/private-state';
import { getActiveWebAccountId, setActiveWebAccountId } from '@/services/webAppService';
import { useTranslation } from '@/hooks/useTranslation';
import i18n from '@/i18n/i18n';
import { ReadestWebAccountContext, ReadestWebViewContext } from '@/services/nimi/web-view';
import appPackage from '../../package.json';

function readShellAccountKey(shell: NimiShellElement): string | undefined {
  const identity = shell.snapshot.identity;
  if (identity.status !== 'signed-in') return undefined;
  return identity.user?.accountId || identity.viewKey;
}

export default function NimiReaderSession({ children }: { children: ReactNode }) {
  const [webView, setWebView] = useState<NimiAppWebView | null>(null);
  const [activeWebAccountId, setActiveWebAccountState] = useState<string | null>(null);
  const [activeShell, setActiveShell] = useState<NimiShellElement>();
  const [workspaceEpoch, setWorkspaceEpoch] = useState(0);
  const [revokedLock, setRevokedLock] = useState(false);
  const [awaitingIdentity, setAwaitingIdentity] = useState(
    () => process.env['NEXT_PUBLIC_NIMI_CARRIER'] === 'web' && readStoredWebAccountId() !== null,
  );
  const [clearingPrivateState, setClearingPrivateState] = useState(false);
  const [retryCleanup, setRetryCleanup] = useState<() => void>();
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
      let suspendedUnavailable = false;

      const applyActiveWebAccount = (accountId: string | null) => {
        setActiveWebAccountId(accountId);
        setActiveWebAccountState(getActiveWebAccountId());
      };

      const clearSession = (
        persistedScope: PrivateStatePersistedScope,
        bumpWorkspace: boolean,
        nextWebAccountId?: string,
      ) => {
        const sequence = ++clearSequence;
        pendingClearNextAccount = nextWebAccountId;
        clearInFlight = true;
        if (web && persistedScope !== 'none') {
          setRetryCleanup(undefined);
          setClearingPrivateState(true);
        }
        const task = clearPrivateReadestState({
          web,
          persistedScope: web ? persistedScope : 'none',
        });
        if (web) {
          setActiveWebAccountState(null);
        }
        if (bumpWorkspace) {
          setWorkspaceEpoch((epoch) => epoch + 1);
        }
        void task.then(
          () => {
            if (controller.signal.aborted || clearSequence !== sequence) return;
            clearInFlight = false;
            const nextId = pendingClearNextAccount;
            pendingClearNextAccount = undefined;
            if (web && nextId) {
              writeStoredWebAccountId(nextId);
              applyActiveWebAccount(nextId);
            }
            setClearingPrivateState(false);
          },
          () => {
            if (controller.signal.aborted || clearSequence !== sequence) return;
            // Keep the workspace detached. Shell events may still change the target
            // while the user fixes browser storage and retries.
            setRetryCleanup(
              () => () => clearSession(persistedScope, false, pendingClearNextAccount),
            );
          },
        );
      };

      const sync = () => {
        const view = readAdmittedWebView(shell);
        const { identity, pendingRevocation } = shell.snapshot;
        const accountKey = readShellAccountKey(shell);

        if (pendingRevocation) {
          suspendedUnavailable = false;
          setRevokedLock(true);
          setWebView(null);
          const hadPrivate =
            Boolean(previousAccountKey) ||
            (web && (getActiveWebAccountId() !== null || readStoredWebAccountId() !== null));
          previousAccountKey = undefined;
          if (web && clearInFlight) {
            pendingClearNextAccount = undefined;
          } else if (hadPrivate) {
            clearSession(web ? 'caches-only' : 'none', web);
          } else if (web) {
            applyActiveWebAccount(null);
          }
          setAwaitingIdentity(false);
          return;
        }

        if (web) {
          const storedAccount = readStoredWebAccountId();
          if (identity.status === 'checking') {
            pendingClearNextAccount = undefined;
            applyActiveWebAccount(null);
            setAwaitingIdentity(storedAccount !== null);
            setWebView(view);
            return;
          }
          setAwaitingIdentity(false);

          if (identity.status === 'signed-in' && accountKey) {
            suspendedUnavailable = false;
            if (view?.scope || shell.scope) {
              setRevokedLock(false);
            }
            const switchedAccount =
              (storedAccount !== null && storedAccount !== accountKey) ||
              (previousAccountKey !== undefined && previousAccountKey !== accountKey);
            previousAccountKey = accountKey;
            setWebView(view);
            if (clearInFlight) {
              // Wait for the in-flight detach flush & cache clear to complete
              // before activating and mounting the next account.
              pendingClearNextAccount = accountKey;
            } else if (switchedAccount) {
              clearSession('caches-only', true, accountKey);
            } else {
              writeStoredWebAccountId(accountKey);
              applyActiveWebAccount(accountKey);
              void hydrateActiveWebAccountLibrary(accountKey);
            }
            return;
          }

          if (identity.status === 'unavailable') {
            // Temporarily unavailable identity: immediately stop private account
            // access and clear volatile/AI caches while preserving isolated persisted works.
            const hadPrivate =
              Boolean(previousAccountKey) ||
              getActiveWebAccountId() !== null ||
              storedAccount !== null;
            previousAccountKey = undefined;
            setWebView(null);
            if (clearInFlight) {
              suspendedUnavailable = true;
              pendingClearNextAccount = undefined;
            } else if (hadPrivate && !suspendedUnavailable) {
              suspendedUnavailable = true;
              clearSession('caches-only', true);
            } else {
              applyActiveWebAccount(null);
            }
            return;
          }

          // Signed-out: immediately stop access to the previous account's private
          // namespace and clear in-memory/AI/translation/search caches while keeping
          // both device books (`Readest/Books`) and account-isolated private works
          // (`Readest/NimiPrivate/<accountId>/Books`) intact on disk.
          suspendedUnavailable = false;
          const hadPrivate =
            Boolean(previousAccountKey) ||
            getActiveWebAccountId() !== null ||
            storedAccount !== null;
          previousAccountKey = undefined;
          setWebView(null);
          if (clearInFlight) {
            pendingClearNextAccount = undefined;
          } else if (hadPrivate) {
            clearSession('caches-only', true);
          } else {
            applyActiveWebAccount(null);
          }
          return;
        }

        // Desktop carrier: OS profile isolates persisted libraries per account;
        // clear in-memory private AI/session caches when the account changes.
        if (previousAccountKey && previousAccountKey !== accountKey) {
          clearSession('none', false);
        }
        previousAccountKey = accountKey;
        setWebView(view);
      };

      detachShell = attachReadestShell(shell, {
        onSessionCleared({ reason, retained }) {
          if (retained) return;
          const { identity, pendingRevocation } = shell.snapshot;
          const isRevoked = reason === 'revoked' || pendingRevocation;
          const isSignedOut = reason === 'signed-out' || identity.status === 'signed-out';

          if (isRevoked || isSignedOut) {
            suspendedUnavailable = false;
            setRevokedLock(isRevoked);
            const hadPrivate =
              Boolean(previousAccountKey) ||
              (web && (getActiveWebAccountId() !== null || readStoredWebAccountId() !== null));
            previousAccountKey = undefined;
            setWebView(null);
            if (web && clearInFlight) {
              pendingClearNextAccount = undefined;
            } else if (hadPrivate) {
              clearSession(web ? 'caches-only' : 'none', web);
            } else if (web) {
              applyActiveWebAccount(null);
            }
            return;
          }

          if (identity.status === 'unavailable') {
            const hadPrivate =
              Boolean(previousAccountKey) ||
              (web && (getActiveWebAccountId() !== null || readStoredWebAccountId() !== null));
            previousAccountKey = undefined;
            setWebView(null);
            if (web) {
              if (clearInFlight) {
                suspendedUnavailable = true;
                pendingClearNextAccount = undefined;
              } else if (hadPrivate && !suspendedUnavailable) {
                suspendedUnavailable = true;
                clearSession('caches-only', true);
              } else {
                applyActiveWebAccount(null);
              }
            } else if (hadPrivate) {
              clearSession('none', false);
            }
            return;
          }

          if (identity.status === 'signed-in') {
            const accountKey = readShellAccountKey(shell);
            const storedAccount = web ? readStoredWebAccountId() : null;
            const switchedAccount =
              (storedAccount !== null &&
                accountKey !== undefined &&
                storedAccount !== accountKey) ||
              (previousAccountKey !== undefined && accountKey !== previousAccountKey);
            if (!switchedAccount) {
              // Non-retained runtime disconnect while still signed into the same account:
              // slots were already released by attachReadestShell; stop live scope access
              // without wiping persisted private account books.
              setWebView(readAdmittedWebView(shell));
            }
            return;
          }

          setWebView(null);
          if (web) applyActiveWebAccount(null);
        },
        onRevoked() {
          setRevokedLock(true);
          setWebView(null);
          if (web) applyActiveWebAccount(null);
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
      if (web) {
        cancelPendingWebAccountLibraryHydration();
        setActiveWebAccountId(null);
      }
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
    if (retryCleanup) {
      return (
        <div className='flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center'>
          <p role='alert'>
            {_(
              'Could not clear the previous session’s AI and translation data. Check browser storage and retry to open your library.',
            )}
          </p>
          <button type='button' className='btn btn-contrast' onClick={retryCleanup}>
            {_('Retry')}
          </button>
        </div>
      );
    }
    if (
      revokedLock ||
      activeShell.snapshot.pendingRevocation ||
      awaitingIdentity ||
      clearingPrivateState
    ) {
      return null;
    }
    return (
      <ReadestWebAccountContext.Provider value={activeWebAccountId}>
        <ReadestWebViewContext.Provider value={webView ?? undefined} key={`web-${workspaceEpoch}`}>
          <div id='readest-workspace'>{children}</div>
        </ReadestWebViewContext.Provider>
      </ReadestWebAccountContext.Provider>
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
