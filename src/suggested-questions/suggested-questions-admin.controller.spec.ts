import {
  ExecutionContext,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AdminJwtGuard } from '../auth/guards/admin-jwt.guard';
import { SuggestedQuestionsAdminController } from './suggested-questions-admin.controller';
import { SuggestedQuestionsAdminService } from './suggested-questions-admin.service';
import { SuggestedQuestionsWorker } from './generation/suggested-questions.worker';
import { NoticeIngestionService } from './generation/notice-ingestion.service';
import { NoticeIngestionLock } from './generation/notice-ingestion-lock.service';

const PATH = '/api/v1/admin/suggested-questions/generate';
const RESULT = { pending: 3, processed: 2, saved: 2, skipped: 1, failed: 1 };

describe('Suggested questions manual generation HTTP API', () => {
  let app: NestFastifyApplication;
  let worker: SuggestedQuestionsWorker;
  const ingestion = {
    isEnabled: () => false,
    run: jest.fn(),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [SuggestedQuestionsAdminController],
      providers: [
        SuggestedQuestionsWorker,
        { provide: SuggestedQuestionsAdminService, useValue: {} },
        { provide: NoticeIngestionService, useValue: ingestion },
        {
          provide: NoticeIngestionLock,
          useValue: {
            run: (
              signal: AbortSignal,
              operation: (signal: AbortSignal) => Promise<unknown>,
            ) => operation(signal),
          },
        },
      ],
    })
      .overrideGuard(AdminJwtGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const request = context.switchToHttp().getRequest();
          const auth = request.headers.authorization;
          if (!auth) throw new UnauthorizedException();
          request.user = {
            role: auth === 'Bearer root' ? 'SUPER_ADMIN' : 'ADMIN',
          };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useLogger(false);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    worker = app.get(SuggestedQuestionsWorker);
  });

  beforeEach(() => ingestion.run.mockReset().mockResolvedValue(RESULT));
  afterAll(async () => app.close());

  const post = (authorization?: string) =>
    app.inject({
      method: 'POST',
      url: PATH,
      headers: authorization ? { authorization } : {},
    });

  it('requires authentication before generating anything', async () => {
    expect((await post()).statusCode).toBe(401);
    expect(ingestion.run).not.toHaveBeenCalled();
  });

  it('rejects ordinary administrators using the real SuperAdminGuard', async () => {
    expect((await post('Bearer admin')).statusCode).toBe(403);
    expect(ingestion.run).not.toHaveBeenCalled();
  });

  it('accepts an empty-body POST and returns completion counts even with cron disabled', async () => {
    const response = await post('Bearer root');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(RESULT);
    expect(ingestion.run).toHaveBeenCalledTimes(1);
    expect(ingestion.run).toHaveBeenCalledWith(expect.any(AbortSignal));
  });

  it('returns 409 for overlapping clicks without running ingestion twice', async () => {
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    ingestion.run.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(RESULT);
          started();
        }),
    );
    const first = post('Bearer root').then((response) => response);
    await ready;
    const second = await post('Bearer root');
    expect(second.statusCode).toBe(409);
    expect(ingestion.run).toHaveBeenCalledTimes(1);
    release();
    expect((await first).statusCode).toBe(200);
  });

  it('does not expose internal errors and permits retry after a failed run', async () => {
    ingestion.run.mockRejectedValueOnce(
      new Error('internal connection details'),
    );
    const response = await post('Bearer root');
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('internal connection details');
    expect((await post('Bearer root')).statusCode).toBe(200);
  });

  it('documents the response schema and authentication for the frontend', () => {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().addBearerAuth(undefined, 'bearerAuth').build(),
    );
    const endpoint = document.paths[PATH].post!;
    expect(endpoint.security).toContainEqual({ bearerAuth: [] });
    expect(endpoint.responses['200']).toMatchObject({
      content: {
        'application/json': {
          schema: {
            $ref: '#/components/schemas/GenerateSuggestedQuestionsResponseDto',
          },
        },
      },
    });
    expect(endpoint.responses['409']).toBeDefined();
  });

  it('returns 503 during shutdown', async () => {
    await worker.onModuleDestroy();
    expect((await post('Bearer root')).statusCode).toBe(503);
    expect(ingestion.run).not.toHaveBeenCalled();
  });
});
