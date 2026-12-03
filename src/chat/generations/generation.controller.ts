import { GenerationSnapshotDto } from './generation.dto';
import {
  Controller,
  Get,
  Post,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  Res,
  UseGuards,
  HttpException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiHeader,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CurrentSession,
  type SessionPayload,
} from '../../auth/decorators/current-session.decorator';
import { WidgetSessionGuard } from '../../auth/guards/widget-session.guard';
import { readImageRequest } from '../../platform-chat/platform-input';
import {
  PlatformImageService,
  type NormalizedPlatformImage,
} from '../../platform-chat/platform-image.service';
import { PlatformAdmission } from '../../platform-chat/platform-admission';
import { ChatStreamTransport } from '../services/chat-stream.transport';
import {
  GenerationRepository,
  generationHttpError,
} from './generation.repository';
import { GenerationWorker } from './generation.worker';
import { eventCursor, parseGenerationInput } from './generation-input';
import { terminal } from './generation.types';

@ApiTags('Widget Generations')
@ApiResponse({ status: 400, description: '잘못된 입력 또는 이벤트 커서' })
@ApiResponse({ status: 401, description: '유효한 동일 위젯 세션 토큰 필요' })
@ApiResponse({ status: 404, description: '현재 세션에 속하는 작업 없음' })
@ApiResponse({
  status: 410,
  description: 'GENERATION_EXPIRED: 복구 기간 만료, 메시지 ID로 기존 기록 확인',
})
@ApiResponse({
  status: 429,
  description: 'Retry-After 헤더만큼 대기 후 같은 요청 ID/이벤트 커서로 재시도',
})
@ApiBearerAuth('widgetSessionAuth')
@UseGuards(WidgetSessionGuard)
@Controller('api/v1/widget/generations')
export class GenerationController {
  private readonly uploads = new PlatformAdmission(4);
  private readonly subscriptions = new Map<string, number>();
  constructor(
    private readonly repository: GenerationRepository,
    private readonly images: PlatformImageService,
    private readonly worker: GenerationWorker,
    private readonly transport: ChatStreamTransport,
  ) {}

