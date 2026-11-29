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
