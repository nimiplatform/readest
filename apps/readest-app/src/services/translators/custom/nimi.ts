import { getReadestNimiScope } from '@/services/nimi/session';
import { slotSignal } from '@/services/nimi/slots';
import { getReadingModel } from '@/services/ai/providers';
import { getPromptTemplate } from '@/store/customTranslatorStore';
import { md5Fingerprint } from '@/utils/md5';
import type { CustomTranslator } from '@/types/translation';
import { ErrorCodes, TranslationContext, TranslationProvider } from '../types';
import { renderPrompt } from './prompts';
import { CUSTOM_TRANSLATOR_PREFIX } from './constants';
const BATCH_DELAY_MS = 50;
const MAX_BATCH_ITEMS = 4;
const MAX_BATCH_CHARS = 3000;
const MAX_INFLIGHT_BATCHES = 4;
const REQUEST_TIMEOUT_MS = 60_000;

const SINGLE_RULES =
  "Output only the translation of the user's text, without explanations, notes or quotation marks.";
const batchRules = (n: number) =>
  `The user's text contains ${n} numbered blocks, each starting with a marker line like [n]. ` +
  `Translate every block and output exactly ${n} blocks in the same order, each starting with its original [n] marker line. ` +
  'Output only the translations, without explanations or notes.';

type ReadingModel = Awaited<ReturnType<typeof getReadingModel>>;

interface Item {
  readingModel?: ReadingModel;
  text: string;
  resolve: (text: string) => void;
  reject: (err: unknown) => void;
  signal: AbortSignal;
}

interface PendingBatch {
  system: string;
  items: Item[];
  chars: number;
  timer?: ReturnType<typeof setTimeout>;
}

// Only a leading reasoning block: a book may legitimately quote `</think>`.
// The AI SDK is loaded on first use: it pulls in Node-only modules at import
// time, and the reader imports this file whether or not an LLM is configured.
let sdk: Promise<typeof import('ai')> | undefined;
export const loadSDK = () => (sdk ??= import('ai'));

export const stripReasoning = (text: string) =>
  text.replace(/^\s*<think>[\s\S]*?<\/think>/, '').trim();

export const generateChatText = async (
  _config: CustomTranslator,
  options: {
    system: string;
    prompt: string;
    readingModel?: ReadingModel;
    maxOutputTokens?: number;
    maxRetries: number;
    abortSignal: AbortSignal;
    json?: boolean;
    onText?: (text: string) => void | Promise<void>;
    onProgress?: (type: string) => void;
  },
): Promise<string> => {
  const { generateText, streamText, Output } = await loadSDK();
  const request = options.readingModel
    ? {
        ...options.readingModel,
        abortSignal: AbortSignal.any([options.abortSignal, options.readingModel.abortSignal]),
      }
    : await getReadingModel(options.abortSignal);
  request.abortSignal.throwIfAborted();
  const argumentsForModel = {
    ...request,
    system: options.system,
    prompt: options.prompt,
    ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
    maxRetries: 0,
    ...(options.json ? { output: Output.json() } : {}),
  };
  if (!options.onText) {
    const result = await generateText(argumentsForModel);
    request.abortSignal.throwIfAborted();
    return result.text;
  }
  const result = streamText(argumentsForModel);
  let text = '';
  for await (const part of result.fullStream) {
    request.abortSignal.throwIfAborted();
    if (part.type === 'error') throw part.error;
    if (part.type === 'abort') throw new DOMException('Aborted', 'AbortError');
    options.onProgress?.(part.type);
    if (part.type === 'text-delta') {
      text += part.text;
      await options.onText?.(text);
    }
  }
  request.abortSignal.throwIfAborted();
  return text;
};

/** Splits a `[1]\n…\n\n[2]\n…` reply; returns null unless it holds exactly blocks 1..n. */
const splitNumbered = (text: string, n: number): string[] | null => {
  // A marker starts a line; some models continue the translation on that line.
  const parts = text.split(/^[ \t]*\[(\d+)\][ \t]*/m);
  const blocks: string[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    if (Number(parts[i]) !== blocks.length + 1) return null;
    blocks.push(parts[i + 1]!.trim());
  }
  return blocks.length === n ? blocks : null;
};

const toTranslatorError = (err: unknown): Error => {
  const status = (err as { statusCode?: number }).statusCode;
  if (status === 401 || status === 403) return new Error(ErrorCodes.UNAUTHORIZED);
  return err instanceof Error ? err : new Error(String(err));
};

