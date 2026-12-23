import { Client, type ClientConfig } from 'pg';

type SessionLockResult<T> =
  | { acquired: false }
  | { acquired: true; value: T };

/** Hold a session advisory lock without keeping a transaction open. */
export async function withSessionAdvisoryLock<T>(
  options: ClientConfig,
  lock: { namespace: number; key: number; disconnectMessage: string },
  signal: AbortSignal,
  operation: (client: Client, signal: AbortSignal) => Promise<T>,
): Promise<SessionLockResult<T>> {
  const disconnected = new AbortController();
  const combined = AbortSignal.any([signal, disconnected.signal]);
  const client = new Client({
    ...options,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 60_000,
  });
  const onDisconnect = () =>
    disconnected.abort(new Error(lock.disconnectMessage));
  client.on('error', onDisconnect);
  client.once('end', onDisconnect);

  const lockParameters = [lock.namespace, lock.key];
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
    if (!locked) return { acquired: false };
    return { acquired: true, value: await operation(client, combined) };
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
