import { describe, expect, it, jest } from '@jest/globals';
import { RetrievalService } from './retrieval.service';
import type { RetrievalRepository } from './retrieval.repository';

describe('RetrievalService', () => {
  it('builds new-format catalog and excludes docs handled by join (chunks required)', async () => {
    const repo = {
      listReadyWithChunks: jest.fn(async () => [
        {
          id: 'd1',
          title: '학사편람',
          resourceName: '학사편람',
          gcsPdfPath: 'gs://test/학사편람.pdf',
          summary: '학사 안내',
          sourceType: 'pdf' as const,
          chunks: [
            {
              path: '학사편람/졸업요건',
              description: '졸업',
              sortOrder: 0,
            },
          ],
        },
      ]),
      findChunkContentsByPaths: jest.fn(),
    };

    const service = new RetrievalService(
      repo as unknown as RetrievalRepository,
    );
    const catalog = await service.listCatalog();

    expect(catalog.resources).toEqual([
      {
        path: '학사편람.pdf',
        pdfObjectPath: '학사편람.pdf',
        description: '학사 안내',
        sourceType: 'pdf',
        chunks: [{ path: '학사편람/졸업요건', description: '졸업' }],
      },
    ]);
    expect(catalog.chunks).toEqual([
      { path: '학사편람/졸업요건', description: '졸업' },
    ]);
    expect(catalog.total).toBe(1);
  });

  it.each([
    [[], null],
    [['안내.pdf'], null],
    [['안내 .pdf'], '안내 .pdf'],
    [['다른문서 .pdf'], null],
    [['안내 .pdf', '안내.pdf'], null],
    [['안내 .pdf', ' 안내.pdf'], null],
    [['안내 .pdf', '안내\u00a0.pdf'], null],
    [['안내\u00a0.pdf'], '안내\u00a0.pdf'],
    [['안내\u2028.pdf'], '안내\u2028.pdf'],
  ] as [string[], string | null][])(
    'resolves only an unambiguous trimmed citation (%j)',
    async (keys, expected) => {
      const repo = {
        findPdfCandidatesByTrimmedName: jest.fn(async (stem: string) => {
          expect(stem).toBe('안내');
          return keys.map((key) => ({ gcsPdfPath: 'gs://test/' + key }));
        }),
      };
      const service = new RetrievalService(
        repo as unknown as RetrievalRepository,
      );
      await expect(service.resolveLegacyPdfPath('안내.pdf')).resolves.toBe(
        expected,
      );
      await expect(
        service.resolveLegacyPdfPath('폴더/안내.pdf'),
      ).resolves.toBeNull();
      await expect(
        service.resolveLegacyPdfPath('안내 .pdf'),
      ).resolves.toBeNull();
      expect(repo.findPdfCandidatesByTrimmedName).toHaveBeenCalledTimes(1);
    },
  );

  it('loads contents by path and strips .md for lookup', async () => {
    const repo = {
      listReadyWithChunks: jest.fn(),
      findChunkContentsByPaths: jest.fn(async (paths: string[]) => {
        expect(paths).toEqual(['학사편람/졸업요건']);
        return [
          {
            path: '학사편람/졸업요건',
            content: '졸업 본문',
            sourceType: 'pdf',
            gcsPdfPath: 'gs://test/학사편람 .pdf',
          },
        ];
      }),
    };

    const service = new RetrievalService(
      repo as unknown as RetrievalRepository,
    );
    const hits = await service.getContentsByPaths(['학사편람/졸업요건.md']);
    expect(hits).toEqual([
      {
        path: '학사편람/졸업요건',
        content: '졸업 본문',
        pdfObjectPath: '학사편람 .pdf',
      },
    ]);
  });

  it('preserves dotted path segments that are not known extensions', async () => {
    const repo = {
      listReadyWithChunks: jest.fn(),
      findChunkContentsByPaths: jest.fn(async (paths: string[]) => {
        expect(paths).toEqual(['규정/3.2', '가이드/v1.2']);
        return paths.map((path) => ({ path, content: `${path} 본문` }));
      }),
    };
    const service = new RetrievalService(
      repo as unknown as RetrievalRepository,
    );

    const hits = await service.getContentsByPaths(['규정/3.2', '가이드/v1.2']);

    expect(hits).toHaveLength(2);
  });

  it('uses title when summary is empty', async () => {
    const repo = {
      listReadyWithChunks: jest.fn(async () => [
        {
          id: 'd1',
          title: '제목만',
          resourceName: 'doc',
          summary: '  ',
          sourceType: 'text' as const,
          chunks: [
            {
              path: 'doc/a',
              description: 'a',
              sortOrder: 0,
            },
          ],
        },
      ]),
      findChunkContentsByPaths: jest.fn(),
    };

    const service = new RetrievalService(
      repo as unknown as RetrievalRepository,
    );
    const catalog = await service.listCatalog();
    expect(catalog.resources?.[0]?.description).toBe('제목만');
    expect(catalog.resources?.[0]?.sourceType).toBe('text');
  });
});
