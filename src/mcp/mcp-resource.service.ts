import {
  Injectable,
  Logger,
  NotFoundException,
  InternalServerErrorException,
  GatewayTimeoutException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom, from, timeout, TimeoutError } from 'rxjs';
import { isAxiosError } from 'axios';
import { Trace } from '@gsainfoteam/nest-observability';
import { RetrievalService } from '../retrieval/retrieval.service';

// Leave room for the client to receive the body within its 30s deadline.
// RxJS bounds the entire buffered request, including DNS and slow transfers.
const FIRST_ATTEMPT_MS = 8_000;
const FOLLOWUP_ATTEMPT_MS = 12_000;
const LEGACY_LOOKUP_MS = 1_000;
const TOTAL_BUDGET_MS =
  FIRST_ATTEMPT_MS + FOLLOWUP_ATTEMPT_MS + LEGACY_LOOKUP_MS;
const TRANSIENT_NETWORK_ERRORS = new Set(['ECONNRESET', 'EAI_AGAIN', 'EPIPE']);

@Trace()
@Injectable()
export class McpResourceService {
  private readonly logger = new Logger(McpResourceService.name);
  private readonly resourceApiBaseUrl: string;

  constructor(
    private readonly httpService: HttpService,
    configService: ConfigService,
    private readonly retrieval: RetrievalService,
  ) {
    this.resourceApiBaseUrl = configService
      .getOrThrow<string>('MCP_RESOURCE_API_URL')
      .replace(/\/+$/, '');
  }

  async getResource(resourcePath: string): Promise<{
    content: Buffer | string;
    mimeType?: string;
  }> {
    const deadline = Date.now() + TOTAL_BUDGET_MS;
    let path = resourcePath;
    let retried = false;
    let legacyLookupUsed = false;
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      const limit = Math.min(
        attempt === 1 ? FIRST_ATTEMPT_MS : FOLLOWUP_ATTEMPT_MS,
        deadline - started,
      );
      if (limit <= 0) {
        throw new GatewayTimeoutException(
          `Request timeout while fetching resource: ${resourcePath}`,
        );
      }
      const url = `${this.resourceApiBaseUrl}/resource/${encodeURIComponent(path)}`;
      try {
        const response = await firstValueFrom(
          this.httpService
            .get<Buffer>(url, { responseType: 'arraybuffer', timeout: limit })
            .pipe(timeout(limit)),
        );
        const mimeType = String(
          response.headers['content-type'] ||
            response.headers['Content-Type'] ||
            'application/octet-stream',
        );
        const data = Buffer.isBuffer(response.data)
          ? response.data
          : Buffer.from(response.data);
        this.logger.log(
          `Resource fetched: path=${JSON.stringify(path)} attempt=${attempt} elapsedMs=${Date.now() - started} bytes=${data.length}`,
        );
        return {
          content: /^(text\/)|json|xml|markdown/i.test(mimeType)
            ? data.toString('utf8')
            : data,
          mimeType,
        };
      } catch (error) {
        const axiosError = isAxiosError(error) ? error : undefined;
        const status = axiosError?.response?.status;
        const code = axiosError?.code;
        const timedOut =
          error instanceof TimeoutError ||
          code === 'ECONNABORTED' ||
          code === 'ETIMEDOUT' ||
          status === 504;
        this.logger.warn(
          `Resource fetch failed: path=${JSON.stringify(path)} attempt=${attempt} elapsedMs=${Date.now() - started} status=${status ?? '-'} code=${code ?? (timedOut ? 'TIMEOUT' : '-')}`,
        );

        if (status === 404) {
          // Never retry a missing key. Older saved answers may refer to a
          // different key because the filename stem used to be trimmed.
          const remaining = deadline - Date.now();
          if (!legacyLookupUsed && path.endsWith('.pdf') && remaining > 0) {
            legacyLookupUsed = true;
            const original = await this.legacyPdfPath(
              path,
              Math.min(LEGACY_LOOKUP_MS, remaining),
            );
            if (original) {
              path = original;
              continue;
            }
          }
          throw new NotFoundException(`Resource not found: ${resourcePath}`);
        }
        if (
          !retried &&
          (timedOut ||
            status === 502 ||
            status === 503 ||
            TRANSIENT_NETWORK_ERRORS.has(code ?? ''))
        ) {
          retried = true;
          continue;
        }
        if (timedOut) {
          throw new GatewayTimeoutException(
            `Request timeout while fetching resource: ${resourcePath}`,
          );
        }
        throw new InternalServerErrorException(
          `Failed to fetch resource: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async legacyPdfPath(
    path: string,
    limit: number,
  ): Promise<string | null> {
    try {
      return await firstValueFrom(
        from(this.retrieval.resolveLegacyPdfPath(path)).pipe(timeout(limit)),
      );
    } catch {
      this.logger.warn(
        'Could not resolve legacy PDF path, preserving upstream 404',
      );
      return null;
    }
  }
}
