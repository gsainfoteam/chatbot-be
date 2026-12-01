import { llmErrorKind } from './llm-error';
import { Logger, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { AxiosError } from 'axios';
import type { Readable } from 'stream';
import { inspect } from 'node:util';
import type {
  LlmClient,
  LlmCallOptions,
  WebSearchCallOptions,
} from './llm-client.interface';
import { parseResponsesWebSearch } from './responses-web-search';
import type {
  GoogleSearchGrounding,
  GroundedSearchResponse,
  LlmMessage,
  LlmModelType,
  LlmRequest,
  LlmRequestMessage,
  LlmResponse,
  LlmToolResult,
} from '../types/llm.types';

export type OpenAiCompatibleLlmConfig = {
  apiKey: string;
  baseUrl: string;
  modelLight: string;
  modelNormal: string;
  modelHeavy: string;
  xTitle?: string;
  /** 로그/에러 메시지에 표시할 프로바이더 이름 */
  providerLabel: string;
};

/**
 * OpenAI-compatible /chat/completions HTTP 클라이언트 공통 로직
 */
export abstract class BaseOpenAiCompatibleLlm implements LlmClient {
  protected abstract readonly logger: Logger;

  protected readonly apiKey: string;
  protected readonly baseUrl: string;
  protected readonly modelLight: string;
  protected readonly modelNormal: string;
  protected readonly modelHeavy: string;
  protected readonly defaultModel: string;
  protected readonly xTitle: string | undefined;
  protected readonly providerLabel: string;

  constructor(
    protected readonly httpService: HttpService,
    protected readonly configService: ConfigService,
    config: OpenAiCompatibleLlmConfig,
  ) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.modelLight = config.modelLight;
    this.modelNormal = config.modelNormal;
    this.modelHeavy = config.modelHeavy;
    this.defaultModel = config.modelNormal;
    this.xTitle = config.xTitle;
    this.providerLabel = config.providerLabel;
  }

  getModel(type: LlmModelType): string {
    switch (type) {
      case 'light':
        return this.modelLight;
      case 'normal':
        return this.modelNormal;
      case 'heavy':
        return this.modelHeavy;
      default:
        return this.defaultModel;
    }
  }

  async callLLM(
    messages: LlmRequestMessage[],
    model?: string,
    options?: LlmCallOptions,
  ): Promise<LlmResponse> {
    const request: LlmRequest = {
      model: model || this.defaultModel,
      messages,
      temperature: options?.temperature ?? 0.7,
      max_tokens: options?.max_tokens ?? 2000,
    };
    if (options?.tools?.length) {
      request.tools = options.tools;
      if (options.tool_choice) request.tool_choice = options.tool_choice;
      if (options.parallel_tool_calls != null) {
        request.parallel_tool_calls = options.parallel_tool_calls;
      }
    }

    this.applyModelParameters(request);

    const requestLogSummary = {
      model: request.model,
      stream: false,
      temperature: request.temperature,
      max_tokens: request.max_tokens,
      tools: request.tools?.map((tool) => tool.function.name),
      messages: this.summarizeMessages(messages),
    };

    try {
      const response = await firstValueFrom(
        this.httpService
          .post<LlmResponse>(`${this.baseUrl}/chat/completions`, request, {
            headers: this.buildHeaders(),
            timeout: options?.timeoutMs ?? 15000,
            signal: options?.signal,
          })
          .pipe(
            catchError((error: AxiosError) => {
              this.logApiError(error, requestLogSummary);
              throw new InternalServerErrorException(
                `Failed to call ${this.providerLabel} API: ${error.message}`,
                { cause: error },
              );
            }),
          ),
      );

      return response.data;
    } catch (error) {
      if (llmErrorKind(error) !== 'cancelled')
        this.logger.error(`Error calling ${this.providerLabel}: ${error}`);
      throw error;
    }
  }

  async generateFinalResponseStream(
    messages: LlmRequestMessage[],
    toolResults: LlmToolResult[],
    model?: string,
    options?: Pick<
      LlmCallOptions,
      'temperature' | 'signal' | 'max_tokens' | 'timeoutMs'
    >,
  ): Promise<Readable> {
    const toolMessages: LlmMessage[] = toolResults.map((result) => ({
      role: 'tool',
      tool_call_id: result.tool_call_id,
      name: result.name,
      content: result.content,
    }));

    const updatedMessages = [...messages, ...toolMessages];

    const request: LlmRequest & { stream: boolean } = {
      model: model || this.defaultModel,
      messages: updatedMessages,
      temperature: options?.temperature ?? 0.7,
      max_tokens: options?.max_tokens ?? 2000,
      stream: true,
      stream_options: { include_usage: true },
    };

    this.applyModelParameters(request);
    const requestLogSummary = {
      model: request.model,
      stream: request.stream,
      temperature: request.temperature,
      max_tokens: request.max_tokens,
      toolResultsCount: toolResults.length,
      toolResultsContentCharsSum: toolResults.reduce(
        (sum, r) => sum + (r.content?.length ?? 0),
        0,
      ),
      messages: this.summarizeMessages(updatedMessages),
    };

    try {
      const response = await firstValueFrom(
        this.httpService
          .post<Readable>(`${this.baseUrl}/chat/completions`, request, {
            headers: this.buildHeaders(),
            responseType: 'stream',
            timeout: options?.timeoutMs ?? 15000,
            signal: options?.signal,
          })
          .pipe(
            catchError((error: AxiosError) => {
              this.logApiError(error, requestLogSummary);
              throw new InternalServerErrorException(
                `Failed to call ${this.providerLabel} API: ${error.message}`,
                { cause: error },
              );
            }),
          ),
      );

      return response.data;
    } catch (error) {
      if (llmErrorKind(error) !== 'cancelled')
        this.logger.error(`Error calling ${this.providerLabel}: ${error}`);
      throw error;
    }
  }

  async searchWithGoogle(
    messages: LlmMessage[],
    model: string,
    options?: Pick<
      LlmCallOptions,
      'temperature' | 'max_tokens' | 'timeoutMs' | 'signal'
    >,
  ): Promise<GroundedSearchResponse> {
    const request = {
      model,
      messages,
      tools: [{ googleSearch: {} }],
      temperature: options?.temperature ?? 0,
      max_tokens: options?.max_tokens ?? 1500,
    };

    const response = await firstValueFrom(
      this.httpService
        .post<LlmResponse & { vertex_ai_grounding_metadata?: unknown }>(
          `${this.baseUrl}/chat/completions`,
          request,
          {
            headers: this.buildHeaders(),
            timeout: options?.timeoutMs ?? 15000,
            signal: options?.signal,
          },
        )
        .pipe(
          catchError((error: AxiosError) => {
            this.logApiError(error, {
              model,
              googleSearch: true,
              messages: this.summarizeMessages(messages),
            });
            throw new InternalServerErrorException(
              `Failed to call ${this.providerLabel} API: ${error.message}`,
            );
          }),
        ),
    );

    const data = response.data;
    return {
      content: data.choices?.[0]?.message?.content ?? '',
      finishReason: data.choices?.[0]?.finish_reason,
      grounding: parseGoogleSearchGrounding(data.vertex_ai_grounding_metadata),
      usage: data.usage,
    };
  }

  async searchWithWeb(
    messages: LlmMessage[],
    model: string,
    options?: WebSearchCallOptions,
  ): Promise<GroundedSearchResponse> {
    const response = await firstValueFrom(
      this.httpService.post(
        `${this.baseUrl}/responses`,
        {
          model,
          input: messages,
          store: false,
          tools: [
            {
              type: 'web_search',
              ...(options?.allowedDomains?.length
                ? { filters: { allowed_domains: options.allowedDomains } }
                : {}),
            },
          ],
          tool_choice: 'required',
          max_tool_calls: 3,
          reasoning: { effort: 'low' },
          max_output_tokens: options?.max_tokens ?? 1500,
        },
        {
          headers: this.buildHeaders(),
          timeout: options?.timeoutMs ?? 15000,
          signal: options?.signal,
        },
      ),
    );
    return parseResponsesWebSearch(response.data);
  }

  protected buildHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': this.configService.get<string>('DOMAIN_NAME') ?? '',
      ...(this.xTitle ? { 'X-Title': this.xTitle } : {}),
    };
  }

  protected logApiError(error: AxiosError, requestLogSummary: unknown): void {
    if (llmErrorKind(error) === 'cancelled') {
      this.logger.debug(`${this.providerLabel} request cancelled`);
      return;
    }
    const statusCode = error.response?.status;
    const responseData = error.response?.data;
    const hasImages = (
      requestLogSummary as { messages?: { imageCount?: number } }
    )?.messages?.imageCount;
    this.logger.error(
      `${this.providerLabel} API error (status ${statusCode}): ${error.message}`,
      error instanceof Error ? error.stack : undefined,
    );
    if (responseData != null && !hasImages) {
      this.logger.error(
        `${this.providerLabel} error response body: ${this.safeStringify(responseData)}`,
      );
    }
    this.logger.error(
      `${this.providerLabel} request summary: ${this.safeStringify(requestLogSummary)}`,
    );
  }

  protected safeStringify(value: unknown, maxLen: number = 2000): string {
    const redact = (text: string) =>
      text.replace(
        /data:image\/[^;,\s]+;base64,[A-Za-z0-9+/=_-]+/g,
        '[image omitted]',
      );
    try {
      if (typeof value === 'string') {
        value = redact(value);
        return (value as string).length > maxLen
          ? (value as string).slice(0, maxLen) + '...(truncated)'
          : (value as string);
      }

      if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value as Buffer)) {
        const str = redact((value as Buffer).toString('utf8'));
        return str.length > maxLen
          ? str.slice(0, maxLen) + '...(truncated)'
          : str;
      }

      const str =
        JSON.stringify(
          value,
          (_key, item: unknown) =>
            typeof item === 'string' ? redact(item) : item,
          2,
        ) ?? '';
      return str.length > maxLen
        ? str.slice(0, maxLen) + '...(truncated)'
        : str;
    } catch {
      const str = redact(
        inspect(value, {
          depth: 5,
          maxArrayLength: 50,
          breakLength: 120,
        }),
      );
      return str.length > maxLen
        ? str.slice(0, maxLen) + '...(truncated)'
        : str;
    }
  }

  /** Reasoning-model Chat Completions uses a completion budget and no temperature. */
  private applyModelParameters(request: LlmRequest): void {
    if (/^(?:openai\/)?gpt-(?:5|6)(?:[.-]|$)/i.test(request.model)) {
      request.max_completion_tokens = request.max_tokens;
      delete request.max_tokens;
      delete request.temperature;
      // Keep other model defaults intact. GPT-6.1 Sol defaults to medium;
      // grounded chatbot answers use low unless explicitly rolled back.
      if (/^(?:openai\/)?gpt-6\.1-sol(?:$|-)/i.test(request.model)) {
        const effort =
          this.configService.get<string>('CHAT_REASONING_EFFORT') ?? 'low';
        if (effort === 'low' || effort === 'medium' || effort === 'high')
          request.reasoning_effort = effort;
      }
    }
  }

  protected summarizeMessages(messages: LlmRequestMessage[]) {
    const roleCounts: Record<string, number> = {};
    let assistantToolCalls = 0;
    let toolRoleMessages = 0;
    let toolRoleHasNameField = 0;
    let contentNullCount = 0;
    let contentCharsSum = 0;
    let imageCount = 0;

    for (const m of messages) {
      roleCounts[m.role] = (roleCounts[m.role] ?? 0) + 1;
      if (m.role === 'assistant' && m.tool_calls?.length) {
        assistantToolCalls += m.tool_calls.length;
      }
      if (m.role === 'tool') {
        toolRoleMessages += 1;
        if ((m as unknown as { name?: unknown }).name != null) {
          toolRoleHasNameField += 1;
        }
      }
      if (m.content === null) contentNullCount += 1;
      if (typeof m.content === 'string') contentCharsSum += m.content.length;
      if (Array.isArray(m.content)) {
        imageCount += m.content.filter(
          (part) => part.type === 'image_url',
        ).length;
        contentCharsSum += m.content.reduce(
          (sum, part) => sum + (part.type === 'text' ? part.text.length : 0),
          0,
        );
      }
    }

    return {
      total: messages.length,
      roleCounts,
      assistantToolCalls,
      toolRoleMessages,
      toolRoleHasNameField,
      contentNullCount,
      contentCharsSum,
      imageCount,
    };
  }
}

