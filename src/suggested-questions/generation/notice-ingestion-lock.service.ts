import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { buildDatabaseSslOptions } from '../../db/ssl-options';

// Shared by manual runs and cron on all replicas; distinct from other workers.
const LOCK_NAMESPACE = 1128352846;
const LOCK_KEY = 1937074033;

@Injectable()
export class NoticeIngestionLock {
  constructor(private readonly config: ConfigService) {}

  async run<T>(
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const disconnected = new AbortController();
    const combined = AbortSignal.any([signal, disconnected.signal]);
    const ssl = this.config.get<boolean | string>('DB_SSL');
    // A dedicated session holds the lock without a long-running transaction.
    const client = new Client({
      host: this.config.getOrThrow<string>('DB_HOST'),
      port: Number(this.config.getOrThrow('DB_PORT')),
      database: this.config.getOrThrow<string>('DB_NAME'),
      user: this.config.getOrThrow<string>('DB_USER'),
      password: this.config.getOrThrow<string>('DB_PASSWORD'),
      ssl: buildDatabaseSslOptions(ssl === true || ssl === 'true'),
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 60_000,
    });
    // Losing the session loses the lock, so cancel any in-flight API call.
    const onDisconnect = () =>
      disconnected.abort(new Error('Notice ingestion lock session closed'));
    client.on('error', onDisconnect);
    client.once('end', onDisconnect);

    const lockParameters = [LOCK_NAMESPACE, LOCK_KEY];
    let locked = false;
    try {
      combined.throwIfAborted();
      await client.connect();
      combined.throwIfAborted();
      const {
        rows: [row],
      } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1, $2) AS acquired',
        lockParameters,
      );
      locked = row.acquired;
      combined.throwIfAborted();
      if (!locked) {
        throw new ConflictException('추천 질문 생성이 이미 진행 중입니다.');
      }
      const result = await operation(combined);
      combined.throwIfAborted();
      return result;
    } finally {
      try {
        if (locked && !disconnected.signal.aborted) {
          await client.query('SELECT pg_advisory_unlock($1, $2)', lockParameters);
        }
      } finally {
        client.removeListener('end', onDisconnect);
        await client.end();
      }
    }
  }
}
