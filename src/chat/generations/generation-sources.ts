import type { ResourceInfo } from '../services/resource-content.service';
import type { ExternalSource } from '../agent/agent.types';
import { safeSources } from '../safety/answer-output';
import { maskPersonalInfo } from '../agent/tools/ziggle/notice-text';
import type { GenerationSource } from './generation.types';

export function generationSources(
  resources: ResourceInfo[],
  sources: ExternalSource[],
): GenerationSource[] {
  const result: GenerationSource[] = safeSources(sources).map(
    ({ id, kind, title, url, official }) => ({
      id,
      kind,
      title,
      url,
      ...(official !== undefined ? { official } : {}),
    }),
  );
  for (const resource of resources) {
    // Resource paths are server-owned. Never let a path turn into an external URL
    // or escape the authenticated resource endpoint via dot segments.
    let path: string;
    try {
      path = decodeURIComponent(resource.url);
    } catch {
      continue;
    }
    // maskPersonalInfo applies NFKC. Validate in that form, but keep the
    // original object key for the URL: NBSP and space are distinct in GCS.
    const normalizedPath = path.normalize('NFKC');
    if (
      !normalizedPath ||
      // Encoded ? and # are filename characters; raw delimiters are not.
      /[?#]/.test(resource.url) ||
      normalizedPath.includes('\\') ||
      [...normalizedPath].some((c) => c.charCodeAt(0) < 32) ||
      normalizedPath.startsWith('/') ||
      /^[a-z][a-z\d+.-]*:/i.test(normalizedPath) ||
      normalizedPath.split('/').some((s) => s === '.' || s === '..') ||
      maskPersonalInfo(path) !== normalizedPath
    )
      continue;
    result.push({
      id: resource.url,
      kind: resource.formats.some((f) => /png|jpe?g|webp/i.test(f))
        ? 'image'
        : 'document',
      title: maskPersonalInfo(resource.path),
      url:
        '/api/v1/widget/messages/resources/' +
        path.split('/').map(encodeURIComponent).join('/'),
    });
  }
  return [...new Map(result.map((s) => [s.url, s])).values()];
}
