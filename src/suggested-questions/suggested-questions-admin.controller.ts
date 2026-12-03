import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AdminJwtGuard } from '../auth/guards/admin-jwt.guard';
import { SuperAdminGuard } from '../auth/guards/super-admin.guard';
import { CurrentAdmin } from '../auth/decorators/current-admin.decorator';
import { AdminContext } from '../auth/context/admin-context.entity';
import { SuggestedQuestionsAdminService } from './suggested-questions-admin.service';
import { SuggestedQuestionsWorker } from './generation/suggested-questions.worker';
import { GenerateSuggestedQuestionsResponseDto } from './dto/generate-suggested-questions.dto';
import {
  AdminSuggestedQuestionDto,
  AdminSuggestedQuestionsResponseDto,
  CreateSuggestedQuestionDto,
  ListAdminSuggestedQuestionsQueryDto,
  UpdateSuggestedQuestionDto,
} from './dto/suggested-question.dto';

@ApiTags('Suggested Questions')
@Controller('api/v1/admin/suggested-questions')
@UseGuards(AdminJwtGuard, SuperAdminGuard)
@ApiBearerAuth('bearerAuth')
export class SuggestedQuestionsAdminController {
  constructor(
    private readonly service: SuggestedQuestionsAdminService,
    private readonly worker: SuggestedQuestionsWorker,
  ) {}

  @Post('generate')
  @HttpCode(200)
  @ApiOperation({
    summary: '공지 기반 추천 질문 수동 생성',
    description:
      '요청 본문 없이 최신 공지 10건 중 미처리 공지에서 질문을 생성하고 완료 결과를 반환합니다. ' +
      'SUGGESTED_QUESTIONS_ENABLED는 cron에만 적용되므로 꺼져 있어도 수동 실행은 가능합니다. ' +
      '생성된 질문은 PENDING이며 승인 후 위젯에 표시됩니다. ' +
      'LLM 호출로 수 분 걸릴 수 있습니다. 일부 공지 실패는 200 응답의 failed로 확인하세요. ' +
      '요청 시간이 초과되어도 서버 작업은 계속될 수 있으므로 목록을 확인한 뒤 재시도하세요.',
  })
  @ApiResponse({ status: 200, type: GenerateSuggestedQuestionsResponseDto })
  @ApiResponse({ status: 401, description: '인증 실패' })
  @ApiResponse({ status: 403, description: 'SUPER_ADMIN 아님' })
  @ApiResponse({
    status: 409,
    description: 'cron 또는 수동 생성이 이미 진행 중',
  })
  @ApiResponse({ status: 500, description: '공지 수집 또는 DB 작업 실패' })
  @ApiResponse({ status: 503, description: '서버 종료 중' })
  generate(): Promise<GenerateSuggestedQuestionsResponseDto> {
    return this.worker.runOnce();
  }

  @Post()
  @ApiOperation({
    summary: '추천 질문 등록',
    description:
      '질문과 프롬프트를 직접 등록합니다. 사람이 보고 넣은 것이므로 바로 승인(APPROVED) 상태가 되어 위젯 첫 화면 위 칸(source=ADMIN)에 노출됩니다. 언제까지 띄울지 expiresAt을 반드시 보내야 합니다(무기한이면 null).',
  })
  @ApiBody({ type: CreateSuggestedQuestionDto })
  @ApiResponse({ status: 201, type: AdminSuggestedQuestionDto })
  @ApiResponse({
    status: 400,
    description: '잘못된 요청 (expiresAt 누락, 과거 시각 등)',
  })
  @ApiResponse({ status: 401, description: '인증 실패' })
  @ApiResponse({ status: 403, description: 'SUPER_ADMIN 아님' })
  @ApiResponse({ status: 409, description: '같은 질문이 이미 존재' })
  create(
    @CurrentAdmin() admin: AdminContext,
    @Body() body: CreateSuggestedQuestionDto,
  ): Promise<AdminSuggestedQuestionDto> {
    return this.service.create(admin.uuid, body);
  }

  @Get()
  @ApiOperation({
    summary: '추천 질문 목록',
    description:
      '검수할 질문을 찾습니다. 기본값은 검수 대기(PENDING), 최신순입니다. source=AI로 주기 작업이 만든 후보만, expiry=active|expired로 기한 전·후 질문만 볼 수 있습니다. SUPER_ADMIN만 호출할 수 있습니다.',
  })
  @ApiResponse({ status: 200, type: AdminSuggestedQuestionsResponseDto })
  @ApiResponse({ status: 400, description: '잘못된 쿼리 파라미터' })
  @ApiResponse({ status: 401, description: '인증 실패' })
  @ApiResponse({ status: 403, description: 'SUPER_ADMIN 아님' })
  list(
    @Query() query: ListAdminSuggestedQuestionsQueryDto,
  ): Promise<AdminSuggestedQuestionsResponseDto> {
    return this.service.list(query);
  }

  @Get(':id')
  @ApiOperation({
    summary: '추천 질문 상세',
    description: '프롬프트와 출처 공지를 포함해 반환합니다.',
  })
  @ApiParam({ name: 'id', description: '추천 질문 UUID' })
  @ApiResponse({ status: 200, type: AdminSuggestedQuestionDto })
  @ApiResponse({ status: 401, description: '인증 실패' })
  @ApiResponse({ status: 403, description: 'SUPER_ADMIN 아님' })
  @ApiResponse({ status: 404, description: '질문 없음' })
  getOne(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<AdminSuggestedQuestionDto> {
    return this.service.getDetail(id);
  }

  @Patch(':id')
  @ApiOperation({
    summary: '추천 질문 검수·수정',
    description:
      'status로 승인(APPROVED)·거절(REJECTED)하고, question·prompt·expiresAt을 고칠 수 있습니다. 넷 중 최소 하나는 있어야 합니다. 승인할 때는 expiresAt을 같이 보내야 합니다(무기한이면 null). expiresAt만 보내면 기한만 연장하거나 무기한으로 바꿉니다. status를 바꿀 때만 검수자와 검수 시각이 기록됩니다.',
  })
  @ApiParam({ name: 'id', description: '추천 질문 UUID' })
  @ApiBody({ type: UpdateSuggestedQuestionDto })
  @ApiResponse({ status: 200, type: AdminSuggestedQuestionDto })
  @ApiResponse({ status: 400, description: '바꿀 내용이 없거나 값이 잘못됨' })
  @ApiResponse({ status: 401, description: '인증 실패' })
  @ApiResponse({ status: 403, description: 'SUPER_ADMIN 아님' })
  @ApiResponse({ status: 404, description: '질문 없음' })
  @ApiResponse({
    status: 409,
    description: '같은 질문이 이미 존재',
  })
  update(
    @CurrentAdmin() admin: AdminContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdateSuggestedQuestionDto,
  ): Promise<AdminSuggestedQuestionDto> {
    return this.service.update(admin.uuid, id, body);
  }
}
