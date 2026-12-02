import { maskPersonalInfo } from '../agent/tools/ziggle/notice-text';
import type { ExternalSource } from '../agent/agent.types';

/** Keep query/IPv6 brackets inside URLs, but stop at a closing Markdown label. */
function httpUrlEnd(text: string, start: number): number {
  let brackets = 0;
  let end = start;
  for (; end < text.length; end++) {
    const char = text[end];
    if (/[\s<>\ue000]/.test(char)) break;
    if (char === '[') brackets++;
    if (char === ']') {
      if (brackets === 0) break;
      brackets--;
    }
  }
  return end;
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
      } else if (this.pending[i] === '[') {
        const citation = /^\[cite:\d+\]/.exec(suffix);
        if (citation) {
          i += citation[0].length - 1;
          continue;
        }
        let close = -1;
        let brackets = 1;
        for (let j = 1; j < suffix.length && suffix[j] !== '\n'; j++) {
          if (suffix[j] === '[') brackets++;
          if (suffix[j] === ']' && --brackets === 0) {
            close = j;
            break;
          }
        }
        const newline = suffix.indexOf('\n');
        if (newline >= 0 && (close < 0 || newline < close)) continue;
        if (close === suffix.length - 1 && final) {
          i += close;
          continue;
        }
        if (close < 0 || close === suffix.length - 1) {
          cut = i;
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
            cut = i;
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
    let result = text
      .replace(/\ue000/g, '')
      .replace(/\[cite:(\d+)\]/g, (_, id: string) => {
        const source = this.sources[Number(id) - 1];
        return source ? link(source) : '';
      });
    // A newline terminates a malformed link; keep later paragraphs streamable.
    result = result.replace(/\[([^\]\n]*)\]\([^\n)]*(?=\n)/g, '$1');
    result = result.replace(
      /\[([^\]\n]*)\]\(([^\n)]*)\)/g,
      (_, label: string, destination: string) => {
        // Only the destination URL is exempt from masking, not its optional title.
        const [url, title] = /^(\S*)([\s\S]*)$/.exec(destination)!.slice(1);
        const source = this.sources.find((s) => s.url === url);
        if (source) return link(source);
        return /^https?:\/\//i.test(url)
          ? `[${label}](${preserve(url)}${title})`
          : label;
      },
    );
    const parts: string[] = [];
    const httpPrefix = /https?:\/\//gi;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = httpPrefix.exec(result))) {
      const end = httpUrlEnd(result, httpPrefix.lastIndex);
      const url = result.slice(match.index, end);
      const source = this.sources.find((s) => s.url === url);
      parts.push(
        result.slice(cursor, match.index),
        source ? link(source) : preserve(url),
      );
      cursor = httpPrefix.lastIndex = end;
    }
    parts.push(result.slice(cursor));
    result = parts.join('');
    // A future chunk may turn one student ID into a list. Stream conservatively:
    // mask every student-ID-shaped number, including ambiguous dates/document IDs.
    result = result.replace(/[+\d][\d\s().+-]*/g, (run) =>
      maskPersonalInfo(run),
    );
    result = maskPersonalInfo(result)
      .replace(/(?:19|20)\d{6}/g, '[학번 가림]')
      .replace(/\[cite:[^\]\n]*(?:\]|$)/g, '');
    return result.replace(
      /\ue000(\d+)\ue000/g,
      (_, i: string) => replacements[Number(i)] ?? '',
    );
  }
}
