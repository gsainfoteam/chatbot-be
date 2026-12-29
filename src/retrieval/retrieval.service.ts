import { Injectable, Logger } from '@nestjs/common';
import { RetrievalRepository } from './retrieval.repository';
import type {
  ChunkContentHit,
  ListResourceItem,
  ListResourcesResult,
} from './retrieval.types';
import type { DenseHit } from './rank-fusion';
import { Trace } from '@gsainfoteam/nest-observability';

// GCS paths are raw object names. URL parsing or trimming changes valid keys.
function pdfObjectPath(gsPath: string | null): string | null {
  return gsPath?.match(/^gs:\/\/[^/]+\/([^\r\n]+\.pdf)$/i)?.[1] ?? null;
}

@Trace()
@Injectable()
export class RetrievalService {
  private static readonly KNOWN_EXTENSIONS = new Set([
    'md',
    'pdf',
    'png',
    'jpg',
    'jpeg',
    'gif',
    'webp',
  ]);

  private readonly logger = new Logger(RetrievalService.name);

  constructor(private readonly retrievalRepo: RetrievalRepository) {}

  /** Only repair a legacy link if the exact stem was trimmed and there is one owner. */
  async resolveLegacyPdfPath(path: string): Promise<string | null> {
    if (!/^[^/]+\.pdf$/.test(path)) return null;
    const stem = path.slice(0, -4);
    if (!stem || stem.trim() !== stem) return null;
    const matches =
      await this.retrievalRepo.findPdfCandidatesByTrimmedName(stem);
    if (matches.length !== 1) return null;
    const key = pdfObjectPath(matches[0].gcsPdfPath);
    return key && key !== path && key.slice(0, -4).trim() === stem ? key : null;
  }

  /**
   * Build the catalog shape previously provided by MCP list_resources (new format).
   */
  async listCatalog(): Promise<ListResourcesResult> {
    const docs = await this.retrievalRepo.listReadyWithChunks();
    const resources: ListResourceItem[] = docs.map((doc) => ({
      path: `${doc.resourceName}.pdf`,
      description: doc.summary?.trim() || doc.title,
      sourceType: doc.sourceType,
      chunks: doc.chunks.map((c) => ({
        path: c.path,
        description: c.description,
      })),
    }));

    const chunks = resources.flatMap((r) =>
      r.chunks.map((c) => ({
        path: c.path,
        description: c.description,
      })),
    );

    const payload = { resources, total: resources.length };
    this.logger.debug(
      `listCatalog: ${resources.length} document(s), ${chunks.length} chunk(s)`,
    );

    return {
      raw: { source: 'db', ...payload },
      texts: [JSON.stringify(payload)],
      resourceLinks: [],
      embeddedResources: [],
      // Keep storage metadata out of the LLM catalog and the public response.
      resources: resources.map((resource, i) => ({
        ...resource,
        pdfObjectPath: pdfObjectPath(docs[i].gcsPdfPath),
      })),
      chunks,
      total: resources.length,
    };
  }

  /**
   * 질의 임베딩 기준 코사인 거리 상위 chunk 검색 (ready/활성/미만료 문서만).
   */
  async searchChunksByEmbedding(
    embedding: number[],
    limit: number,
  ): Promise<DenseHit[]> {
    return this.retrievalRepo.searchChunksByEmbedding(embedding, limit);
  }

  /**
   * Load chunk markdown bodies for selected paths (1 query).
   */
  async getContentsByPaths(paths: string[]): Promise<ChunkContentHit[]> {
    const normalized = paths
      .map((p) => RetrievalService.stripKnownExtension(p))
      .filter((p) => p.length > 0);
    if (normalized.length === 0) return [];

    const rows = await this.retrievalRepo.findChunkContentsByPaths(normalized);
    const byPath = new Map(rows.map((r) => [r.path, r]));

    const hits: ChunkContentHit[] = [];
    for (const path of normalized) {
      const row = byPath.get(path);
      if (row?.content == null) {
        this.logger.warn(`Chunk content not found for path=${path}`);
        continue;
      }
      hits.push({
        path,
        content: row.content,
        pdfObjectPath:
          row.sourceType === 'pdf' ? pdfObjectPath(row.gcsPdfPath) : null,
      });
    }
    return hits;
  }

  static stripKnownExtension(path: string): string {
    if (!path.includes('.')) return path;
    const lastDot = path.lastIndexOf('.');
    const extension = path.substring(lastDot + 1).toLowerCase();
    if (RetrievalService.KNOWN_EXTENSIONS.has(extension)) {
      return path.substring(0, lastDot);
    }
    return path;
  }
}
