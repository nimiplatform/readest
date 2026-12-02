import type { AppService } from '@/types/system';
import { BookIndexer } from '../retrieval/BookIndexer';
import { BookRetriever } from '../retrieval/BookRetriever';
import { ReedyDb } from './ReedyDb';

async function open(service: AppService) {
  const connection = await service.openDatabase('reedy', 'reedy.db', 'Data', {
    experimental: ['index_method'],
  });
  const reedy = new ReedyDb(connection);
  return {
    connection,
    reedy,
    indexer: new BookIndexer(reedy),
    retriever: new BookRetriever(reedy),
  };
}

// Turso holds one OPFS write handle. Reader tabs, settings and the agent share
// both that connection and the indexer's per-book serialization.
const connections = new WeakMap<AppService, ReturnType<typeof open>>();
export function openReedyStorage(service: AppService) {
  const existing = connections.get(service);
  if (existing) return existing;
  const opening = open(service).catch((error: unknown) => {
    connections.delete(service);
    throw error;
  });
  connections.set(service, opening);
  return opening;
}
