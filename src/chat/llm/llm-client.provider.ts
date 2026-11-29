import { Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { LLM_CLIENT, type LlmClient } from './llm-client.interface';
import { FallbackLlmClient } from './fallback-llm.client';
import { LetsurLlmService } from './letsur-llm.service';
import { OpenRouterLlmService } from './open-router-llm.service';

export type LlmProviderName = 'letsur' | 'openrouter';

export function resolveLlmProviderName(
  value: string | undefined,
): LlmProviderName {
  const normalized = (value || 'letsur').toLowerCase().trim();
  if (normalized === 'openrouter') {
    return 'openrouter';
  }
  return 'letsur';
}

/**
 * LLM_PROVIDER 환경변수에 따라 Letsur / OpenRouter 구현체를 선택합니다.
 * 기본값: letsur
 */
export const llmClientProvider: Provider = {
  provide: LLM_CLIENT,
  useFactory: (
    configService: ConfigService,
    httpService: HttpService,
  ): LlmClient => {
    const provider = resolveLlmProviderName(
      configService.get<string>('LLM_PROVIDER'),
    );
    if (provider === 'openrouter') {
      return new OpenRouterLlmService(httpService, configService);
    }
    const primary = new LetsurLlmService(httpService, configService);
    return configService.get<string>('OPEN_ROUTER_API_KEY')?.trim()
      ? new FallbackLlmClient(
          primary,
          new OpenRouterLlmService(httpService, configService),
        )
      : primary;
  },
  inject: [ConfigService, HttpService],
};
