import { describe, expect, it, jest } from '@jest/globals';
import { ResourceContentService } from './resource-content.service';
import type { ListResourcesResult } from '../../retrieval/retrieval.types';
import type { RelevantChunkSelection } from './resource-selection.service';
import type { LlmUsage } from '../types/llm.types';

function createDisabledVectorSelection() {
  return {
    selectRelevantChunkPaths: jest.fn<
      (...args: unknown[]) => Promise<RelevantChunkSelection | null>
    >(async () => null),
  };
}

describe('ResourceContentService', () => {
  it('appends unique top-level PDF entries for FE resources', () => {
    const service = new ResourceContentService(
      { getContentsByPaths: jest.fn() } as never,
      {} as never,
      createDisabledVectorSelection() as never,
    );
    const out = service.pdfResources(
      [
        { path: '학사편람/졸업요건.md', formats: ['md'] },
        { path: '학사편람/세부/표.png', formats: ['png'] },
        { path: '학사편람.pdf', formats: ['pdf'] },
        { path: '미등록.pdf', formats: ['pdf'] },
        { path: '텍스트/세부', formats: ['md'] },
        { path: '원본없음/세부', formats: ['md'] },
      ],
      {
        resources: [
          {
            path: '학사편람.pdf',
            description: '안내',
            sourceType: 'pdf',
            pdfObjectPath: '학사편람.pdf',
            chunks: [],
          },
          {
            path: '텍스트.pdf',
            description: '텍스트',
            sourceType: 'text',
            chunks: [],
          },
          {
            path: '원본없음.pdf',
            description: '안내',
            sourceType: 'pdf',
            pdfObjectPath: null,
            chunks: [],
          },
        ],
      },
    );

    expect(out).toEqual([
      {
        path: '학사편람.pdf',
        formats: ['pdf'],
        url: encodeURIComponent('학사편람.pdf'),
      },
    ]);
  });

  it('uses new-format chunk pipeline when resources+chunks exist', async () => {
    const retrievalService = {
      getContentsByPaths: jest.fn(async (_paths: string[]) => [
        { path: '학사편람', content: 'root overview' },
        { path: '학사편람/졸업', content: 'chunk body' },
      ]),
    };
    const resourceSelectionService = {
      selectRelevantChunkPaths: jest
        .fn<
          (
            ...args: unknown[]
          ) => Promise<{ rootPaths: string[]; detailPaths: string[] }>
        >()
        .mockResolvedValue({
          rootPaths: ['학사편람'],
          detailPaths: ['학사편람/졸업'],
        }),
    };

    const service = new ResourceContentService(
      retrievalService as never,
      resourceSelectionService as never,
      createDisabledVectorSelection() as never,
    );

    const listResult = {
      raw: {},
      texts: [],
      resourceLinks: [],
      embeddedResources: [],
      resources: [
        {
          path: '학사편람',
          description: '학사',
          chunks: [{ path: '학사편람/졸업.md', description: '졸업' }],
        },
      ],
      chunks: [{ path: '학사편람/졸업.md', description: '졸업' }],
    } as ListResourcesResult;

    const usage: LlmUsage = {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    };

    const result = await service.fetchRelevantResourceContents(
      '졸업 요건',
      listResult,
      usage,
    );

    expect(
      resourceSelectionService.selectRelevantChunkPaths,
    ).toHaveBeenCalled();
    expect(retrievalService.getContentsByPaths).toHaveBeenCalledWith([
      '학사편람',
      '학사편람/졸업',
    ]);
    expect(result.content).toContain('root overview');
    expect(result.content).toContain('chunk body');
    expect(result.content).toContain('## 관련 정보');
    expect(result.content).not.toContain('## 리소스:');
    expect(result.usedResources.some((r) => r.path.includes('학사편람'))).toBe(
      true,
    );
  });

  it('hides page image references from the answering LLM and returns them', async () => {
    const service = new ResourceContentService(
      {
        getContentsByPaths: jest.fn(async (_paths: string[]) => [
          {
            path: '학사편람/졸업',
            content: '졸업 130학점\n\n![졸업 표](IMAGE:page-5)',
          },
        ]),
      } as never,
      {} as never,
      {
        selectRelevantChunkPaths: jest
          .fn<(...args: unknown[]) => Promise<RelevantChunkSelection | null>>()
          .mockResolvedValue({ rootPaths: [], detailPaths: ['학사편람/졸업'] }),
      } as never,
    );

    const result = await service.fetchRelevantResourceContents('졸업 요건', {
      resources: [{ path: '학사편람', description: '학사', chunks: [] }],
      chunks: [{ path: '학사편람/졸업', description: '졸업' }],
    } as unknown as ListResourcesResult);

    expect(result.content).toContain('졸업 표');
    expect(result.content).not.toContain('IMAGE:page-5');
    expect(result.pageImages.map((image) => image.objectPath)).toEqual([
      '학사편람/images/page-5.png',
    ]);
  });

  it('uses vector selection when available and skips LLM selection', async () => {
    const retrievalService = {
      getContentsByPaths: jest.fn(async (_paths: string[]) => [
        { path: '학사편람', content: 'root overview' },
        { path: '학사편람/졸업', content: 'chunk body' },
      ]),
    };
    const resourceSelectionService = {
      selectRelevantChunkPaths: jest.fn(),
    };
    const vectorChunkSelectionService = {
      selectRelevantChunkPaths: jest
        .fn<(...args: unknown[]) => Promise<RelevantChunkSelection | null>>()
        .mockResolvedValue({
          rootPaths: ['학사편람'],
          detailPaths: ['학사편람/졸업'],
        }),
    };

    const service = new ResourceContentService(
      retrievalService as never,
      resourceSelectionService as never,
      vectorChunkSelectionService as never,
    );

    const listResult = {
      raw: {},
      texts: [],
      resourceLinks: [],
      embeddedResources: [],
      resources: [
        {
          path: '학사편람',
          description: '학사',
          chunks: [{ path: '학사편람/졸업.md', description: '졸업' }],
        },
      ],
      chunks: [{ path: '학사편람/졸업.md', description: '졸업' }],
    } as ListResourcesResult;

    const result = await service.fetchRelevantResourceContents(
      '졸업 요건',
      listResult,
    );

    expect(
      vectorChunkSelectionService.selectRelevantChunkPaths,
    ).toHaveBeenCalledWith('졸업 요건', 5);
    expect(
      resourceSelectionService.selectRelevantChunkPaths,
    ).not.toHaveBeenCalled();
    expect(retrievalService.getContentsByPaths).toHaveBeenCalledWith([
      '학사편람',
      '학사편람/졸업',
    ]);
    expect(result.content).toContain('root overview');
    expect(result.content).toContain('chunk body');
  });
});