export const createNimiTranslator = (config: CustomTranslator): TranslationProvider => {
  const pending = new Map<string, PendingBatch>();
  const queue: PendingBatch[] = [];
  let inflight = 0;

  const renderSystem = (sourceLang: string, targetLang: string, context?: TranslationContext) =>
    renderPrompt(getPromptTemplate(context?.promptId), {
      sourceLang,
      targetLang,
      bookTitle: context?.bookTitle,
      bookAuthor: context?.bookAuthor,
    });

  const callModel = async (
    system: string,
    prompt: string,
    signal: AbortSignal,
    readingModel?: ReadingModel,
  ): Promise<string> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const text = await generateChatText(config, {
        system,
        prompt,
        readingModel,
        maxRetries: 0,
        abortSignal: AbortSignal.any([signal, controller.signal]),
      });
      return stripReasoning(text);
    } catch (err) {
      throw toTranslatorError(err);
    } finally {
      clearTimeout(timer);
    }
  };

  const translateBatch = async (system: string, items: Item[], signal: AbortSignal) => {
    if (items.length === 1) {
      items[0]!.resolve(
        await callModel(
          `${system}\n\n${SINGLE_RULES}`,
          items[0]!.text,
          signal,
          items[0]!.readingModel,
        ),
      );
      return;
    }
    const prompt = items.map((item, i) => `[${i + 1}]\n${item.text}`).join('\n\n');
    const reply = await callModel(
      `${system}\n\n${batchRules(items.length)}`,
      prompt,
      signal,
      items[0]!.readingModel,
    );
    const blocks = splitNumbered(reply, items.length);
    if (blocks) {
      items.forEach((item, i) => item.resolve(blocks[i]!));
      return;
    }
    // The model merged or dropped blocks; translate one by one instead.
    await Promise.all(
      items.map(async (item) => {
        try {
          item.resolve(
            await callModel(
              `${system}\n\n${SINGLE_RULES}`,
              item.text,
              item.signal,
              item.readingModel,
            ),
          );
        } catch (err) {
          item.reject(err);
        }
      }),
    );
  };

  const pump = () => {
    while (inflight < MAX_INFLIGHT_BATCHES && queue.length > 0) {
      const batch = queue.shift()!;
      const items = batch.items.filter((item) => {
        if (!item.signal.aborted) return true;
        item.reject(item.signal.reason);
        return false;
      });
      if (items.length === 0) continue;
      inflight++;
      const controller = new AbortController();
      const onAbort = () => {
        if (items.every((item) => item.signal.aborted)) controller.abort();
      };
      for (const item of items) item.signal.addEventListener('abort', onAbort);
      translateBatch(batch.system, items, controller.signal)
        .catch((err) => items.forEach((item) => item.reject(err)))
        .finally(() => {
          for (const item of items) item.signal.removeEventListener('abort', onAbort);
          inflight--;
          pump();
        });
    }
  };

  const flush = (key: string) => {
    const batch = pending.get(key);
    if (!batch) return;
    clearTimeout(batch.timer);
    pending.delete(key);
    queue.push(batch);
    pump();
  };

  const enqueue = (system: string, item: Item) => {
    const key = JSON.stringify([system, item.readingModel?.cacheKey]);
    const batch = pending.get(key);
    if (
      batch &&
      (batch.items.length >= MAX_BATCH_ITEMS || batch.chars + item.text.length > MAX_BATCH_CHARS)
    ) {
      flush(key);
    }
    let current = pending.get(key);
    if (!current) {
      current = { system, items: [], chars: 0 };
      current.timer = setTimeout(() => flush(key), BATCH_DELAY_MS);
      pending.set(key, current);
    }
    current.items.push(item);
    current.chars += item.text.length;
  };

  return {
    name: `${CUSTOM_TRANSLATOR_PREFIX}${config.id}`,
    label: config.name,
    concurrency: 16,
    getCacheKey: (sourceLang, targetLang, context) =>
      `${CUSTOM_TRANSLATOR_PREFIX}${config.id}#${md5Fingerprint(
        renderSystem(sourceLang, targetLang, context),
      )}`,
    translate: async (
      texts,
      sourceLang,
      targetLang,
      _token,
      _useCache,
      signal,
      context,
      readingModel,
    ) => {
      const scope = getReadestNimiScope();
      const active = AbortSignal.any([
        scope.signal,
        slotSignal('main'),
        ...(signal ? [signal] : []),
      ]);
      active.throwIfAborted();
      const system = renderSystem(sourceLang, targetLang, context);
      const queueText = (text: string) =>
        new Promise<string>((resolve, reject) => {
          const item: Item = { text, resolve, reject, signal: active, readingModel };
          enqueue(system, item);
        });
      const results = texts.map((text) => {
        if (!text?.trim()) return Promise.resolve(text);
        return queueText(text);
      });
      const all = Promise.all(results);
      return new Promise<string[]>((resolve, reject) => {
        const onAbort = () => {
          reject(active.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        active.addEventListener('abort', onAbort, { once: true });
        all.then(resolve, reject).finally(() => active.removeEventListener('abort', onAbort));
      });
    },
  };
};
