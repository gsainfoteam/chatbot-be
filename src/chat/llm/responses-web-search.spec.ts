import { describe, expect, it } from '@jest/globals';
import { parseResponsesWebSearch } from './responses-web-search';

function fixture() {
  const cite = '[공식](https://www.gist.ac.kr/facilities)';
  const text = `인용 없는 주장.\n\n학생 헬스는 월 27,000원이다. ${cite}\n\n인용 없는 추가 주장.`;
  return {
    status: 'completed',
    usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
    output: [
      {
        type: 'web_search_call',
        status: 'completed',
        action: { queries: ['GIST 헬스'] },
      },
      {
        type: 'message',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text,
            annotations: [
              {
                type: 'url_citation',
                url: 'https://www.gist.ac.kr/facilities',
                title: '시설',
                start_index: text.indexOf(cite),
                end_index: text.indexOf(cite) + cite.length,
              },
            ],
          },
        ],
      },
    ],
  };
}

describe('parseResponsesWebSearch', () => {
  it('keeps only the paragraph attached to a provider citation', () => {
    expect(parseResponsesWebSearch(fixture())).toMatchObject({
      grounding: {
        queries: ['GIST 헬스'],
        chunks: [{ uri: 'https://www.gist.ac.kr/facilities', title: '시설' }],
        supports: [{ text: '학생 헬스는 월 27,000원이다.', chunkIndices: [0] }],
      },
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    });
  });
  it('rejects truncated output and answers without an executed search', () => {
    expect(
      parseResponsesWebSearch({ ...fixture(), status: 'incomplete' }).grounding,
    ).toBeNull();
    expect(
      parseResponsesWebSearch({
        ...fixture(),
        output: fixture().output.slice(1),
      }).grounding,
    ).toBeNull();
    expect(parseResponsesWebSearch(null).grounding).toBeNull();
  });
  it('does not promote printed links or invalid citation offsets into evidence', () => {
    for (const mutation of ['no-annotations', 'bad-offset', 'bad-url']) {
      const data = fixture();
      const part = data.output[1].content![0];
      if (mutation === 'no-annotations') part.annotations = [];
      if (mutation === 'bad-offset') part.annotations[0].end_index = 99999;
      if (mutation === 'bad-url')
        part.annotations[0].url = 'javascript:alert(1)';
      expect(parseResponsesWebSearch(data).grounding?.supports).toEqual([]);
    }
  });
});
