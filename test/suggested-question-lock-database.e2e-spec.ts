import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NoticeIngestionLock } from '../src/suggested-questions/generation/notice-ingestion-lock.service';

// Use a dedicated test database; this test only acquires session advisory locks.
const url = process.env.SUGGESTED_QUESTIONS_TEST_DATABASE_URL;
const describeDatabase = url ? describe : describe.skip;

describeDatabase('Suggested question ingestion PostgreSQL lock', () => {
  let first: NoticeIngestionLock;
  let second: NoticeIngestionLock;

  beforeAll(() => {
    const connection = new URL(url!);
    const database = connection.pathname.slice(1);
    if (!database.endsWith('_test'))
      throw new Error('Use a dedicated database ending in _test');
    const config = new ConfigService({
      DB_HOST: connection.hostname,
      DB_PORT: Number(connection.port || 5432),
      DB_USER: decodeURIComponent(connection.username),
      DB_PASSWORD: decodeURIComponent(connection.password),
      DB_NAME: database,
      DB_SSL: false,
    });
    first = new NoticeIngestionLock(config);
    second = new NoticeIngestionLock(config);
  });

  it('excludes another replica and lets it run after the first completes', async () => {
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = first.run(new AbortController().signal, async () => {
      started();
      await held;
      return 1;
    });
    // Also surface connection failures instead of hanging on the barrier.
    await Promise.race([ready, running]);
    const operation = jest.fn(async () => 2);
    try {
      await expect(
        second.run(new AbortController().signal, operation),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(operation).not.toHaveBeenCalled();
    } finally {
      release();
      await running;
    }
    await expect(
      second.run(new AbortController().signal, operation),
    ).resolves.toBe(2);
  });

  it('releases ownership when generation throws', async () => {
    await expect(
      first.run(new AbortController().signal, async () => {
        throw new Error('generation failed');
      }),
    ).rejects.toThrow('generation failed');
    await expect(
      second.run(new AbortController().signal, async () => 3),
    ).resolves.toBe(3);
  });
});
