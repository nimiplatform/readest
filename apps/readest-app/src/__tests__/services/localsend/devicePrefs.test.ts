// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLocalSendAlias,
  isLocalSendEnabled,
  setLocalSendAlias,
  setLocalSendEnabled,
} from '@/services/localsend/devicePrefs';

const ENABLED_KEY = 'readest-localsend-enabled';

describe('Nearby BookDrop enable preference', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('joins the network on Nimi Desktop only after the reader opts in', () => {
    vi.stubEnv('NEXT_PUBLIC_NIMI_CARRIER', 'desktop');
    try {
      expect(isLocalSendEnabled()).toBe(false);
      setLocalSendEnabled(true);
      expect(isLocalSendEnabled()).toBe(true);
      setLocalSendEnabled(false);
      expect(isLocalSendEnabled()).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('is on until the user turns it off', () => {
    expect(isLocalSendEnabled()).toBe(true);
  });

  it('only "false" turns it off', () => {
    localStorage.setItem(ENABLED_KEY, 'false');
    expect(isLocalSendEnabled()).toBe(false);
    localStorage.setItem(ENABLED_KEY, '');
    expect(isLocalSendEnabled()).toBe(true);
  });

  it('round-trips the toggle both ways', () => {
    setLocalSendEnabled(true);
    expect(localStorage.getItem(ENABLED_KEY)).toBe('true');
    expect(isLocalSendEnabled()).toBe(true);
    setLocalSendEnabled(false);
    expect(isLocalSendEnabled()).toBe(false);
  });

  it('leaves the alias empty until the user names the device', () => {
    expect(getLocalSendAlias()).toBe('');
    setLocalSendAlias('Study Mac');
    expect(getLocalSendAlias()).toBe('Study Mac');
  });
});
