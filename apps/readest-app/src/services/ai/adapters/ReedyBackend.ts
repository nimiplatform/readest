import type { Tool } from 'ai';
import type { BookDoc } from '@/libs/document';
import type { AppService } from '@/types/system';
import { openReedyStorage } from '@/services/reedy/db/openReedyStorage';
import { BookRetriever } from '@/services/reedy/retrieval/BookRetriever';
import type { EmbeddingModel as ReedyEmbeddingModel } from '@/services/reedy/models/EmbeddingModel';
import { buildLookupTool, createTurnState } from '@/services/reedy/tools/lookupPassage';
import {
  NoopReedyMetrics,
  ReedyMetrics,
  type ReedyMetricsWriter,
} from '@/services/reedy/instrumentation';
import { getReadestNimiScope } from '@/services/nimi/session';
import { slotSignal } from '@/services/nimi/slots';
import { createReedyEmbeddingModel } from '@/services/reedy/models/registry';
import type { AISettings, EmbeddingProgress } from '../types';
import type { BackendIndexOptions, RetrievalBackend } from './retrievalBackend';
import type { ReedySourceStore } from './reedySourceStore';

const DEFAULT_TOP_K = 5;

/**
 * Reedy retrieval backend. Lazy-opens reedy.db on first use, wraps the
 * existing AI provider's embedding model in Reedy's EmbeddingModel shape,
 * and exposes a Vercel `lookupPassage` tool the adapter passes through to
 * `streamText({ tools: ... })`.
 *
 * Only constructed when {@link selectBackend} returns `kind === 'reedy'`,
 * which requires both `aiSettings.reedy.enabled` and `isTauri()`.
 */
export class ReedyBackend implements RetrievalBackend {
  readonly kind = 'reedy' as const;

  private readonly model: ReedyEmbeddingModel;
  /**
   * Metrics writer — lazy because we don't want construction to block on
   * the DB open. Until the DB is ready, events go to a NoopWriter (events
   * during the first ~50ms of app startup are not load-bearing for the
   * 4-week measurement plan).
   */
  private metrics: ReedyMetricsWriter = new NoopReedyMetrics();
  private readonly sessionId: string;

  constructor(
    private readonly appService: AppService,
    _settings: AISettings,
    private readonly appVersion: string = '0.0.0-dev',
  ) {
    this.model = createReedyEmbeddingModel();
    this.sessionId = randomSessionId();
  }

  private async storage() {
    const storage = await openReedyStorage(this.appService);
    if (this.metrics instanceof NoopReedyMetrics) {
      this.metrics = new ReedyMetrics(storage.connection, this.appVersion, this.sessionId);
    }
    return storage;
  }

  /** Surface the metrics writer so the AI panel can call exportBundle(). */
  getMetrics(): ReedyMetricsWriter {
    return this.metrics;
  }

  async isIndexed(bookHash: string): Promise<boolean> {
    const { reedy } = await this.storage();
    const meta = await reedy.getBookMeta(bookHash);
    return meta?.indexingStatus === 'indexed' || meta?.indexingStatus === 'empty_index';
  }

  async indexBook(
    bookDoc: BookDoc,
    bookHash: string,
    options?: BackendIndexOptions,
  ): Promise<void> {
    const scope = getReadestNimiScope();
    const signal = AbortSignal.any([
      scope.signal,
      slotSignal('embed'),
      ...(options?.signal ? [options.signal] : []),
    ]);
    const { indexer, reedy } = await this.storage();
    signal.throwIfAborted();
    this.metrics.log('book_indexing_started', { bookHash });
    try {
      await indexer.indexBook(bookDoc, bookHash, createReedyEmbeddingModel(), {
        onProgress: options?.onProgress
          ? (event): void => {
              if (signal.aborted) return;
              const phaseMap: Record<typeof event.phase, EmbeddingProgress['phase']> = {
                chunking: 'chunking',
                embedding: 'embedding',
              };
              options.onProgress?.({
                current: event.current,
                total: event.total,
                phase: phaseMap[event.phase],
              });
            }
          : undefined,
        signal,
      });
      signal.throwIfAborted();
      const meta = await reedy.getBookMeta(bookHash);
      signal.throwIfAborted();
      this.metrics.log('book_indexed', {
        bookHash,
        payload: { chunk_count: meta?.chunkCount ?? 0 },
      });
    } catch (err) {
      this.metrics.log('book_indexing_failed', {
        bookHash,
        payload: { reason: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }
  }

  async clearBook(bookHash: string): Promise<void> {
    const { reedy } = await this.storage();
    await reedy.dropBookData(bookHash);
  }

  buildLookupTool(args: {
    bookHash: string;
    turnId: string;
    sourceStore: ReedySourceStore;
    spoilerBoundPosition?: number;
  }): Tool {
    const { bookHash, turnId, sourceStore, spoilerBoundPosition } = args;
    // Wrap the retriever so each lookupPassage call also appends its result
    // to the sourceStore — the Sources dropdown reads from the same store.
    const lazyRetriever: BookRetriever = {
      search: async (searchArgs) => {
        const scope = getReadestNimiScope();
        const signal = AbortSignal.any([scope.signal, slotSignal('embed')]);
        signal.throwIfAborted();
        const { retriever } = await this.storage();
        signal.throwIfAborted();
        const res = await retriever.search(searchArgs);
        signal.throwIfAborted();
        if (res.passages.length > 0) {
          sourceStore.append(turnId, res.passages);
        }
        return res;
      },
    } as BookRetriever;

    return buildLookupTool({
      bookHash,
      retriever: lazyRetriever,
      activeEmbeddingModel: this.model,
      turnState: createTurnState(),
      spoilerBoundPosition,
      onEvent: (event) => {
        // Map the tool's lifecycle events into the metrics schema. The
        // tool emits short type strings; we widen them to the schema's
        // ReedyEvent union when they line up.
        const reedyEvent = mapToolEventToMetricEvent(event.type);
        if (reedyEvent) {
          this.metrics.log(reedyEvent, { bookHash, turnId, payload: event.payload });
        }
      },
    });
  }
}

function mapToolEventToMetricEvent(
  type: string,
): import('@/services/reedy/instrumentation').ReedyEvent | null {
  switch (type) {
    case 'tool_called':
      return 'tool_called';
    case 'tool_call_cached':
      return 'tool_call_cached';
    case 'tool_returned_empty':
      return 'tool_returned_empty';
    case 'tool_returned_stale':
      return 'tool_returned_stale';
    case 'budget_exceeded':
      return 'budget_exceeded';
    default:
      return null;
  }
}

function randomSessionId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `session-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export { DEFAULT_TOP_K };
