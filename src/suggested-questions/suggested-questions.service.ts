import { Injectable } from '@nestjs/common';
import { SuggestedQuestionsRepository } from './suggested-questions.repository';
import {
  SUGGESTED_QUESTIONS_LIMIT,
  SuggestedQuestionDto,
} from './dto/suggested-question.dto';

@Injectable()
export class SuggestedQuestionsService {
  constructor(private readonly repository: SuggestedQuestionsRepository) {}

  /**
   * 첫 화면 질문. 위젯 키와 무관하게 모든 승인 질문에서 고른다.
   *
   * 생성 방식과 출처를 구분하지 않고 활성 질문 전체에서 최대 3개를 무작위로 고른다.
   * 조회된 무작위 순서를 그대로 반환하며, 활성 질문이 부족하면 있는 만큼만 돌려준다.
   */
  async listForWidget(): Promise<SuggestedQuestionDto[]> {
    const now = new Date();
    const questions = await this.repository.pickActive(
      SUGGESTED_QUESTIONS_LIMIT,
      now,
    );
    return questions.map((row) => ({
      id: row.id,
      question: row.question,
      prompt: row.prompt,
      source: row.sourceProvider,
      generationSource: row.source,
    }));
  }
}
