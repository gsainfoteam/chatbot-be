import { maskPersonalInfo } from '../agent/tools/ziggle/notice-text';
import type { ExternalSource } from '../agent/agent.types';

/** Bare URL boundaries; explicit Markdown destinations can still contain Unicode. */
function httpUrlEnd(text: string, start: number): number {
  let brackets = 0;
  let parens = 0;
  let end = start;
  for (; end < text.length; end++) {
    const char = text[end];
    if (/[\s<>"'\ue000]/.test(char) || char.charCodeAt(0) > 0x7f) break;
    if (char === '(') parens++;
    if (char === ')') {
      if (parens === 0) break;
      parens--;
    }
    if (char === '[') brackets++;
    if (char === ']') {
      if (brackets === 0) break;
      brackets--;
    }
  }
  return end;
}

/** Shared by streaming and rendering so nested labels have identical boundaries. */
function markdownLabelEnd(text: string, start: number): number {
  let brackets = 1;
  for (let i = start + 1; i < text.length && text[i] !== '\n'; i++) {
    if (text[i] === '[') brackets++;
    if (text[i] === ']' && --brackets === 0) return i;
  }
  return -1;
}

function markdownPrefixStart(text: string, labelStart: number): number {
  let start = labelStart;
  while (start > 0 && text[start - 1] === '!') start--;
  return start;
}

function maskAnswerText(text: string): string {
  // A future chunk may turn one student ID into a list. Stream conservatively:
  // mask every student-ID-shaped number, including ambiguous dates/document IDs.
  const masked = text.replace(/[+\d][\d\s().+-]*/g, (run) =>
    maskPersonalInfo(run),
  );
  return maskPersonalInfo(masked)
    .replace(/(?:19|20)\d{6}/g, '[학번 가림]')
    .replace(/\[cite:[^\]\n]*(?:\]|$)/g, '');
}

export function safeSources(sources: ExternalSource[]): ExternalSource[] {
  const byUrl = new Map<string, ExternalSource>();
  for (const source of sources) {
    try {
      const url = new URL(source.url);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password
      )
        continue;
      if (maskPersonalInfo(source.url) !== source.url) continue;
      byUrl.set(source.url, {
        ...source,
        title: maskPersonalInfo(source.title),
      });
    } catch {
      /* Invalid source URLs never become links. */
    }
  }
  return [...byUrl.values()];
}

/** Source citations use opaque IDs; standalone links may be emitted directly. */
export function citationInstructions(sources: ExternalSource[]): string {
  if (!sources.length) return '';
  return (
    '\n\n[출처 인용 계약]\n공지·외부 자료를 근거로 쓴 문장에는 아래 [cite:N] 표지를 붙이세요. 홈페이지·신청 페이지 등의 주소는 URL이나 마크다운 링크로 직접 표시해도 됩니다. 실제로 사용한 출처만 인용하세요. 표지는 서버가 링크로 바꿉니다.\n' +
    sources.map((s, i) => `[cite:${i + 1}] ${s.title} (${s.url})`).join('\n')
  );
}

/** Holds incomplete numbers, links and citations across provider SSE chunk boundaries. */
export class AnswerOutputFilter {
  private pending = '';
  private unicodeTail = '';
  private discarding: 'number' | 'link' | null = null;
  private heldSince: number | null = null;
  readonly metrics = { maxPendingChars: 0, heldMs: 0 };
  private readonly cited = new Set<string>();
  readonly sources: ExternalSource[];
  constructor(sources: ExternalSource[] = []) {
    this.sources = safeSources(sources);
  }

  push(text: string, final = false): string {
    let raw = this.unicodeTail + text;
    this.unicodeTail = '';
    if (!final && /[\ud800-\udbff]$/.test(raw)) {
      this.unicodeTail = raw.slice(-1);
      raw = raw.slice(0, -1);
    }
    let incoming = raw
      .normalize('NFKC')
      .replace(/[\u200b-\u200f\u2060\ufeff]/g, '');
    if (this.discarding) {
      const end =
        this.discarding === 'number'
          ? incoming.search(/[^\d\s().+-]/)
          : incoming.indexOf('\n');
      if (end < 0) {
        if (final) this.discarding = null;
        return '';
      }
      incoming = incoming.slice(end);
      this.discarding = null;
    }
    this.pending += incoming;
    let cut = this.pending.length;
    let candidate: 'number' | 'link' | null = null;
    // Only retain tokens whose interpretation can change with the next chunk.
    for (let i = 0; i < this.pending.length; i++) {
      const suffix = this.pending.slice(i);
      if (/[+\d]/.test(this.pending[i])) {
        const run = /^[+\d][\d\s().+-]*/.exec(suffix)![0];
        if (i + run.length === this.pending.length && !final) {
          cut = i;
          candidate = 'number';
          break;
        }
        i += run.length - 1;
      } else if (this.pending[i] === '!') {
        let end = i + 1;
        while (this.pending[end] === '!') end++;
        // A following delta can turn a trailing ! into Markdown image syntax.
        if (end === this.pending.length && !final) {
          cut = i;
          candidate = 'link';
          break;
        }
        i = end - 1;
      } else if (this.pending[i] === '[') {
        const citation = /^\[cite:\d+\]/.exec(suffix);
        if (citation) {
          i += citation[0].length - 1;
          continue;
        }
        const close = markdownLabelEnd(suffix, 0);
        const newline = suffix.indexOf('\n');
        if (newline >= 0 && (close < 0 || newline < close)) continue;
        if (close === suffix.length - 1 && final) {
          i += close;
          continue;
        }
        if (close < 0 || close === suffix.length - 1) {
          cut = markdownPrefixStart(this.pending, i);
          candidate = 'link';
          break;
        }
        if (suffix[close + 1] === '(') {
          const end = suffix.indexOf(')', close + 2);
          if (newline >= 0 && (end < 0 || newline < end)) {
            i += newline - 1;
            continue;
          }
          if (end < 0) {
            cut = markdownPrefixStart(this.pending, i);
            candidate = 'link';
            break;
          }
          i += end;
        } else i += close;
      } else if (this.pending[i].toLowerCase() === 'h') {
        if (
          suffix.length <= 'https://'.length &&
          (!final || suffix.length >= 4) &&
          ['http://', 'https://'].some((prefix) =>
            prefix.startsWith(suffix.toLowerCase()),
          )
        ) {
          cut = i;
          candidate = 'link';
          break;
        }
        const url = /^https?:\/\//i.exec(suffix);
        if (url) {
          const end = httpUrlEnd(this.pending, i + url[0].length);
          if (end === this.pending.length && !final) {
            cut = i;
            candidate = 'link';
            break;
          }
          i = end - 1;
        }
      }
    }
    const ready = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    this.metrics.maxPendingChars = Math.max(
      this.metrics.maxPendingChars,
      this.pending.length,
    );
    if (this.heldSince !== null && (!this.pending || final)) {
      this.metrics.heldMs += Date.now() - this.heldSince;
      this.heldSince = null;
    }
    if (this.pending && this.heldSince === null) this.heldSince = Date.now();
    if (final && this.pending) {
      this.pending = '';
      return this.render(ready) + '[미완성 항목 생략]';
    }
    if (this.pending.length > 8192) {
      this.pending = '';
      this.discarding = candidate;
      return this.render(ready) + '[안전하게 표시할 수 없는 긴 항목 생략]';
    }
    return this.render(ready);
  }

