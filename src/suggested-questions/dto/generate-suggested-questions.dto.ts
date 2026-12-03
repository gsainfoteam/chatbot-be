import { ApiProperty } from '@nestjs/swagger';
import type { NoticeIngestionResult } from '../generation/notice-ingestion.service';

export class GenerateSuggestedQuestionsResponseDto implements NoticeIngestionResult {
  @ApiProperty({
    description: '최신 공지 중 아직 처리하지 않은 공지 수',
    example: 3,
  })
  pending: number;

  @ApiProperty({
    description: '처리를 마치고 장부에 기록한 공지 수',
    example: 2,
  })
  processed: number;

  @ApiProperty({
    description: '검수 대기(PENDING)로 저장한 질문 수',
    example: 2,
  })
  saved: number;

  @ApiProperty({
    description: '본문이 없어 건너뛴 공지 수 (processed에 포함)',
    example: 1,
  })
  skipped: number;

  @ApiProperty({
    description: '실패한 공지 수. 다음 실행 때 재시도합니다.',
    example: 1,
  })
  failed: number;
}