  @Post()
  @ApiOperation({
    summary: '접속 수명과 독립적인 질문/재생성 접수',
    description:
      'clientRequestId로 멱등 접수. 이미지 작업은 검증·공유 저장 완료 후 응답합니다. 재연결 시에는 이미지가 필요 없습니다.',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['clientRequestId', 'kind'],
            oneOf: [
              {
                properties: { kind: { enum: ['chat'] } },
                not: { required: ['originalAnswerMessageId'] },
              },
              {
                properties: { kind: { enum: ['regenerate'] } },
                required: ['originalAnswerMessageId'],
              },
            ],
            properties: {
              clientRequestId: { type: 'string', format: 'uuid' },
              conversationId: {
                type: 'string',
                format: 'uuid',
                description:
                  '대화창별 고정 UUID. 생략 시 기존 위젯 context. 인증 세션 안에서만 유효합니다.',
              },
              kind: { type: 'string', enum: ['chat', 'regenerate'] },
              question: { type: 'string', maxLength: 4000 },
              originalAnswerMessageId: { type: 'string', format: 'uuid' },
              images: {
                type: 'array',
                maxItems: 3,
                items: {
                  type: 'object',
                  required: ['id'],
                  properties: { id: { type: 'string', format: 'uuid' } },
                },
              },
            },
          },
        },
        'multipart/form-data': {
          schema: {
            type: 'object',
            required: ['payload'],
            properties: {
              payload: {
                type: 'string',
                description:
                  'JSON {clientRequestId,conversationId?,kind,question?,originalAnswerMessageId?,images:[{id}]}. 각 첨부는 image_<UUID> 파일 필드로 전송합니다.',
              },
            },
            additionalProperties: { type: 'string', format: 'binary' },
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 202,
    description: '신규 작업 스냅샷',
    type: GenerationSnapshotDto,
  })
  @ApiResponse({
    status: 200,
    description: '이미 접수한 작업 스냅샷',
    type: GenerationSnapshotDto,
  })
  @ApiResponse({ status: 409, description: 'IDEMPOTENCY_CONFLICT' })
  async create(
    @CurrentSession() session: SessionPayload,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    // Upload resource limits are separate from generation admission, so overlapping
    // retries with the same request ID can reach the database uniqueness check.
    let release: (() => void) | undefined;
    try {
      if (req.isMultipart?.())
        release = this.uploads.acquire(randomUUID(), req.ip);
      const { payload, files } = await readImageRequest(req);
      const input = parseGenerationInput(payload, files, session.sessionId);
      const duplicate = await this.repository.duplicate(
        session.sessionId,
        input,
      );
      if (duplicate)
        return reply.code(200).send(this.repository.snapshot(duplicate));
      if (this.worker.isDraining)
        throw generationHttpError(
          503,
          'SERVER_DRAINING',
          '서버가 종료 중입니다. 같은 요청 ID로 다시 시도해 주세요.',
        );
      const normalized: NormalizedPlatformImage[] = [];
      try {
        for (const file of files)
          normalized.push(
            await this.images.normalize({ ...file, id: file.id.toLowerCase() }),
          );
      } finally {
        files.length = 0;
      }
      const result = await this.repository.accept(session, input, normalized);
      this.worker.wake();
      return reply
        .code(result.created ? 202 : 200)
        .send(this.repository.snapshot(result.row));
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 429) {
        const body = error.getResponse() as { retryAfterSeconds?: number };
        reply.header('Retry-After', String(body.retryAfterSeconds ?? 1));
      }
      throw error;
    } finally {
      release?.();
    }
  }
  @Get('by-request/:clientRequestId')
  @ApiOperation({ summary: '접수 응답을 잃은 요청 복구' })
  @ApiResponse({ status: 200, type: GenerationSnapshotDto })
  async byRequest(
    @CurrentSession() session: SessionPayload,
    @Param('clientRequestId', ParseUUIDPipe) id: string,
  ) {
    return this.repository.snapshot(
      await this.repository.get(session.sessionId, id, true),
    );
  }
  @Get(':generationId')
  @ApiOperation({ summary: '한 이벤트 시점의 누적 답변·출처·상태 조회' })
  @ApiResponse({ status: 200, type: GenerationSnapshotDto })
  async get(
    @CurrentSession() session: SessionPayload,
    @Param('generationId', ParseUUIDPipe) id: string,
  ) {
    return this.repository.snapshot(
      await this.repository.get(session.sessionId, id),
    );
  }
  @Post(':generationId/cancel')
  @ApiOperation({ summary: '멱등적인 명시적 생성 중지' })
  @ApiResponse({ status: 200, type: GenerationSnapshotDto })
  async cancel(
    @CurrentSession() session: SessionPayload,
    @Param('generationId', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    reply.code(200);
    return this.repository.snapshot(
      await this.repository.cancel(session.sessionId, id),
    );
  }
  @Get(':generationId/events')
  @ApiOperation({
    summary: '저장된 이벤트 재생 및 실시간 SSE 구독',
    description:
      'id는 작업 내 단조 증가 정수. after 또는 Last-Event-ID보다 큰 이벤트만 전송합니다. EOF는 완료 신호가 아닙니다.',
  })
  @ApiQuery({ name: 'after', required: false, type: Number })
  @ApiHeader({
    name: 'Last-Event-ID',
    required: false,
    description: 'after와 함께 전송하면 같은 정수여야 합니다.',
  })
  @ApiResponse({
    status: 200,
    content: {
      'text/event-stream': {
        schema: { type: 'string' },
        example:
          'id: 3\nevent: content\ndata: {"generationId":"UUID","delta":"안내입니다."}\n\n',
      },
    },
  })
  @ApiResponse({ status: 410, description: 'EVENTS_EXPIRED (SSE 시작 전)' })
  async events(
    @CurrentSession() session: SessionPayload,
    @Param('generationId', ParseUUIDPipe) id: string,
    @Query('after') after: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    let cursor = eventCursor(after, req.headers['last-event-id']);
    const count = this.subscriptions.get(session.sessionId) ?? 0;
    if (
      count >= 4 ||
      [...this.subscriptions.values()].reduce((a, b) => a + b, 0) >= 128
    ) {
      reply.header('Retry-After', '1');
      throw generationHttpError(
        429,
        'SUBSCRIPTION_LIMIT',
        '연결 수가 많습니다. 잠시 후 다시 연결해 주세요.',
      );
    }
    // Reserve before the first await so concurrent opens cannot bypass the limit.
    this.subscriptions.set(session.sessionId, count + 1);
    const closed = new AbortController();
    // Keep the slot until in-flight replay settles, even after disconnect, so
    // reconnects cannot bypass the bound on concurrent database work.
    const close = () => closed.abort();
    reply.raw.once('close', close);
    let heartbeatAt = Date.now();
    try {
      let batch = await this.repository.replay(session.sessionId, id, cursor);
      if (closed.signal.aborted) return;
      this.transport.prepareSse(reply, req);
      // A false write means the bounded socket buffer is full. Disconnect this
      // subscriber immediately; it can replay durable events on a new connection.
      while (!closed.signal.aborted) {
        for (const event of batch.events) {
          if (
            !reply.raw.write(
              `id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`,
            )
          ) {
            reply.raw.destroy();
            return;
          }
          cursor = event.eventId;
        }
        if (terminal(batch.row.status) && cursor >= batch.row.lastEventId)
          return;
        if (Date.now() - heartbeatAt >= 15000) {
          if (!reply.raw.write(': heartbeat\n\n')) {
            reply.raw.destroy();
            return;
          }
          heartbeatAt = Date.now();
        }
        if (batch.events.length < 64)
          await delay(25, undefined, { signal: closed.signal });
        batch = await this.repository.replay(session.sessionId, id, cursor);
      }
    } catch (error) {
      if (!closed.signal.aborted) {
        // Once headers are sent, EOF asks the client to re-fetch the snapshot.
        // It must never masquerade as a successful completed event.
        if (!reply.raw.headersSent) throw error;
      }
    } finally {
      close();
      reply.raw.off('close', close);
      // Leave pre-SSE failures to Nest's HTTP exception handler (404/410/etc.).
      if (
        reply.raw.headersSent &&
        !reply.raw.writableEnded &&
        !reply.raw.destroyed
      )
        reply.raw.end();
      const remaining = (this.subscriptions.get(session.sessionId) ?? 1) - 1;
      if (remaining) this.subscriptions.set(session.sessionId, remaining);
      else this.subscriptions.delete(session.sessionId);
    }
  }
}
