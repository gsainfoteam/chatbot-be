import type {
  GoogleSearchGrounding,
  GroundedSearchResponse,
} from '../types/llm.types';

/** Only provider annotations from a completed search are evidence. Printed URLs are not. */
export function parseResponsesWebSearch(raw: unknown): GroundedSearchResponse {
  const data = raw as {
    status?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
    };
    output?: Array<{
      type?: string;
      status?: string;
      action?: { query?: string; queries?: string[] };
      content?: Array<{
        type?: string;
        text?: string;
        annotations?: Array<{
          type?: string;
          url?: string;
          title?: string;
          start_index?: number;
          end_index?: number;
        }>;
      }>;
    }>;
  } | null;
  const output = Array.isArray(data?.output) ? data.output : [];
  const textParts = output
    .filter((item) => item?.type === 'message' && item.status === 'completed')
    .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .filter(
      (part) => part?.type === 'output_text' && typeof part.text === 'string',
    );
  const grounding: GoogleSearchGrounding = {
    queries: [],
    chunks: [],
    supports: [],
  };
  const searches = output.filter(
    (item) => item?.type === 'web_search_call' && item.status === 'completed',
  );
  for (const search of searches) {
    const queries = search.action?.queries ?? [search.action?.query];
    if (Array.isArray(queries))
      grounding.queries.push(
        ...queries.filter((q): q is string => typeof q === 'string'),
      );
  }
  grounding.queries = [...new Set(grounding.queries)];
  if (data?.status === 'completed' && searches.length > 0) {
    for (const part of textParts) {
      const text = part.text!;
      const annotations = (
        Array.isArray(part.annotations) ? part.annotations : []
      )
        .filter(
          (a) =>
            a?.type === 'url_citation' &&
            typeof a.url === 'string' &&
            Number.isInteger(a.start_index) &&
            Number.isInteger(a.end_index) &&
            a.start_index! >= 0 &&
            a.end_index! > a.start_index! &&
            a.end_index! <= text.length,
        )
        .sort((a, b) => a.start_index! - b.start_index!);
      let previousEnd = 0;
      let previousStart = -1;
      let previousSupport:
        | GoogleSearchGrounding['supports'][number]
        | undefined;
      for (const a of annotations) {
        // The citation follows its paragraph. Do not attach earlier uncited paragraphs.
        const prefix = text.slice(previousEnd, a.start_index);
        const paragraphBreak = prefix.lastIndexOf('\n\n');
        const evidence =
          a.start_index! >= previousEnd
            ? prefix.slice(paragraphBreak < 0 ? 0 : paragraphBreak + 2).trim()
            : '';
        const adjacent =
          (a.start_index === previousStart && a.end_index === previousEnd) ||
          (a.start_index! >= previousEnd && !prefix.trim());
        previousStart = a.start_index!;
        previousEnd = Math.max(previousEnd, a.end_index!);
        let uri: URL;
        try {
          uri = new URL(a.url!);
        } catch {
          previousSupport = undefined;
          continue;
        }
        if (
          !['https:', 'http:'].includes(uri.protocol) ||
          uri.username ||
          uri.password
        ) {
          previousSupport = undefined;
          continue;
        }
        if (!evidence && !(adjacent && previousSupport)) continue;
        let index = grounding.chunks.findIndex(
          (chunk) => chunk.uri === uri.href,
        );
        if (index === -1) {
          index = grounding.chunks.length;
          grounding.chunks.push({
            uri: uri.href,
            title: typeof a.title === 'string' ? a.title : uri.hostname,
          });
        }
        if (evidence) {
          previousSupport = { text: evidence, chunkIndices: [index] };
          grounding.supports.push(previousSupport);
        } else if (adjacent && previousSupport) {
          previousSupport.chunkIndices.push(index);
        }
      }
    }
  }
  return {
    content: textParts.map((part) => part.text).join('\n'),
    finishReason: data?.status,
    grounding:
      searches.length > 0 && data?.status === 'completed' ? grounding : null,
    ...(data?.usage
      ? {
          usage: {
            prompt_tokens: data.usage.input_tokens ?? 0,
            completion_tokens: data.usage.output_tokens ?? 0,
            total_tokens: data.usage.total_tokens ?? 0,
          },
        }
      : {}),
  };
}
