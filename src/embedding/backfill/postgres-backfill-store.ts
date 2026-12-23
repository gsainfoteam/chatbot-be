import type { Client } from 'pg';
import { buildDatabaseSslOptions } from '../../db/ssl-options';
import { withSessionAdvisoryLock } from '../../db/session-advisory-lock';
import type { BackfillChunk, BackfillStore } from './backfill-runner';

// Distinct from the startup migration lock. Shared by CLI and all app replicas.
const LOCK_NAMESPACE = 1128352846;
const LOCK_KEY = 1701667428;

export class PostgresBackfillStore implements BackfillStore {
  constructor(
    private readonly client: Client,
    private readonly signal: AbortSignal,
  ) {}

  async upperBound(): Promise<string | null> {
    this.signal.throwIfAborted();
    const { rows } = await this.client.query<{ id: string }>(
      'SELECT id FROM document_chunks ORDER BY id DESC LIMIT 1',
    );
    return rows[0]?.id ?? null;
  }

  async readBatch(
    after: string | null,
    through: string,
    limit: number,
    all: boolean,
  ): Promise<BackfillChunk[]> {
    this.signal.throwIfAborted();
    const { rows } = await this.client.query<BackfillChunk>(
      `
      SELECT c.id, c.path, c.description, c.content, d.title AS "documentTitle"
      FROM document_chunks c JOIN documents d ON d.id = c.document_id
      WHERE ${all ? 'TRUE' : 'c.embedding IS NULL'}
        AND c.id <= $1::uuid
        AND ($2::uuid IS NULL OR c.id > $2::uuid)
      ORDER BY c.id LIMIT $3
      `,
      [through, after, limit],
    );
    return rows;
  }

  async saveBatch(
    rows: BackfillChunk[],
    vectors: number[][],
    all: boolean,
  ): Promise<number> {
    this.signal.throwIfAborted();
    // A short transaction only for writes; never hold row locks across API calls.
    await this.client.query('BEGIN');
    try {
      let saved = 0;
      for (let i = 0; i < rows.length; i += 1) {
        this.signal.throwIfAborted();
        const row = rows[i];
        const updated = await this.client.query(
          `
          UPDATE document_chunks c SET embedding = $1::vector
          WHERE c.id = $2::uuid
            AND ${all ? 'TRUE' : 'c.embedding IS NULL'}
            AND c.path = $3 AND c.description = $4
            AND c.content = $5
            AND EXISTS (SELECT 1 FROM documents d
                        WHERE d.id = c.document_id AND d.title = $6)
          RETURNING c.id
          `,
          [
            JSON.stringify(vectors[i]),
            row.id,
            row.path,
            row.description,
            row.content,
            row.documentTitle,
          ],
        );
        saved += updated.rows.length;
      }
      this.signal.throwIfAborted();
      await this.client.query('COMMIT');
      return saved;
    } catch (error) {
      await this.client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }
}

export async function withBackfillLock<T>(
  options: {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
    ssl: boolean;
  },
  signal: AbortSignal,
  operation: (store: BackfillStore, signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  const result = await withSessionAdvisoryLock(
    { ...options, ssl: buildDatabaseSslOptions(options.ssl) },
    {
      namespace: LOCK_NAMESPACE,
      key: LOCK_KEY,
      disconnectMessage: 'Backfill database session closed',
    },
    signal,
    (client, lockedSignal) =>
      operation(new PostgresBackfillStore(client, lockedSignal), lockedSignal),
  );
  return result.acquired ? result.value : null;
}
