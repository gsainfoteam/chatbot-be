import { type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { drizzle } from 'drizzle-orm/pg-proxy';
import type { Database } from '../../db';
import { WidgetSessionGuard } from './widget-session.guard';

describe('WidgetSessionGuard', () => {
  const jwt = new JwtService({ secret: 'widget-guard-test' });
  const ids = { sessionId: 'session', widgetKeyId: 'key' };
  const now = Date.parse('2026-12-30T02:00:00Z');
  const query = jest.fn();
  const guard = new WidgetSessionGuard(
    jwt,
    drizzle(query) as unknown as Database,
  );
  const setHeader = jest.fn();
  const authorize = async (token: string) => {
    const request = { headers: { authorization: 'Bearer ' + token } };
    await guard.canActivate({
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => ({ raw: { setHeader } }),
      }),
    } as unknown as ExecutionContext);
    return request;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Date, 'now').mockReturnValue(now);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renews at activity time even after the first 24 hours and returns the stored deadline', async () => {
    const token = jwt.sign({ ...ids, channel: 'widget' });
    const later = now + 25 * 3600000;
    jest.spyOn(Date, 'now').mockReturnValue(later);
    const deadline = new Date(later + 86400000).toISOString();
    // Another request could have advanced the stored deadline further.
    const stored = new Date(later + 86400050);
    query.mockResolvedValueOnce({
      rows: [
        [ids.sessionId, ids.widgetKeyId, stored.toISOString().slice(0, -1)],
      ],
    });
    await expect(authorize(token)).resolves.toMatchObject({ session: ids });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual(
      expect.arrayContaining([deadline, token, 'widget', 'ACTIVE']),
    );
    expect(setHeader).toHaveBeenCalledWith(
      'X-Widget-Session-Expires-At',
      stored.toISOString(),
    );
  });

  it('does not recreate a missing, revoked or expired session', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(
      authorize(jwt.sign({ ...ids, channel: 'widget' })),
    ).rejects.toThrow(UnauthorizedException);
    expect(setHeader).not.toHaveBeenCalled();
  });

  it('honours the fixed expiration of a legacy widget token', async () => {
    const token = jwt.sign(ids, { expiresIn: 60 });
    query.mockResolvedValueOnce({
      rows: [[ids.sessionId, ids.widgetKeyId, '2026-12-30T02:30:00']],
    });
    await authorize(token);
    expect(setHeader).toHaveBeenCalledWith(
      'X-Widget-Session-Expires-At',
      new Date(now + 60000).toISOString(),
    );
    jest.spyOn(Date, 'now').mockReturnValue(now + 60000);
    await expect(authorize(token)).rejects.toThrow(UnauthorizedException);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid signatures and other channels before attempting renewal', async () => {
    for (const token of [
      'invalid',
      jwt.sign({ ...ids, channel: 'platform' }),
      jwt.sign({ uuid: 'admin' }),
    ]) {
      await expect(authorize(token)).rejects.toThrow(UnauthorizedException);
    }
    expect(query).not.toHaveBeenCalled();
    expect(setHeader).not.toHaveBeenCalled();
  });
});
