import { describe, expect, it, jest } from '@jest/globals';
import type { SuggestedQuestionSource } from '../db';
import type {
  ActiveQuestionRecord,
  SuggestedQuestionsRepository,
} from './suggested-questions.repository';
import { SuggestedQuestionsService } from './suggested-questions.service';
import { SUGGESTED_QUESTIONS_LIMIT } from './dto/suggested-question.dto';

function row(
  id: string,
  source: SuggestedQuestionSource,
  question = `${source} 질문 ${id}`,
): ActiveQuestionRecord {
  return {
    id,
    question,
    prompt: `${question}에 대한 요청문`,
    source,
    sourceProvider: source === 'AI' ? 'ziggle' : 'etc',
  };
}

function service(questions: ActiveQuestionRecord[]) {
  const pickActive = jest.fn<SuggestedQuestionsRepository['pickActive']>(
    async () => questions,
  );
  const repository = { pickActive } as unknown as SuggestedQuestionsRepository;
  return { service: new SuggestedQuestionsService(repository), pickActive };
}

describe('SuggestedQuestionsService', () => {
  it('picks up to four from the entire active pool', async () => {
    const { service: subject, pickActive } = service([]);

    await subject.listForWidget();

    expect(SUGGESTED_QUESTIONS_LIMIT).toBe(4);
    expect(pickActive).toHaveBeenCalledTimes(1);
    expect(pickActive).toHaveBeenCalledWith(4, expect.any(Date));
  });

  it('preserves random pool order without moving admin questions first', async () => {
    const { service: subject } = service([
      row('a1', 'AI'),
      row('m1', 'ADMIN'),
      row('a2', 'AI'),
      row('a3', 'AI'),
    ]);

    const result = await subject.listForWidget();

    expect(result.map((q) => q.id)).toEqual(['a1', 'm1', 'a2', 'a3']);
    expect(result.map((q) => q.generationSource)).toEqual([
      'AI',
      'ADMIN',
      'AI',
      'AI',
    ]);
    expect(result.map((q) => q.source)).toEqual([
      'ziggle',
      'etc',
      'ziggle',
      'ziggle',
    ]);
  });

  it.each(['ADMIN', 'AI'] as const)(
    'can fill all four slots with %s questions',
    async (source) => {
      const { service: subject } = service(
        ['1', '2', '3', '4'].map((id) => row(id, source)),
      );

      const result = await subject.listForWidget();

      expect(result).toHaveLength(4);
      expect(result.every((q) => q.generationSource === source)).toBe(true);
    },
  );

  it('returns all available questions when the active pool is short', async () => {
    const { service: subject } = service([row('m1', 'ADMIN')]);

    const result = await subject.listForWidget();

    expect(result.map((q) => q.id)).toEqual(['m1']);
  });

  it('hands the question and prompt to the widget as a pair', async () => {
    // FE는 question을 버튼에 띄우고, 누르면 prompt를 채팅 요청에 보낸다.
    // 저장소가 다른 열을 실어 보내도 위젯 응답에는 공개 필드만 나가야 한다.
    const extra = {
      ...row('m1', 'ADMIN', '학교 Wi-Fi는 어떻게 설정하나요?'),
      reviewedByIdpUuid: 'admin-1',
    } as ActiveQuestionRecord;
    const { service: subject } = service([extra]);

    const result = await subject.listForWidget();

    expect(result).toEqual([
      {
        id: 'm1',
        question: '학교 Wi-Fi는 어떻게 설정하나요?',
        prompt: '학교 Wi-Fi는 어떻게 설정하나요?에 대한 요청문',
        source: 'etc',
        generationSource: 'ADMIN',
      },
    ]);
    expect(Object.keys(result[0])).toEqual([
      'id',
      'question',
      'prompt',
      'source',
      'generationSource',
    ]);
  });

  it('keeps provenance independent of generation and supports future providers', async () => {
    const { service: subject } = service([
      { ...row('m1', 'ADMIN'), sourceProvider: 'ziggle' },
      { ...row('a1', 'AI'), sourceProvider: 'etc' },
      { ...row('a2', 'AI'), sourceProvider: 'future-provider' },
    ]);

    const result = await subject.listForWidget();

    expect(
      result.map(({ source, generationSource }) => ({
        source,
        generationSource,
      })),
    ).toEqual([
      { source: 'ziggle', generationSource: 'ADMIN' },
      { source: 'etc', generationSource: 'AI' },
      { source: 'future-provider', generationSource: 'AI' },
    ]);
  });

  it('returns an empty list when nothing is active', async () => {
    const { service: subject } = service([]);

    await expect(subject.listForWidget()).resolves.toEqual([]);
  });
});
