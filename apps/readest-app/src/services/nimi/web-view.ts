'use client';

import { createContext, useContext } from 'react';
import type { NimiAppWebView } from '@nimiplatform/kit/auth/app';

export const ReadestWebViewContext = createContext<NimiAppWebView | undefined>(undefined);

export function useReadestWebView() {
  return useContext(ReadestWebViewContext);
}
