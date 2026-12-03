import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import postgres from 'postgres';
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
    const client = postgres({
      host: this.config.getOrThrow<string>('DB_HOST'),
      port: Number(this.config.getOrThrow('DB_PORT')),
      database: this.config.getOrThrow<string>('DB_NAME'),
      username: this.config.getOrThrow<string>('DB_USER'),
      password: this.config.getOrThrow<string>('DB_PASSWORD'),
      ssl: buildDatabaseSslOptions(ssl === true || ssl === 'true'),
      max: 1,
      connect_timeout: 10,
      idle_timeout: 0,
      max_lifetime: null,
      connection: { statement_timeout: 15000 },
      // Losing the session loses the lock, so cancel any in-flight API call.
      onclose: () =>
        disconnected.abort(new Error('Notice ingestion lock session closed')),
    });
    let session: postgres.ReservedSql | undefined;
    let locked = false;
    try {
      combined.throwIfAborted();
      session = await client.reserve();
      combined.throwIfAborted();
      const [row] = await session<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_lock(${LOCK_NAMESPACE}, ${LOCK_KEY}) AS acquired
      `;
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
        if (locked && session && !disconnected.signal.aborted) {
          await session`SELECT pg_advisory_unlock(${LOCK_NAMESPACE}, ${LOCK_KEY})`;
        }
      } finally {
        session?.release();
        await client.end({ timeout: 5 });
      }
    }
  }
}
