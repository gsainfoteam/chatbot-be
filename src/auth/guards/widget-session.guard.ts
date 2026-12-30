import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  Inject,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, gt, sql } from 'drizzle-orm';
import { DB_CONNECTION, type Database, sessions, widgetKeys } from '../../db';
import type { SessionPayload } from '../decorators/current-session.decorator';
import {
  WIDGET_SESSION_EXPIRY_HEADER,
  WIDGET_SESSION_SECONDS,
} from '../../widget-auth/widget-session.constants';

type WidgetClaims = SessionPayload & { channel?: string; exp?: number };

@Injectable()
export class WidgetSessionGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    @Inject(DB_CONNECTION) private readonly db: Database,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<
      FastifyRequest & { session: SessionPayload }
    >();
    const token = /^Bearer ([^\s]+)$/.exec(
      request.headers.authorization ?? '',
    )?.[1];
    if (!token) throw new UnauthorizedException('No session token provided');

    let claims: WidgetClaims;
    try {
      claims = await this.jwtService.verifyAsync<WidgetClaims>(token);
    } catch {
      throw new UnauthorizedException('Invalid session token');
    }

    // Previously issued tokens have no channel and a fixed JWT expiration.
    // Honour both original deadlines without turning them into sliding tokens.
    const legacy =
      claims.channel === undefined && typeof claims.exp === 'number';
    if (
      (!legacy && claims.channel !== 'widget') ||
      !claims.sessionId ||
      !claims.widgetKeyId
    ) {
      throw new UnauthorizedException('Invalid widget session');
    }

    // Check and renew atomically. Concurrent requests must never shorten the
    // deadline or resurrect an expired session. Our timestamp columns store UTC.
    const now = new Date(Date.now());
    const deadline = new Date(now.getTime() + WIDGET_SESSION_SECONDS * 1000);
    const [session] = await this.db
      .update(sessions)
      .set({
        expiresAt: legacy
          ? sessions.expiresAt
          : sql`greatest(${sessions.expiresAt}, ${deadline.toISOString()}::timestamp)`,
      })
      .from(widgetKeys)
      .where(
        and(
          eq(sessions.id, claims.sessionId),
          eq(sessions.widgetKeyId, claims.widgetKeyId),
          eq(sessions.sessionToken, token),
          eq(sessions.channel, 'widget'),
          gt(sessions.expiresAt, now),
          eq(widgetKeys.id, sessions.widgetKeyId),
          eq(widgetKeys.status, 'ACTIVE'),
        ),
      )
      .returning({
        sessionId: sessions.id,
        widgetKeyId: sessions.widgetKeyId,
        expiresAt: sessions.expiresAt,
      });
    if (!session) throw new UnauthorizedException('Invalid or expired session');

    request.session = {
      sessionId: session.sessionId,
      widgetKeyId: session.widgetKeyId,
    };
    // Fastify's hijacked SSE responses bypass reply.header().
    const expiresAt = Math.min(
      session.expiresAt.getTime(),
      (claims.exp ?? Infinity) * 1000,
    );
    http
      .getResponse<FastifyReply>()
      .raw.setHeader(
        WIDGET_SESSION_EXPIRY_HEADER,
        new Date(expiresAt).toISOString(),
      );
    return true;
  }
}
