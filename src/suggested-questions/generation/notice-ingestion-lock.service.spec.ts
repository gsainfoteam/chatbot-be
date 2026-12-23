import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';
import { Client } from 'pg';
import { NoticeIngestionLock } from './notice-ingestion-lock.service';

jest.mock('pg', () => ({ Client: jest.fn() }));

function fixture(acquired = true) {
  const client = Object.assign(new EventEmitter(), {
    query: jest.fn().mockResolvedValue({ rows: [{ acquired }] }),
    connect: jest.fn().mockResolvedValue(undefined),
    end: jest.fn().mockResolvedValue(undefined),
  });
  jest.mocked(Client).mockImplementation(() => client as unknown as Client);
  const config = new ConfigService({
    DB_HOST: 'localhost',
    DB_PORT: 5432,
    DB_NAME: 'test',
    DB_USER: 'test',
    DB_PASSWORD: 'test',
    DB_SSL: false,
  });
  return {
    lock: new NoticeIngestionLock(config),
    client,
    disconnect: () => client.emit('error', new Error('connection lost')),
  };
}

describe('NoticeIngestionLock', () => {
  afterEach(() => jest.clearAllMocks());

  it('releases the session advisory lock and connection after success', async () => {
    const f = fixture();
    await expect(
      f.lock.run(new AbortController().signal, async () => 42),
    ).resolves.toBe(42);
    expect(f.client.query.mock.calls[0][0]).toContain(
      'pg_try_advisory_lock',
    );
    expect(f.client.query.mock.calls[1][0]).toContain('pg_advisory_unlock');
    expect(f.client.connect).toHaveBeenCalledTimes(1);
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });

  it('does not run ingestion or unlock another session when the lock is busy', async () => {
    const f = fixture(false);
    const operation = jest.fn();
    await expect(
      f.lock.run(new AbortController().signal, operation),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(operation).not.toHaveBeenCalled();
    expect(f.client.query).toHaveBeenCalledTimes(1);
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });

  it('releases the lock after ingestion fails', async () => {
    const f = fixture();
    await expect(
      f.lock.run(new AbortController().signal, async () => {
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    expect(f.client.query).toHaveBeenCalledTimes(2);
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });

  it('aborts ingestion when its lock connection is lost', async () => {
    const f = fixture();
    await expect(
      f.lock.run(new AbortController().signal, async (signal) => {
        expect(signal.aborted).toBe(false);
        f.disconnect();
        expect(signal.aborted).toBe(true);
        return 42;
      }),
    ).rejects.toThrow('lock session closed');
    expect(f.client.query).toHaveBeenCalledTimes(1);
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });

  it('closes the client if connecting fails', async () => {
    const f = fixture();
    f.client.connect.mockRejectedValueOnce(new Error('DB unavailable'));
    await expect(
      f.lock.run(new AbortController().signal, jest.fn()),
    ).rejects.toThrow('DB unavailable');
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });

  it('closes the connection even when unlocking fails', async () => {
    const f = fixture();
    f.client.query
      .mockResolvedValueOnce({ rows: [{ acquired: true }] })
      .mockRejectedValueOnce(new Error('unlock failed'));
    await expect(
      f.lock.run(new AbortController().signal, async () => 42),
    ).rejects.toThrow('unlock failed');
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });
});
