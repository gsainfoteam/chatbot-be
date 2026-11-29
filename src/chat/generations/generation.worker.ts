import { MessageRole } from '../../common/dto/chat-message-input.dto';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { GenerationRepository } from './generation.repository';
import { ChatOrchestrationService } from '../services/chat-orchestration.service';
import { ChatStreamTransport } from '../services/chat-stream.transport';
import { PlatformChatService } from '../../platform-chat/platform-chat.service';
import { ChatService } from '../services/chat.service';
import { AnswerOutputFilter } from '../safety/answer-output';
import { selectPageImageResources } from '../services/page-image-sources';
import { isNoAnswerResponse } from '../prompts';
import { generationSources } from './generation-sources';
import type { AgentStep } from '../agent/agent.types';
import type { LlmUsage } from '../types/llm.types';
import type { TurnDiagnostics } from '../safety/turn-diagnostics';
import { UnansweredQuestionsRepository } from '../../unanswered-questions/unanswered-questions.repository';

@Injectable()
export class GenerationWorker
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(GenerationWorker.name);
  private readonly owner = randomUUID();
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<void>;
  private stopping = false;
  private readonly tasks = new Set<Promise<void>>();
  constructor(
    private readonly repository: GenerationRepository,
    private readonly orchestration: ChatOrchestrationService,
    private readonly transport: ChatStreamTransport,
    private readonly platform: PlatformChatService,
    private readonly chat: ChatService,
    private readonly unanswered: UnansweredQuestionsRepository,
  ) {}

  get isDraining() {
    return this.stopping;
  }

  onApplicationBootstrap() {
    this.timer = setInterval(() => this.wake(), 1000);
    this.timer.unref();
    this.wake();
  }
  wake() {
    if (this.stopping || this.ticking) return;
    this.ticking = this.tick()
      .catch(() => this.logger.error('Generation queue poll failed'))
      .finally(() => {
        this.ticking = undefined;
      });
  }
  private async tick() {
    await this.repository.maintain();
    // Bound simultaneous image/model workloads on each process.
    while (!this.stopping && this.tasks.size < 4) {
      const claimed = await this.repository.claim(this.owner);
      if (!claimed) break;
      const task = this.run(claimed).finally(() => {
        this.tasks.delete(task);
      });
      this.tasks.add(task);
    }
  }
  async beforeApplicationShutdown() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.ticking;
    // Heartbeats keep running during drain; the admission deadline bounds this wait.
    await Promise.allSettled([...this.tasks]);
  }
  private async run(
    claimed: NonNullable<Awaited<ReturnType<GenerationRepository['claim']>>>,
  ) {
    const { row, work, widgetKeyId } = claimed;
    const controller = new AbortController();
    const started = Date.now();
    const usage: LlmUsage = {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    };
    let abortCode = 'PROVIDER_ERROR';
    const timeout = setTimeout(
      () => {
        abortCode = 'GENERATION_TIMEOUT';
        controller.abort();
      },
      Math.max(0, row.deadline.getTime() - Date.now()),
    );
    let heartbeatBusy = false;
    const heartbeat = setInterval(() => {
      if (heartbeatBusy) return;
      heartbeatBusy = true;
      void this.repository
        .heartbeat(row.id, this.owner)
        .then((current) => {
          if (!current || current.status === 'cancelling') {
            abortCode = current ? 'CANCELLED' : 'SERVER_INTERRUPTED';
            controller.abort();
          }
        })
        .catch(() => {
          abortCode = 'SERVER_INTERRUPTED';
          controller.abort();
        })
        .finally(() => {
          heartbeatBusy = false;
        });
    }, 1000);
    let steps = Promise.resolve();
    let stepError: unknown;
    const publish = async (
      type: 'content' | 'step' | 'sources',
      value: Parameters<GenerationRepository['publish']>[3],
    ) => {
      controller.signal.throwIfAborted();
      if (!(await this.repository.publish(row.id, this.owner, type, value))) {
        controller.abort();
        throw new Error('Generation no longer publishable');
      }
    };
    const onStep = (step: AgentStep) => {
      // Tool callbacks are synchronous. Serialize their bounded progress events.
      steps = steps
        .then(() => publish('step', step))
        .catch((error) => {
          stepError = error;
          controller.abort();
        });
    };
    let firstTokenMs: number | undefined;
    let firstContentMs: number | undefined;
    let maxPersistenceMs = 0;
    const onContent = async (delta: string) => {
      firstContentMs ??= Date.now() - started;
      await steps;
      if (stepError)
        throw stepError instanceof Error
          ? stepError
          : new Error('Could not persist progress');
      // Flush immediately, split by UTF-8 bytes without tearing a codepoint.
      let part = '',
        bytes = 0;
      for (const char of delta) {
        const size = Buffer.byteLength(char);
        if (bytes + size > 2048) {
          const before = Date.now();
          await publish('content', part);
          maxPersistenceMs = Math.max(maxPersistenceMs, Date.now() - before);
          part = '';
          bytes = 0;
        }
        part += char;
        bytes += size;
      }
      if (part) {
        const before = Date.now();
        await publish('content', part);
        maxPersistenceMs = Math.max(maxPersistenceMs, Date.now() - before);
      }
    };
    let filterMetrics: AnswerOutputFilter['metrics'] | undefined;
    try {
      let metadata: Record<string, unknown>;
      let unanswered = false;
      if (work.images.length) {
        const history = await this.chat.getMessagesForContext(
          row.sessionId,
          new Date(work.historyBefore),
        );
        const result = await this.platform.generate(
          { sessionId: row.sessionId, widgetKeyId },
          {
            localConversationId: row.sessionId,
            question: work.question,
            images: work.images.map((i) => ({ id: i.id })),
            history: history
              .reverse()
              .filter(
                (m) =>
                  m.role === MessageRole.USER ||
                  m.role === MessageRole.ASSISTANT,
              )
              .map((m) => ({
                id: m.id,
                role: m.role as 'user' | 'assistant',
                content:
                  m.content +
                  (typeof m.metadata?.platform?.imageSummary === 'string'
                    ? '\n[이전 이미지 요약]\n' +
                      m.metadata.platform.imageSummary
                    : ''),
              })),
          },
          work.images,
          usage,
          controller.signal,
          onContent,
          onStep,
        );
        await publish(
          'sources',
          generationSources(result.resources, result.sources),
        );
        metadata = {
          platform: {
            localConversationId: row.sessionId,
            imageSummary: result.analysis?.summary,
            outcome: result.outcome,
          },
          resources: result.resources,
          sources: result.sources.filter((s) => s.kind === 'notice'),
          webSources: result.sources.filter((s) => s.kind === 'web'),
          model: result.model,
          usage,
        };
      } else {
        const diagnostics: TurnDiagnostics = { version: 1 };
        const generated = await this.orchestration.processUserQuestionStream(
          row.sessionId,
          work.question,
          {
            persistUserMessage: false,
            historyBefore: new Date(work.historyBefore),
            widgetKeyId,
            signal: controller.signal,
            onStep,
            diagnostics,
          },
        );
        Object.assign(usage, generated.usage);
        const filter = new AnswerOutputFilter(generated.sources);
        filterMetrics = filter.metrics;
        const result = await this.transport.consume(
          generated.stream,
          filter,
          onContent,
          controller.signal,
          () => {
            firstTokenMs ??= Date.now() - started;
          },
        );
        if (!result.accumulatedContent.trim()) throw new Error('Empty answer');
        if (result.usage) {
          usage.prompt_tokens += result.usage.prompt_tokens;
          usage.completion_tokens += result.usage.completion_tokens;
          usage.total_tokens += result.usage.total_tokens;
        }
        const answered =
          generated.referencedDocumentCount > 0 &&
          !isNoAnswerResponse(result.accumulatedContent);
        const resources = answered
          ? [
              ...generated.resources,
              ...selectPageImageResources(
                result.accumulatedContent,
                work.question,
                generated.pageImages,
              ),
            ]
          : [];
        const sources = answered ? filter.usedSources() : [];
        await publish('sources', generationSources(resources, sources));
        const refusal =
          diagnostics.scope &&
          !['gist', 'followup'].includes(diagnostics.scope);
        unanswered = !answered && !refusal;
        diagnostics.totalMs = Date.now() - started;
        diagnostics.outcome = refusal
          ? 'scope-refused'
          : answered
            ? 'answered'
            : 'unanswered';
        metadata = {
          resources,
          sources: sources.filter((s) => s.kind === 'notice'),
          webSources: sources.filter((s) => s.kind === 'web'),
          model: result.model,
          usage,
          evaluation: diagnostics,
        };
      }
      await steps;
      if (stepError)
        throw stepError instanceof Error
          ? stepError
          : new Error('Could not persist progress');
      controller.signal.throwIfAborted();
      const completed = await this.repository.complete(
        row.id,
        this.owner,
        metadata,
        usage.total_tokens,
      );
      if (completed?.status === 'completed' && unanswered) {
        await this.unanswered
          .record({
            sessionId: row.sessionId,
            question: work.question,
            answerMessageId: completed.answerMessageId,
            countOccurrence: row.kind === 'chat',
          })
          .catch(() =>
            this.logger.warn('Could not record unanswered generation'),
          );
      }
    } catch {
      await steps;
      const message =
        abortCode === 'GENERATION_TIMEOUT'
          ? '답변 생성 제한 시간을 초과했습니다.'
          : abortCode === 'SERVER_INTERRUPTED'
            ? '서버에서 답변 생성이 중단되었습니다.'
            : '답변 생성 중 오류가 발생했습니다.';
      try {
        await this.repository.fail(
          row.id,
          this.owner,
          { code: abortCode, message },
          usage.total_tokens,
        );
      } catch {
        this.logger.error(
          `Could not finalize generation ${row.id}; lease recovery will finalize it`,
        );
      }
    } finally {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      controller.abort();
      work.images.length = 0;
      this.logger.log(
        JSON.stringify({
          event: 'generation-timing',
          generationId: row.id,
          modelFirstTokenMs: firstTokenMs,
          firstSafeContentMs: firstContentMs,
          filter: filterMetrics,
          maxPersistenceMs,
          totalMs: Date.now() - started,
        }),
      );
    }
  }
}
