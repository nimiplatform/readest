import type { LanguageModel } from 'ai';

export interface ChatModel {
  readonly id: string;
  readonly contextWindow: number;
  readonly reservedOutput: number;
  readonly supportsTools: boolean;
  capture(
    signal?: AbortSignal,
  ): Promise<{ model: LanguageModel; abortSignal: AbortSignal; contextWindow?: number }>;
}
