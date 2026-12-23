import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ConfigModule } from '@nestjs/config';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { EmbeddingBackfillModule } from '../src/embedding/backfill/embedding-backfill.module';
import { EmbeddingBackfillService } from '../src/embedding/backfill/embedding-backfill.service';
import { EmbeddingBackfillWorker } from '../src/embedding/backfill/embedding-backfill.worker';
import { runBackfill } from '../src/embedding/backfill/backfill-runner';
import { withBackfillLock } from '../src/embedding/backfill/postgres-backfill-store';
import { CHUNK_EMBEDDING_DIMENSIONS } from '../src/db/schema';
import * as schema from '../src/db/schema';
import { runMigrations } from '../src/db';
import { DocumentsRepository } from '../src/pdf-processor/documents.repository';

const describeDatabase =
  process.env.EMBEDDING_BACKFILL_TEST_DB === 'true' ? describe : describe.skip;
const vector = () =>
  Array.from({ length: CHUNK_EMBEDDING_DIMENSIONS }, (_, i) =>
    i === 0 ? 1 : 0,
  );
const ids = [1, 2, 3, 4].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
);
const describeOptions = () => ({
  batchSize: 2,
  signal: new AbortController().signal,
});

/** Requires a dedicated empty DB ending in _test; never runs against the app DB. */
describeDatabase('Embedding backfill PostgreSQL integration', () => {
  let pool: Pool;
  let documentId: string;
  let organizationId: string;
  const database = process.env.DB_NAME ?? '';
  const connection = {
    host: process.env.DB_HOST ?? '127.0.0.1',
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER ?? 'postgres',
    password: process.env.DB_PASSWORD ?? 'postgres',
    database,
    ssl: false,
  };
  const signal = () => new AbortController().signal;
  const embed = jest.fn(async (texts: string[]) => texts.map(vector));

  beforeAll(async () => {
    if (!database.endsWith('_test'))
      throw new Error('Backfill integration requires DB_NAME ending in _test');
    pool = new Pool({ ...connection, max: 5 });
    const { rows: existing } = await pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    );
    if (existing.length)
      throw new Error(
        'Backfill migration test requires an empty dedicated test database',
      );
    const migrationParams = { ...connection, sslEnabled: connection.ssl };
    await Promise.all([
      runMigrations(migrationParams),
      runMigrations(migrationParams),
    ]);
    const { rows: indexes } = await pool.query(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'document_chunks_missing_embedding_idx'",
    );
    expect(indexes[0].indexdef).toContain('WHERE (embedding IS NULL)');
    const { rows: [organization] } = await pool.query<{ id: string }>(
      "INSERT INTO organizations (name, slug) VALUES ('backfill-test', 'backfill-test') RETURNING id",
    );
    organizationId = organization.id;
    const { rows: [document] } = await pool.query<{ id: string }>(
      `
      INSERT INTO documents (title, resource_name, summary, gcs_pdf_path, uploaded_by_idp_uuid, owner_organization_id)
      VALUES ('test document', 'backfill-test', '', 'test.pdf', 'test-uploader', $1) RETURNING id
      `,
      [organizationId],
    );
    documentId = document.id;
  });

  beforeEach(async () => {
    embed.mockClear();
    await pool.query('DELETE FROM document_chunks WHERE document_id = $1', [
      documentId,
    ]);
    for (const [i, id] of ids.entries()) {
      await pool.query(
        `INSERT INTO document_chunks (id, document_id, path, description, content, sort_order)
        VALUES ($1, $2, $3, '', $4, $5)`,
        [id, documentId, `path-${i}`, `content-${i}`, i],
      );
    }
  });

  afterAll(async () => {
    if (pool) {
      if (documentId)
        await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
      if (organizationId)
        await pool.query('DELETE FROM organizations WHERE id = $1', [
          organizationId,
        ]);
      await pool.end();
    }
  });

  it('migrates an empty DB, pages missing chunks, and makes reruns a no-op', async () => {
    const first = await withBackfillLock(connection, signal(), (store, s) =>
      runBackfill(store, embed, { ...describeOptions(), signal: s }),
    );
    expect(first).toEqual({ selected: 4, saved: 4, failed: 0 });
    expect(embed.mock.calls.map(([texts]) => texts.length)).toEqual([2, 2]);
    embed.mockClear();
    await withBackfillLock(connection, signal(), (store, s) =>
      runBackfill(store, embed, { ...describeOptions(), signal: s }),
    );
    expect(embed).not.toHaveBeenCalled();
    await withBackfillLock(connection, signal(), (store, s) =>
      runBackfill(store, embed, { ...describeOptions(), signal: s, all: true }),
    );
    expect(embed).toHaveBeenCalledTimes(2);
  });

  it('claims queued documents through the pg query result', async () => {
    const repo = new DocumentsRepository(drizzle(pool, { schema }));
    try {
      const claimed = await repo.claimQueued(1);
      expect(claimed).toHaveLength(1);
      expect(claimed[0]).toMatchObject({
        id: documentId,
        status: 'processing',
        processingToken: expect.any(String),
      });
      await expect(repo.claimQueued(1)).resolves.toEqual([]);
    } finally {
      await pool.query(
        "UPDATE documents SET status = 'queued', processing_token = NULL WHERE id = $1",
        [documentId],
      );
    }
  });

  it('allows only one runner and releases ownership after an exception', async () => {
    await expect(
      withBackfillLock(connection, signal(), async () => {
        const competing = jest.fn();
        expect(
          await withBackfillLock(connection, signal(), competing),
        ).toBeNull();
        expect(competing).not.toHaveBeenCalled();
        throw new Error('simulated outage');
      }),
    ).rejects.toThrow('simulated outage');
    expect(
      await withBackfillLock(connection, signal(), async () => 'recovered'),
    ).toBe('recovered');
  });

  it('does not overwrite concurrent embeddings or changed input, and tolerates deletion', async () => {
    await withBackfillLock(connection, signal(), async (store) => {
      const batch = await store.readBatch(null, ids[3], 4, false);
      const otherVector = vector();
      otherVector[1] = 0.5;
      await pool.query(
        'UPDATE document_chunks SET embedding = $1::vector WHERE id = $2',
        [JSON.stringify(otherVector), ids[0]],
      );
      await pool.query(
        "UPDATE document_chunks SET content = 'changed during request' WHERE id = $1",
        [ids[1]],
      );
      await pool.query('DELETE FROM document_chunks WHERE id = $1', [ids[2]]);
      expect(await store.saveBatch(batch, batch.map(vector), false)).toBe(1);
      const { rows: [existing] } = await pool.query<{ embedding: string }>(
        'SELECT embedding::text AS embedding FROM document_chunks WHERE id = $1',
        [ids[0]],
      );
      expect(JSON.parse(existing.embedding)[1]).toBe(0.5);
    });
  });

  it('skips stale results when the document title changes', async () => {
    await withBackfillLock(connection, signal(), async (store) => {
      const batch = await store.readBatch(null, ids[3], 4, false);
      await pool.query("UPDATE documents SET title = 'changed title' WHERE id = $1", [
        documentId,
      ]);
      expect(await store.saveBatch(batch, batch.map(vector), false)).toBe(0);
    });
    await pool.query("UPDATE documents SET title = 'test document' WHERE id = $1", [
      documentId,
    ]);
  });

  it('rolls back all writes in a batch when one vector is invalid', async () => {
    await withBackfillLock(connection, signal(), async (store) => {
      const batch = await store.readBatch(null, ids[3], 2, false);
      await expect(
        store.saveBatch(batch, [vector(), [1]], false),
      ).rejects.toThrow();
      const { rows: [row] } = await pool.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM document_chunks WHERE embedding IS NOT NULL',
      );
      expect(row.count).toBe(0);
    });
  });

  it('aborts an in-flight operation when its reserved session loses the lock', async () => {
    await withBackfillLock(
      connection,
      signal(),
      async (_store, lockedSignal) => {
        const { rows: sessions } = await pool.query<{ pid: number }>(
          `SELECT a.pid FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
           WHERE a.datname = $1 AND l.locktype = 'advisory' AND l.granted`,
          [database],
        );
        expect(sessions).toHaveLength(1);
        const aborted = new Promise<void>((resolve) =>
          lockedSignal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
        await pool.query('SELECT pg_terminate_backend($1)', [sessions[0].pid]);
        await aborted;
        expect(lockedSignal.aborted).toBe(true);
        await expect(_store.upperBound()).rejects.toThrow('session closed');
      },
    );
  });

  it('runs the production CLI using the same lock and batch processor', async () => {
    const server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (part: string) => {
        body += part;
      });
      request.on('end', () => {
        const payload = JSON.parse(body) as { input: string[] };
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            data: payload.input.map((_, index) => ({
              index,
              embedding: vector(),
            })),
          }),
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const address = server.address() as { port: number };
      const execute = () =>
        promisify(execFile)('bun', ['dist/backfill-chunk-embeddings.js'], {
          timeout: 15000,
          env: {
            ...process.env,
            DB_HOST: connection.host,
            DB_PORT: String(connection.port),
            DB_NAME: database,
            DB_USER: connection.user,
            DB_PASSWORD: connection.password,
            DB_SSL: 'false',
            LETSUR_AI_GATEWAY_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
            LETSUR_AI_GATEWAY_API_KEY: 'test-only',
            EMBEDDING_BACKFILL_BATCH_SIZE: '2',
          },
        });
      const result = await execute();
      expect(result.stdout).toContain('Backfill complete');
      const { rows: [row] } = await pool.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM document_chunks WHERE embedding IS NOT NULL',
      );
      expect(row.count).toBe(4);
      await withBackfillLock(connection, signal(), async () => {
        await expect(execute()).rejects.toMatchObject({ code: 1 });
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('keeps HTTP responsive while the explicitly started worker is blocked', async () => {
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const run = jest.fn(async () => {
      await blocked;
      return { selected: 0, saved: 0, failed: 0 };
    });
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        EmbeddingBackfillModule,
      ],
    })
      .overrideProvider(EmbeddingBackfillService)
      .useValue({ isEnabled: () => true, run })
      .compile();
    const app = module.createNestApplication(new FastifyAdapter());
    await app.listen(0, '127.0.0.1');
    expect(run).not.toHaveBeenCalled();
    app.get(EmbeddingBackfillWorker).start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(run).toHaveBeenCalledTimes(1);
    const response = await fetch(`${await app.getUrl()}/missing-route`);
    expect(response.status).toBe(404);
    finish();
    await app.close();
  });
});
