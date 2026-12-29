import { describe, expect, it, jest } from '@jest/globals';
import {
  GatewayTimeoutException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { AxiosError } from 'axios';
import { delay, mergeMap, NEVER, of, throwError, timer } from 'rxjs';
import { McpResourceService } from './mcp-resource.service';

const pdf = Buffer.from('%PDF-1.3\n');
const ok = of({ data: pdf, headers: { 'content-type': 'application/pdf' } });
function failure(status: number) {
  return throwError(() =>
    Object.assign(new AxiosError('HTTP error'), { response: { status } }),
  );
}
function setup() {
  const get = jest.fn<(...args: unknown[]) => typeof ok>().mockReturnValue(ok);
  const resolveLegacyPdfPath = jest
    .fn<(path: string) => Promise<string | null>>()
    .mockResolvedValue(null);
  const service = new McpResourceService(
    { get } as never,
    { getOrThrow: () => 'https://resources.example/' } as never,
    { resolveLegacyPdfPath } as never,
  );
  return { service, get, resolveLegacyPdfPath };
}

describe('McpResourceService', () => {
  it('requests the exact encoded GCS key and preserves PDF bytes', async () => {
    const { service, get, resolveLegacyPdfPath } = setup();
    const path = '(학사) 수강신청 재수강 절차 .pdf';
    await expect(service.getResource(path)).resolves.toEqual({
      content: pdf,
      mimeType: 'application/pdf',
    });
    expect(get).toHaveBeenCalledWith(
      'https://resources.example/resource/' + encodeURIComponent(path),
      expect.objectContaining({ responseType: 'arraybuffer' }),
    );
    expect(resolveLegacyPdfPath).not.toHaveBeenCalled();
  });

  it('keeps UTF-8 text responses', async () => {
    const { service, get } = setup();
    get.mockReturnValueOnce(
      of({
        data: Buffer.from('안내'),
        headers: { 'content-type': 'text/markdown' },
      }),
    );
    await expect(service.getResource('문서/안내.md')).resolves.toEqual({
      content: '안내',
      mimeType: 'text/markdown',
    });
  });

  it('never retries a missing object or substitutes a guessed name', async () => {
    const { service, get } = setup();
    get.mockReturnValue(failure(404));
    await expect(service.getResource('누락.pdf')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('only uses a verified alternate path on an old 404 link', async () => {
    const { service, get, resolveLegacyPdfPath } = setup();
    get.mockReturnValueOnce(failure(404));
    resolveLegacyPdfPath.mockResolvedValue('안내 .pdf');
    await expect(service.getResource('안내.pdf')).resolves.toMatchObject({
      content: pdf,
    });
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][0]).toBe(
      'https://resources.example/resource/' + encodeURIComponent('안내 .pdf'),
    );
  });

  it.each([
    [503, 404, ['안내.pdf', '안내.pdf', '안내 .pdf']],
    [404, 503, ['안내.pdf', '안내 .pdf', '안내 .pdf']],
  ] as [number, number, string[]][])(
    'recovers from HTTP %i then %i regardless of order',
    async (first, second, paths) => {
      const { service, get, resolveLegacyPdfPath } = setup();
      resolveLegacyPdfPath.mockResolvedValue('안내 .pdf');
      get
        .mockReturnValueOnce(failure(first))
        .mockReturnValueOnce(failure(second));
      await expect(service.getResource('안내.pdf')).resolves.toMatchObject({
        content: pdf,
      });
      expect(get.mock.calls.map(([url]) => url)).toEqual(
        paths.map(
          (path) =>
            'https://resources.example/resource/' + encodeURIComponent(path),
        ),
      );
      expect(resolveLegacyPdfPath).toHaveBeenCalledTimes(1);
    },
  );

  it('shares a deadline across retries, lookup and the corrected path', async () => {
    jest.useFakeTimers();
    try {
      const { service, get, resolveLegacyPdfPath } = setup();
      get
        .mockReturnValueOnce(NEVER)
        .mockReturnValueOnce(timer(11_000).pipe(mergeMap(() => failure(404))))
        .mockReturnValue(NEVER);
      resolveLegacyPdfPath.mockImplementation(
        () =>
          new Promise((resolve) => setTimeout(() => resolve('안내 .pdf'), 500)),
      );
      const result = expect(
        service.getResource('안내.pdf'),
      ).rejects.toBeInstanceOf(GatewayTimeoutException);
      await jest.advanceTimersByTimeAsync(21_000);
      expect(get).toHaveBeenCalledTimes(3);
      expect(get.mock.calls[2][1]).toMatchObject({ timeout: 1_500 });
      await result;
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT'])(
    'recovers from a transient %s once',
    async (code) => {
      const { service, get } = setup();
      get.mockReturnValueOnce(
        throwError(() => new AxiosError('network', code)),
      );
      await expect(
        service.getResource('수강신청 절차.pdf'),
      ).resolves.toMatchObject({ content: pdf });
      expect(get).toHaveBeenCalledTimes(2);
      expect(get.mock.calls[1][0]).toBe(get.mock.calls[0][0]);
    },
  );

  it('allows a six-second first response without a duplicate download', async () => {
    jest.useFakeTimers();
    try {
      const { service, get } = setup();
      get.mockReturnValue(ok.pipe(delay(6_000)));
      const result = service.getResource('수강신청 절차.pdf');
      await jest.advanceTimersByTimeAsync(6_000);
      await expect(result).resolves.toMatchObject({ content: pdf });
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('preserves 404 when the legacy lookup stalls', async () => {
    jest.useFakeTimers();
    try {
      const { service, get, resolveLegacyPdfPath } = setup();
      get.mockReturnValue(failure(404));
      resolveLegacyPdfPath.mockReturnValue(new Promise(() => {}));
      const result = expect(
        service.getResource('누락.pdf'),
      ).rejects.toBeInstanceOf(NotFoundException);
      await jest.advanceTimersByTimeAsync(1_000);
      await result;
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds stalled transfers below 30s and returns 504 after one retry', async () => {
    jest.useFakeTimers();
    try {
      const { service, get } = setup();
      get.mockReturnValue(NEVER);
      const result = expect(
        service.getResource('수강신청 절차.pdf'),
      ).rejects.toBeInstanceOf(GatewayTimeoutException);
      await jest.advanceTimersByTimeAsync(20_000);
      await result;
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not retry permanent failures', async () => {
    const { service, get } = setup();
    get.mockReturnValue(failure(403));
    await expect(service.getResource('안내.pdf')).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(get).toHaveBeenCalledTimes(1);
  });
});
