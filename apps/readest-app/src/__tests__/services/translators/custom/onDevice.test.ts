import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { splitForOnDevice, ON_DEVICE_ERRORS } from '@/services/translators/custom/onDevice';
import { NIMI_TRANSLATOR } from '@/services/translators/custom/constants';
import { getLLMTranslators, useCustomTranslatorStore } from '@/store/customTranslatorStore';
import type { CustomTranslator } from '@/types/translation';

describe('Stored device-model translator settings', () => {
  it('routes dictionary and X-Ray lookups through Nimi with an old Apple translator configured', () => {
    const old: CustomTranslator = {
      id: 'apple',
      type: 'apple-intelligence',
      name: 'Apple Intelligence',
      addedAt: 1,
      updatedAt: 1,
    };
    useCustomTranslatorStore.setState({ loaded: true, translators: [old] });
    expect(getLLMTranslators()).toEqual([NIMI_TRANSLATOR]);
  });
  it('keeps supplementary characters whole when splitting stored native text', () => {
    const text = '你😀好';
    const pieces = splitForOnDevice(text, 2);
    expect(pieces.join('')).toBe(text);
    expect(pieces).toContain('😀');
  });

  it('registers every native error message it may show for translation', () => {
    const swift = readFileSync(
      'src-tauri/plugins/tauri-plugin-native-bridge/ios/Sources/OnDeviceLLM.swift',
      'utf8',
    );
    const shown = [...swift.matchAll(/"((?:Apple Intelligence|The (?:text|Apple)) [^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(shown.length).toBe(4);
    for (const message of shown) expect(ON_DEVICE_ERRORS).toContain(message);
  });
});
