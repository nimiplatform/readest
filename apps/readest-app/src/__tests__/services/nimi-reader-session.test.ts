// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { NimiShellElement } from '@nimiplatform/app-shell';
import {
  attachReadestShell,
  getReadestNimiScope,
  isReadestSessionRevoked,
  readAdmittedWebView,
  requireReadestNimiRuntime,
} from '@/services/nimi/session';
import { slotSignal } from '@/services/nimi/slots';

it('retains the admitted web view while reconnecting and hides it immediately on revocation', () => {
  const view = { viewKey: 'view-A', scope: null };
  const snapshot = {
    identity: { status: 'signed-in' },
    view,
    revoked: false,
    runtime: { status: 'recovering' },
  };
  const shell = Object.assign(new EventTarget(), { snapshot }) as unknown as NimiShellElement;
  expect(readAdmittedWebView(shell)).toBe(view);
  snapshot.revoked = true;
  expect(readAdmittedWebView(shell)).toBeNull();
  snapshot.revoked = false;
  snapshot.identity.status = 'signed-out';
  expect(readAdmittedWebView(shell)).toBeNull();
});

it('interrupts only work using the changed slot and releases all subscriptions on detach', () => {
  const shell = Object.assign(new EventTarget(), {
    scope: null,
    snapshot: { identity: { status: 'signed-out' }, view: null, revoked: false },
  }) as unknown as NimiShellElement;
  const detach = attachReadestShell(shell);
  const original = slotSignal('main');
  const voice = slotSignal('speech');
  const change = () =>
    shell.dispatchEvent(
      new CustomEvent('nimi:slot-change', {
        detail: { slotId: 'main' },
      }),
    );
  change();
  expect(original.aborted).toBe(true);
  expect(voice.aborted).toBe(false);
  detach();
  expect(voice.aborted).toBe(true);
  const current = slotSignal('main');
  change();
  expect(current.aborted).toBe(false);
});

it('isolates Web caches by admission while keeping the same namespace on reconnect', () => {
  const scope = { signal: new AbortController().signal, viewKey: 'first-connection' };
  const snapshot = {
    identity: { status: 'signed-in', viewKey: 'user-A' },
    view: { viewKey: 'admission-A', scope },
    revoked: false,
  };
  const shell = Object.assign(new EventTarget(), {
    bootstrap: { carrier: 'hosted-web' },
    scope,
    snapshot,
  }) as unknown as NimiShellElement;
  const detach = attachReadestShell(shell);
  try {
    const initial = getReadestNimiScope().cacheNamespace;
    snapshot.view.scope = { ...scope, viewKey: 'second-connection' };
    expect(getReadestNimiScope().cacheNamespace).toBe(initial);
    snapshot.view.viewKey = 'admission-B';
    expect(getReadestNimiScope().cacheNamespace).not.toBe(initial);
    snapshot.revoked = true;
    expect(() => getReadestNimiScope()).toThrow('Connect Readest');
  } finally {
    detach();
  }
});

it('preserves admission on transient-disconnect (retained: true) and clears on signed-out / revoked (retained: false)', () => {
  const scopeController = new AbortController();
  const scope = { signal: scopeController.signal, viewKey: 'conn-1' };
  const snapshot: {
    identity: { status: string; viewKey?: string; user?: { accountId: string } };
    view: { viewKey: string; scope: typeof scope | null } | null;
    revoked: boolean;
  } = {
    identity: { status: 'signed-in', viewKey: 'user-A', user: { accountId: 'acc-A' } },
    view: { viewKey: 'admission-A', scope },
    revoked: false,
  };
  const onSessionCleared = vi.fn();
  const onRevoked = vi.fn();
  const requireRuntime = vi.fn(() => ({
    ok: false as const,
    reason: 'signed-out' as const,
    reasonCode: 'NIMI_CONNECTION_REQUIRED' as const,
    prompted: true,
  }));
  const shell = Object.assign(new EventTarget(), {
    bootstrap: { carrier: 'hosted-web' },
    scope,
    snapshot,
    requireRuntime,
  }) as unknown as NimiShellElement;
  const detach = attachReadestShell(shell, { onSessionCleared, onRevoked });
  try {
    const initialNamespace = getReadestNimiScope().cacheNamespace;
    const inflightMain = slotSignal('main');

    // Transient disconnect retains admission & does not clear private state, but aborts in-flight RPCs.
    (shell as unknown as { scope: null }).scope = null;
    snapshot.view = { viewKey: 'admission-A', scope: null };
    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: {
          scope: null,
          viewKey: 'admission-A',
          retained: true,
          reason: 'transient-disconnect',
        },
      }),
    );
    expect(inflightMain.aborted).toBe(true);
    expect(onSessionCleared).not.toHaveBeenCalled();

    // Reconnect under same admission keeps namespace.
    const reconnectedScope = { signal: new AbortController().signal, viewKey: 'conn-2' };
    (shell as unknown as { scope: typeof reconnectedScope }).scope = reconnectedScope;
    snapshot.view = { viewKey: 'admission-A', scope: reconnectedScope };
    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: {
          scope: reconnectedScope,
          viewKey: 'admission-A',
          retained: false,
          reason: 'connected',
        },
      }),
    );
    expect(getReadestNimiScope().cacheNamespace).toBe(initialNamespace);

    // Revocation fires callbacks once (even when both nimi:revoked and nimi:scope-change fire) and blocks scope.
    snapshot.revoked = true;
    snapshot.view = null;
    shell.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode: 'REVOKED' } }));
    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: null, retained: false, reason: 'revoked' },
      }),
    );
    expect(isReadestSessionRevoked()).toBe(true);
    expect(onRevoked).toHaveBeenCalledTimes(1);
    expect(onSessionCleared).toHaveBeenCalledTimes(1);
    expect(onSessionCleared).toHaveBeenCalledWith({ reason: 'revoked', retained: false });
    expect(() => getReadestNimiScope()).toThrow('Connect Readest');

    // Signed-out clears session cleanly.
    snapshot.revoked = false;
    snapshot.identity = { status: 'signed-out' };
    snapshot.view = null;
    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
      }),
    );
    expect(isReadestSessionRevoked()).toBe(false);
    expect(onSessionCleared).toHaveBeenCalledTimes(2);
    expect(onSessionCleared).toHaveBeenLastCalledWith({ reason: 'signed-out', retained: false });
  } finally {
    detach();
  }
});

it('delegates requireReadestNimiRuntime to the active shell requireRuntime', async () => {
  const expected = {
    ok: false as const,
    reason: 'signed-out' as const,
    reasonCode: 'NIMI_CONNECTION_REQUIRED' as const,
    prompted: true,
  };
  const requireRuntime = vi.fn(() => expected);
  const shell = Object.assign(new EventTarget(), {
    scope: null,
    snapshot: { identity: { status: 'signed-out' }, view: null, revoked: false },
    requireRuntime,
  }) as unknown as NimiShellElement;
  const detach = attachReadestShell(shell);
  try {
    const res = await requireReadestNimiRuntime({ feature: 'From PC library' });
    expect(res).toBe(expected);
    expect(requireRuntime).toHaveBeenCalledWith({ feature: 'From PC library' });
  } finally {
    detach();
  }
});
