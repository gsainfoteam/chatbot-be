import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import postgres from 'postgres';
import { NoticeIngestionLock } from './notice-ingestion-lock.service';

jest.mock('postgres', () => ({ __esModule: true, default: jest.fn() }));

function fixture(acquired = true) {
  const session = Object.assign(jest.fn().mockResolvedValue([{ acquired }]), {
    release: jest.fn(),
  });
  const client = {
    reserve: jest.fn().mockResolvedValue(session),
    end: jest.fn().mockResolvedValue(undefined),
  };
  let disconnect!: () => void;
  jest.mocked(postgres).mockImplementation(((options: {
    onclose: () => void;
  }) => {
    disconnect = options.onclose;
    return client;
  }) as never);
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
    session,
    client,
    disconnect: () => disconnect(),
  };
}

describe('NoticeIngestionLock', () => {
  afterEach(() => jest.clearAllMocks());

  it('releases the reserved lock and connection after success', async () => {
    const f = fixture();
    await expect(
      f.lock.run(new AbortController().signal, async () => 42),
    ).resolves.toBe(42);
    expect(f.session.mock.calls[0][0].join('')).toContain(
      'pg_try_advisory_lock',
    );
    expect(f.session.mock.calls[1][0].join('')).toContain('pg_advisory_unlock');
    expect(f.session.release).toHaveBeenCalledTimes(1);
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });

  it('does not run ingestion or unlock another session when the lock is busy', async () => {
    const f = fixture(false);
    const operation = jest.fn();
    await expect(
      f.lock.run(new AbortController().signal, operation),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(operation).not.toHaveBeenCalled();
    expect(f.session).toHaveBeenCalledTimes(1);
    expect(f.session.release).toHaveBeenCalledTimes(1);
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });

  it('releases the lock after ingestion fails', async () => {
    const f = fixture();
    await expect(
      f.lock.run(new AbortController().signal, async () => {
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    expect(f.session).toHaveBeenCalledTimes(2);
    expect(f.session.release).toHaveBeenCalledTimes(1);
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
    expect(f.session).toHaveBeenCalledTimes(1);
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });

  it('closes the client if reserving a session fails', async () => {
    const f = fixture();
    f.client.reserve.mockRejectedValueOnce(new Error('DB unavailable'));
    await expect(
      f.lock.run(new AbortController().signal, jest.fn()),
    ).rejects.toThrow('DB unavailable');
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });

  it('closes the connection even when unlocking fails', async () => {
    const f = fixture();
    f.session
      .mockResolvedValueOnce([{ acquired: true }])
      .mockRejectedValueOnce(new Error('unlock failed'));
    await expect(
      f.lock.run(new AbortController().signal, async () => 42),
    ).rejects.toThrow('unlock failed');
    expect(f.session.release).toHaveBeenCalledTimes(1);
    expect(f.client.end).toHaveBeenCalledTimes(1);
  });
});
