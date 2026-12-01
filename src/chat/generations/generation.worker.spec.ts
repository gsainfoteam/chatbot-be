import { Logger } from '@nestjs/common';
import { GenerationWorker } from './generation.worker';
import type { GenerationRepository } from './generation.repository';
import type { ChatOrchestrationService } from '../services/chat-orchestration.service';
import type { ChatStreamTransport } from '../services/chat-stream.transport';
import type { PlatformChatService } from '../../platform-chat/platform-chat.service';
import type { ChatService } from '../services/chat.service';
import type { UnansweredQuestionsRepository } from '../../unanswered-questions/unanswered-questions.repository';

describe('generation shutdown drain', () => {
  afterEach(() => jest.useRealTimers());
  it('bounds a hung database poll and never claims work when it later resumes', async () => {
    jest.useFakeTimers();
    let release!: () => void;
    const repository = {
      maintain: jest.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      ),
      claim: jest.fn(),
    };
    const worker = new GenerationWorker(
      repository as unknown as GenerationRepository,
      {} as ChatOrchestrationService,
      {} as ChatStreamTransport,
      {} as PlatformChatService,
      {} as ChatService,
      {} as UnansweredQuestionsRepository,
    );
    worker.onApplicationBootstrap();
    let stopped = false;
    const shutdown = worker.beforeApplicationShutdown().then(() => {
      stopped = true;
    });
    await jest.advanceTimersByTimeAsync(309999);
    expect(stopped).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await shutdown;
    expect(stopped).toBe(true);
    release();
    await Promise.resolve();
    expect(repository.claim).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});

it.each(['completed', 'failed'] as const)(
  'logs the final repository outcome when completion returns %s',
  async (status) => {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    try {
      const repository = {
        publish: jest.fn().mockResolvedValue(true),
        complete: jest.fn().mockResolvedValue({
          status,
          ...(status === 'failed'
            ? { error: { code: 'GENERATION_TIMEOUT' } }
            : {}),
        }),
        fail: jest.fn(),
      };
      const worker = new GenerationWorker(
        repository as unknown as GenerationRepository,
        {} as ChatOrchestrationService,
        {} as ChatStreamTransport,
        {
          generate: jest
            .fn()
            .mockResolvedValue({ resources: [], sources: [], model: 'test' }),
        } as unknown as PlatformChatService,
        {
          getMessagesForContext: jest.fn().mockResolvedValue([]),
        } as unknown as ChatService,
        {} as UnansweredQuestionsRepository,
      );
      await worker['run']({
        row: {
          id: 'job',
          sessionId: 'session',
          deadline: new Date(Date.now() + 60000),
        },
        work: {
          question: 'question',
          images: [{ id: 'image' }],
          historyBefore: new Date().toISOString(),
        },
        widgetKeyId: 'widget',
      } as NonNullable<Awaited<ReturnType<GenerationRepository['claim']>>>);
      const timing = log.mock.calls
        .map(([message]) => JSON.parse(String(message)))
        .find((record) => record.event === 'generation-timing');
      expect(timing.status).toBe(status);
      expect(timing.failureCode).toBe(
        status === 'failed' ? 'GENERATION_TIMEOUT' : undefined,
      );
      expect(repository.fail).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  },
);