/**
 * LiteLLM이 Vertex AI 응답에서 옮겨 주는 그라운딩 메타데이터를 읽는다.
 * 후보(candidate)별 배열로 오므로 첫 번째만 쓴다. 검색을 하지 않았으면 빈 배열이다.
 */
export function parseGoogleSearchGrounding(
  raw: unknown,
): GoogleSearchGrounding | null {
  const meta = (Array.isArray(raw) ? raw[0] : raw) as
    | Record<string, unknown>
    | undefined;
  if (!meta || typeof meta !== 'object') return null;

  const chunks = (
    Array.isArray(meta.groundingChunks) ? meta.groundingChunks : []
  ).map((chunk: unknown) => {
    const web = (chunk as { web?: { uri?: unknown; title?: unknown } })?.web;
    return {
      uri: typeof web?.uri === 'string' ? web.uri : '',
      title: typeof web?.title === 'string' ? web.title : '',
    };
  });
  const supports = (
    Array.isArray(meta.groundingSupports) ? meta.groundingSupports : []
  ).flatMap((support: unknown) => {
    const { segment, groundingChunkIndices } = (support ?? {}) as {
      segment?: { text?: unknown };
      groundingChunkIndices?: unknown;
    };
    if (typeof segment?.text !== 'string' || !segment.text.trim()) return [];
    const chunkIndices = Array.isArray(groundingChunkIndices)
      ? groundingChunkIndices.filter(
          (index): index is number =>
            Number.isInteger(index) && index >= 0 && index < chunks.length,
        )
      : [];
    return [{ text: segment.text.trim(), chunkIndices }];
  });
  const queries = Array.isArray(meta.webSearchQueries)
    ? meta.webSearchQueries.filter(
        (query): query is string => typeof query === 'string',
      )
    : [];
  const entryPoint = (meta.searchEntryPoint as { renderedContent?: unknown })
    ?.renderedContent;

  if (chunks.length === 0 && supports.length === 0 && queries.length === 0) {
    return null;
  }
  return {
    queries,
    chunks,
    supports,
    ...(typeof entryPoint === 'string' && entryPoint
      ? { searchEntryPointHtml: entryPoint }
      : {}),
  };
}
