// @vitest-environment node
import { expect, it } from 'vitest';
import type { NimiShellElement } from '@nimiplatform/app-shell';
import {
  attachReadestShell,
  getReadestNimiScope,
  readAdmittedWebView,
} from '@/services/nimi/session';
import { slotSignal } from '@/services/nimi/slots';

it('retains the admitted web view while reconnecting and hides it immediately on revocation', () => {
  const view = { viewKey: 'view-A', scope: null };
  const snapshot = {
    identity: { status: 'signed-in' },
    webView: view,
    pendingRevocation: false,
    runtime: { status: 'recovering' },
  };
  const shell = Object.assign(new EventTarget(), { snapshot }) as unknown as NimiShellElement;
  expect(readAdmittedWebView(shell)).toBe(view);
  snapshot.pendingRevocation = true;
  expect(readAdmittedWebView(shell)).toBeNull();
  snapshot.pendingRevocation = false;
  snapshot.identity.status = 'signed-out';
  expect(readAdmittedWebView(shell)).toBeNull();
});

it('interrupts only work using the changed slot and releases all subscriptions on detach', () => {
  const shell = Object.assign(new EventTarget(), {
    scope: null,
    snapshot: { identity: { status: 'signed-out' }, webView: null },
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
    webView: { viewKey: 'admission-A', scope },
    pendingRevocation: false,
  };
  const shell = Object.assign(new EventTarget(), {
    bootstrap: { carrier: 'hosted-web' },
    scope,
    snapshot,
  }) as unknown as NimiShellElement;
  const detach = attachReadestShell(shell);
  try {
    const initial = getReadestNimiScope().cacheNamespace;
    snapshot.webView.scope = { ...scope, viewKey: 'second-connection' };
    expect(getReadestNimiScope().cacheNamespace).toBe(initial);
    snapshot.webView.viewKey = 'admission-B';
    expect(getReadestNimiScope().cacheNamespace).not.toBe(initial);
    snapshot.pendingRevocation = true;
    expect(() => getReadestNimiScope()).toThrow('Connect Readest');
  } finally {
    detach();
  }
});
