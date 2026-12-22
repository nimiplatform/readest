'use client';

import { createContext, useContext } from 'react';
import { create } from 'zustand';
import type { NimiAppWebView } from '@nimiplatform/app-shell';

export const ReadestWebViewContext = createContext<NimiAppWebView | undefined>(undefined);
export const ReadestWebAccountContext = createContext<string | null>(null);

export function useReadestWebView() {
  return useContext(ReadestWebViewContext);
}

export function useReadestWebAccountId() {
  return useContext(ReadestWebAccountContext);
}

// A transfer may still be saving the shelf after its dialog has closed.
// Both clear actions and PC imports must stay exclusive until that save finishes.
type PcLibraryOperation = 'import' | 'clear';
export const usePcLibraryOperation = create<PcLibraryOperation | null>(() => null);

export async function runPcLibraryOperation(kind: PcLibraryOperation, run: () => Promise<void>) {
  if (usePcLibraryOperation.getState()) return;
  usePcLibraryOperation.setState(kind);
  try {
    await run();
  } finally {
    usePcLibraryOperation.setState(null);
  }
}
