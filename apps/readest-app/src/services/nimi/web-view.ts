'use client';

import { createContext, useContext } from 'react';
import type { NimiAppWebView } from '@nimiplatform/app-shell';

export const ReadestWebViewContext = createContext<NimiAppWebView | undefined>(undefined);

export function useReadestWebView() {
  return useContext(ReadestWebViewContext);
}
