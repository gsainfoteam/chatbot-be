import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AxiosError } from 'axios';
import { of, throwError } from 'rxjs';
import { ChatController } from '../src/chat/chat.controller';
import { generationSources } from '../src/chat/generations/generation-sources';
import { ChatOrchestrationService } from '../src/chat/services/chat-orchestration.service';
import { ChatService } from '../src/chat/services/chat.service';
import { ResourceContentService } from '../src/chat/services/resource-content.service';
import { DB_CONNECTION } from '../src/db';
import { McpResourceService } from '../src/mcp/mcp-resource.service';
import { toResourceName } from '../src/pdf-processor/pdf-chunk-parser';
import { PlatformChatService } from '../src/platform-chat/platform-chat.service';
import { RetrievalService } from '../src/retrieval/retrieval.service';

describe('Widget resource links (e2e)', () => {
  let app: NestFastifyApplication;
  const get = jest.fn();
  const jwt = new JwtService({ secret: 'test-only' });
  const headers = {
    authorization:
      'Bearer ' +
      jwt.sign({
        channel: 'widget',
        sessionId: 'test-session',
        widgetKeyId: 'widget',
      }),
  };
  const base = '/api/v1/widget/messages/resources/';
  const bytes = Buffer.from('%PDF-1.3\n');
  const sessionQuery = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    returning: jest.fn().mockImplementation(async () => [
      {
        sessionId: 'test-session',
        widgetKeyId: 'widget',
        expiresAt: new Date(Date.now() + 86400000),
      },
    ]),
  };
  const repo = {
    listReadyWithChunks: jest.fn(),
    findChunkContentsByPaths: jest.fn(),
    findPdfCandidatesByTrimmedName: jest.fn().mockResolvedValue([]),
  };
  const retrieval = new RetrievalService(repo as never);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ChatController],
      providers: [
        McpResourceService,
        {
          provide: ConfigService,
          useValue: new ConfigService({
            MCP_RESOURCE_API_URL: 'https://resource.example',
          }),
        },
        { provide: JwtService, useValue: jwt },
        { provide: DB_CONNECTION, useValue: sessionQuery },
        { provide: HttpService, useValue: { get } },
        { provide: RetrievalService, useValue: retrieval },
        { provide: ChatService, useValue: {} },
        { provide: ChatOrchestrationService, useValue: {} },
        { provide: PlatformChatService, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  beforeEach(() => {
    jest.clearAllMocks();
    get.mockReturnValue(
      of({ data: bytes, headers: { 'content-type': 'application/pdf' } }),
    );
  });
  afterAll(async () => {
    await app.close();
  });

  it.each([
    ['(학사) 수강신청 재수강 절차 .pdf', '수강신청/절차-및-재수강', ''],
    ['수강신청 절차.pdf', '절차', ''],
    ['안내\u00a0.pdf', '절차', ''],
    ['한글+안내 (50%) %20 %2F & #?.pdf', '학사/1.2', '보관함/'],
  ])(
    'preserves the exact original key for %s',
    async (filename, section, prefix) => {
      const stem = toResourceName(filename.normalize('NFD'));
      const chunk = stem + '/' + section;
      const key = prefix + filename;
      repo.listReadyWithChunks.mockResolvedValue([
        {
          resourceName: stem,
          title: stem.trim(),
          sourceType: 'pdf',
          gcsPdfPath: 'gs://test/' + key,
          chunks: [{ path: chunk, description: '절차' }],
        },
      ]);
      repo.findChunkContentsByPaths.mockResolvedValue([
        {
          path: chunk,
          content: '수강신청 절차',
          sourceType: 'pdf',
          gcsPdfPath: 'gs://test/' + key,
        },
      ]);
      const content = new ResourceContentService(
        retrieval,
        {} as never,
        {
          selectRelevantChunkPaths: async () => ({
            rootPaths: [],
            detailPaths: [chunk],
          }),
        } as never,
      );
      const catalog = await retrieval.listCatalog();
      const selected = await content.fetchRelevantResourceContents(
        '수강 신청은 어떻게 하나요?',
        catalog,
      );
      const resources = content.pdfResources(selected.usedResources, catalog);
      const [source] = generationSources(resources, []);
      expect(source.url).toBe(
        base + key.split('/').map(encodeURIComponent).join('/'),
      );
      const response = await app.inject({
        method: 'GET',
        url: source.url,
        headers,
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('application/pdf');
      expect(response.headers['content-disposition']).toBe(
        'inline; filename="' + encodeURIComponent(filename) + '"',
      );
      expect(response.rawPayload).toEqual(bytes);
      expect(get).toHaveBeenCalledWith(
        'https://resource.example/resource/' + encodeURIComponent(key),
        expect.anything(),
      );
    },
  );

  it('uses the chunk owner when a new PDF is ready after the catalog snapshot', async () => {
    repo.listReadyWithChunks.mockResolvedValue([
      {
        resourceName: '기존',
        title: '기존',
        sourceType: 'pdf',
        gcsPdfPath: 'gs://test/기존.pdf',
        chunks: [{ path: '기존/내용', description: '내용' }],
      },
    ]);
    const catalog = await retrieval.listCatalog();
    repo.findChunkContentsByPaths.mockResolvedValue([
      {
        path: '신규/내용',
        content: '새 안내',
        sourceType: 'pdf',
        gcsPdfPath: 'gs://test/신규 .pdf',
      },
      {
        path: '기존/내용',
        content: '변경된 텍스트',
        sourceType: 'text',
        gcsPdfPath: null,
      },
    ]);
    const content = new ResourceContentService(
      retrieval,
      {} as never,
      {
        selectRelevantChunkPaths: async () => ({
          rootPaths: [],
          detailPaths: ['신규/내용', '기존/내용'],
        }),
      } as never,
    );
    const selected = await content.fetchRelevantResourceContents(
      '안내',
      catalog,
    );
    expect(selected.content).toContain('새 안내');
    expect(content.pdfResources(selected.usedResources, catalog)).toEqual([
      {
        path: '신규 .pdf',
        formats: ['pdf'],
        url: encodeURIComponent('신규 .pdf'),
      },
    ]);
  });

  it('recovers the previously published trimmed link only after a real 404', async () => {
    const stem = '(학사) 수강신청 재수강 절차';
    const objectKey = stem + ' .pdf';
    repo.findPdfCandidatesByTrimmedName.mockResolvedValueOnce([
      { gcsPdfPath: 'gs://test/' + objectKey },
    ]);
    get.mockReturnValueOnce(
      throwError(() =>
        Object.assign(new AxiosError('missing'), { response: { status: 404 } }),
      ),
    );
    const response = await app.inject({
      method: 'GET',
      url: base + encodeURIComponent(stem + '.pdf'),
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(bytes);
    expect(repo.findPdfCandidatesByTrimmedName).toHaveBeenCalledWith(stem);
    expect(get.mock.calls.map(([url]) => url)).toEqual(
      [stem + '.pdf', objectKey].map(
        (key) => 'https://resource.example/resource/' + encodeURIComponent(key),
      ),
    );
  });

  it('opens an old PDF link with a fresh session and returns its renewed deadline', async () => {
    const url = base + encodeURIComponent('2026-Campus Life_최종.pdf');
    sessionQuery.returning.mockResolvedValueOnce([]);
    const expired = await app.inject({ method: 'GET', url, headers });
    expect(expired.statusCode).toBe(401);
    expect(expired.headers['x-widget-session-expires-at']).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    const before = Date.now();
    const fresh = await app.inject({
      method: 'GET',
      url,
      headers: {
        authorization:
          'Bearer ' +
          jwt.sign({
            channel: 'widget',
            sessionId: 'fresh-session',
            widgetKeyId: 'widget',
          }),
      },
    });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.rawPayload).toEqual(bytes);
    expect(
      Date.parse(String(fresh.headers['x-widget-session-expires-at'])),
    ).toBeGreaterThanOrEqual(before + 86400000);
  });

  it('requires a valid widget session before any resource request', async () => {
    for (const authorization of ['', 'Bearer invalid']) {
      const response = await app.inject({
        method: 'GET',
        url: base + 'file.pdf',
        headers: { authorization },
      });
      expect(response.statusCode).toBe(401);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it.each([404, 504])('keeps the HTTP %s error response', async (status) => {
    get.mockReturnValue(
      throwError(() =>
        Object.assign(new AxiosError('upstream'), { response: { status } }),
      ),
    );
    const response = await app.inject({
      method: 'GET',
      url: base + 'file.pdf',
      headers,
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({
      statusCode: status,
      message:
        status === 404
          ? 'Resource not found: file.pdf'
          : 'Request timeout while fetching resource: file.pdf',
    });
    expect(get).toHaveBeenCalledTimes(status === 404 ? 1 : 2);
  });
});
