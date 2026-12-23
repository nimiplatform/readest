import { DatabaseService, DatabaseExecResult, DatabaseRow, DatabaseOpts } from '@/types/database';

type WasmDatabase = import('@readest/turso-database-wasm/webpack').Database;

export class CrossOriginIsolationRequiredError extends Error {
  constructor(
    message = 'Local SQLite database requires cross-origin isolation (SharedArrayBuffer).',
  ) {
    super(message);
    this.name = 'CrossOriginIsolationRequiredError';
  }
}

export function isCrossOriginIsolationRequiredError(error: unknown): boolean {
  return (
    error instanceof CrossOriginIsolationRequiredError ||
    (error instanceof Error &&
      (error.name === 'CrossOriginIsolationRequiredError' ||
        /cross-origin isolation \(SharedArrayBuffer\)/i.test(error.message)))
  );
}

export class WebDatabaseService implements DatabaseService {
  private db: WasmDatabase;

  private constructor(db: WasmDatabase) {
    this.db = db;
  }

  static async open(path: string, opts?: DatabaseOpts): Promise<WebDatabaseService> {
    const isBrowserLike =
      typeof globalThis !== 'undefined' &&
      ('window' in globalThis ||
        typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined');
    if (
      isBrowserLike &&
      (globalThis.crossOriginIsolated !== true || typeof SharedArrayBuffer === 'undefined')
    ) {
      throw new CrossOriginIsolationRequiredError();
    }
    const mod = await import('@readest/turso-database-wasm/webpack');
    const db = await mod.connect(path, opts);
    return new WebDatabaseService(db);
  }

  async execute(sql: string, params: unknown[] = []): Promise<DatabaseExecResult> {
    // Database-level calls finalize their one-shot statements, including on errors.
    const result = await this.db.run(sql, ...params);
    return {
      rowsAffected: result.changes,
      lastInsertId: Number(result.lastInsertRowid),
    };
  }

  async select<T extends DatabaseRow = DatabaseRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    return this.db.all(sql, ...params);
  }

  async batch(statements: string[]): Promise<void> {
    await this.db.exec('BEGIN');
    try {
      for (const sql of statements) {
        await this.db.exec(sql);
      }
      await this.db.exec('COMMIT');
    } catch (error: unknown) {
      await this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async close(): Promise<void> {
    // Turso is WAL-only with no auto-checkpoint and does not fold the WAL on
    // close by itself; without this the main file never grows past its header
    // and every written byte sits in the -wal sidecar, which file-level copy
    // or sync of the containing directory can miss.
    await this.execute('PRAGMA wal_checkpoint(TRUNCATE)').catch(() => {});
    await this.db.close();
  }
}