  usedSources(): ExternalSource[] {
    return this.sources.filter((s) => this.cited.has(s.url));
  }

  private render(text: string): string {
    const replacements: string[] = [];
    // Keep URL paths/query IDs intact while masking personal info in prose.
    const preserve = (value: string): string => {
      replacements.push(value);
      return `\ue000${replacements.length - 1}\ue000`;
    };
    const link = (source: ExternalSource): string => {
      this.cited.add(source.url);
      const title = source.title
        .replace(/(?:19|20)\d{6}/g, '[학번 가림]')
        .replace(/[[\]\\\r\n]/g, ' ');
      const url = source.url.replace(/\(/g, '%28').replace(/\)/g, '%29');
      return preserve(`[${title}](${url})`);
    };
    let result = text.replace(/\ue000/g, '');
    const markdownParts: string[] = [];
    let markdownCursor = 0;
    for (let i = 0; i < result.length; i++) {
      if (result[i] !== '[') continue;
      const close = markdownLabelEnd(result, i);
      if (close < 0) continue;
      if (result[close + 1] !== '(') continue;
      const end = result.indexOf(')', close + 2);
      const newline = result.indexOf('\n', close + 2);
      // Images may also be nested inside a link label (a clickable image).
      const label = maskAnswerText(result.slice(i + 1, close)).replace(
        /!+(?=\[)/g,
        '',
      );
      let start = i;
      let rendered: string;
      let next: number;
      if (newline >= 0 && (end < 0 || newline < end)) {
        // A newline terminates a malformed link; keep later paragraphs streamable.
        rendered = preserve(label);
        next = newline;
      } else if (end >= 0) {
        const destination = result.slice(close + 2, end);
        // Only the destination URL is exempt from masking, not its optional title.
        const [url, title] = /^(\S*)([\s\S]*)$/.exec(destination)!.slice(1);
        const source = this.sources.find((s) => s.url === url);
        // Permit navigation links without triggering automatic remote image loads.
        if (source || /^https?:\/\//i.test(url)) {
          start = markdownPrefixStart(result, i);
        }
        // Preserve the already-masked link as a unit so the bare-URL pass cannot
        // exempt URLs appearing in its label or title from privacy masking.
        rendered = source
          ? link(source)
          : preserve(
              /^https?:\/\//i.test(url)
                ? `[${label}](${url}${maskAnswerText(title)})`
                : label,
            );
        next = end + 1;
      } else continue;
      markdownParts.push(result.slice(markdownCursor, start), rendered);
      markdownCursor = next;
      i = next - 1;
    }
    markdownParts.push(result.slice(markdownCursor));
    // Resolve citations after links to avoid inserting protected links inside labels.
    result = markdownParts
      .join('')
      .replace(/\[cite:(\d+)\]/g, (_, id: string) => {
        const source = this.sources[Number(id) - 1];
        return source ? link(source) : '';
      });
    const parts: string[] = [];
    const httpPrefix = /https?:\/\//gi;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = httpPrefix.exec(result))) {
      const end = httpUrlEnd(result, httpPrefix.lastIndex);
      const url = result.slice(match.index, end);
      let source = this.sources.find((s) => s.url === url);
      let punctuation = '';
      if (!source) {
        // Trim sentence punctuation for lookup only; never change token boundaries
        // or unregistered URLs, whose paths/queries may legitimately end in it.
        const candidate = url.replace(/[.,]+$/, '');
        source = this.sources.find((s) => s.url === candidate);
        if (source) punctuation = url.slice(candidate.length);
      }
      parts.push(
        result.slice(cursor, match.index),
        source ? link(source) + punctuation : preserve(url),
      );
      cursor = httpPrefix.lastIndex = end;
    }
    parts.push(result.slice(cursor));
    result = parts.join('');
    result = maskAnswerText(result);
    return result.replace(
      /\ue000(\d+)\ue000/g,
      (_, i: string) => replacements[Number(i)] ?? '',
    );
  }
}
