import { Controller, Get, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { WidgetSessionGuard } from '../auth/guards/widget-session.guard';
import { SuggestedQuestionsService } from './suggested-questions.service';
import { SuggestedQuestionDto } from './dto/suggested-question.dto';

@ApiTags('Widget Suggested Questions')
@Controller('api/v1/widget/suggested-questions')
@UseGuards(WidgetSessionGuard)
@ApiBearerAuth('widgetSessionAuth')
export class SuggestedQuestionsController {
  constructor(private readonly service: SuggestedQuestionsService) {}

  @Get()
  @ApiOperation({
    summary: '추천 질문 목록',
    description: [
      '첫 화면 카드(2×2)에 띄울 질문을 반환합니다. 승인됐고 기한이 지나지 않은 질문만 나옵니다. 위젯 키와 무관하게 같은 질문 풀에서 고릅니다.',
      '',
      '- 생성 방식(`generationSource: ADMIN | AI`)과 출처 구분 없이 전체 활성 질문 풀에서 최대 4개를 중복 없이 무작위로 고릅니다. 요청마다 다시 추출합니다.',
      '- 배열 순서도 무작위입니다. 관리자 질문을 앞에 고정하거나 생성 방식별로 칸을 나누지 않고 반환된 순서대로 표시하면 됩니다.',
      '- `source`는 실제 출처입니다. 지글 공지 기반이면 `ziggle`, 그 외에는 `etc`입니다. 추후 새 출처 문자열이 추가될 수 있으므로 모르는 값도 처리해야 합니다.',
      '- 버튼과 말풍선에는 `question`을 보여주고, 누르면 채팅 요청의 `question` 자리에 `prompt`를 보내면 됩니다.',
      '- 전체 활성 질문이 4개보다 적으면 있는 만큼만 반환합니다(빈 배열일 수도 있음).',
    ].join('\n'),
  })
  @ApiResponse({ status: 200, type: [SuggestedQuestionDto] })
  @ApiResponse({ status: 401, description: '세션 없음 또는 만료' })
  list(): Promise<SuggestedQuestionDto[]> {
    return this.service.listForWidget();
  }
}
