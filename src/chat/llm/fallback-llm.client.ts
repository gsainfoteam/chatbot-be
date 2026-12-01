import { Logger } from '@nestjs/common';
import type { LlmClient } from './llm-client.interface';
import type { LlmModelType } from '../types/llm.types';

/** Retry failed Letsur requests once on OpenRouter, before a stream is returned. */
export class FallbackLlmClient implements LlmClient {
  private readonly logger = new Logger(FallbackLlmClient.name);

  constructor(
    private readonly primary: LlmClient,
    private readonly fallback: LlmClient,
  ) {}

  getModel(type: LlmModelType): string {
    return this.primary.getModel(type);
  }

  callLLM(...args: Parameters<LlmClient['callLLM']>) {
    const [messages, model, options] = args;
    return this.withFallback(
      () => this.primary.callLLM(...args),
      (fallbackModel) =>
        this.fallback.callLLM(messages, fallbackModel, options),
      model,
      options,
    );
  }

  generateFinalResponseStream(
    ...args: Parameters<LlmClient['generateFinalResponseStream']>
  ) {
    const [messages, toolResults, model, options] = args;
    // Never replay a returned stream: the caller may already have published text.
    return this.withFallback(
      () => this.primary.generateFinalResponseStream(...args),
      (fallbackModel) =>
        this.fallback.generateFinalResponseStream(
          messages,
          toolResults,
          fallbackModel,
          options,
        ),
      model,
      options,
    );
  }

  searchWithGoogle(...args: Parameters<LlmClient['searchWithGoogle']>) {
    // This endpoint requires Letsur/Vertex's grounding metadata, not just text.
    return this.primary.searchWithGoogle(...args);
  }

  searchWithWeb(...args: Parameters<LlmClient['searchWithWeb']>) {
    // Search capabilities differ across routes. Do not replay on a text-only fallback.
    return this.primary.searchWithWeb(...args);
  }

  private async withFallback<T>(
    primary: () => Promise<T>,
    fallback: (model: string) => Promise<T>,
    model?: string,
    options?: { modelType?: LlmModelType; signal?: AbortSignal },
  ): Promise<T> {
    options?.signal?.throwIfAborted();
    try {
      return await primary();
    } catch (error) {
      options?.signal?.throwIfAborted();
      if (isCancellation(error)) throw error;
      const tiers: LlmModelType[] = ['light', 'normal', 'heavy'];
      const matches = tiers.filter(
        (tier) => this.primary.getModel(tier) === model,
      );
      const tier =
        options?.modelType ?? (matches.length === 1 ? matches[0] : 'normal');
      const fallbackModel = this.fallback.getModel(tier);
      this.logger.warn(
        `[LLM_FALLBACK] letsur -> openrouter (tier=${tier}, model=${fallbackModel})`,
      );
      return fallback(fallbackModel);
    }
  }
}

function isCancellation(error: unknown): boolean {
  for (
    let depth = 0;
    error && typeof error === 'object' && depth < 5;
    depth++
  ) {
    const value = error as { code?: string; name?: string; cause?: unknown };
    if (
      value.code === 'ERR_CANCELED' ||
      ['AbortError', 'CanceledError'].includes(value.name ?? '')
    )
      return true;
    error = value.cause;
  }
  return false;
}
