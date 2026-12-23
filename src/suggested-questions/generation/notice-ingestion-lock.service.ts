import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { buildDatabaseSslOptions } from '../../db/ssl-options';
import { withSessionAdvisoryLock } from '../../db/session-advisory-lock';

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
    const ssl = this.config.get<boolean | string>('DB_SSL');
    const result = await withSessionAdvisoryLock(
      {
        host: this.config.getOrThrow<string>('DB_HOST'),
        port: Number(this.config.getOrThrow('DB_PORT')),
        database: this.config.getOrThrow<string>('DB_NAME'),
        user: this.config.getOrThrow<string>('DB_USER'),
        password: this.config.getOrThrow<string>('DB_PASSWORD'),
        ssl: buildDatabaseSslOptions(ssl === true || ssl === 'true'),
      },
      {
        namespace: LOCK_NAMESPACE,
        key: LOCK_KEY,
        disconnectMessage: 'Notice ingestion lock session closed',
      },
      signal,
      async (_client, lockedSignal) => {
        const value = await operation(lockedSignal);
        lockedSignal.throwIfAborted();
        return value;
      },
    );
    if (!result.acquired) {
      throw new ConflictException('추천 질문 생성이 이미 진행 중입니다.');
    }
    return result.value;
  }
}
