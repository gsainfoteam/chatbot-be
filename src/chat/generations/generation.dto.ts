import { ApiProperty } from '@nestjs/swagger';

export class GenerationSourceDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: ['document', 'notice', 'web', 'image'] }) kind: string;
  @ApiProperty() title: string;
  @ApiProperty({
    description: '검증된 외부 URL 또는 인증된 리소스 API의 루트 상대 URL',
  })
  url: string;
  @ApiProperty({ required: false }) official?: boolean;
}
export class GenerationErrorDto {
  @ApiProperty({
    enum: ['GENERATION_TIMEOUT', 'PROVIDER_ERROR', 'SERVER_INTERRUPTED'],
  })
  code: string;
  @ApiProperty() message: string;
}
export class GenerationStepDto {
  @ApiProperty() id: string;
  @ApiProperty() kind: string;
  @ApiProperty() label: string;
  @ApiProperty({ enum: ['running', 'done', 'failed'] }) status: string;
  @ApiProperty({ required: false }) thought?: string;
  @ApiProperty({ required: false }) resultCount?: number;
}
export class GenerationSnapshotDto {
  @ApiProperty({ format: 'uuid' }) generationId: string;
  @ApiProperty({ format: 'uuid' }) clientRequestId: string;
  @ApiProperty({ enum: ['chat', 'regenerate'] }) kind: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  originalAnswerMessageId: string | null;
  @ApiProperty({
    enum: [
      'queued',
      'running',
      'cancelling',
      'completed',
      'failed',
      'cancelled',
    ],
  })
  status: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) userMessageId:
    | string
    | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  answerMessageId: string | null;
  @ApiProperty() text: string;
  @ApiProperty({ type: [GenerationSourceDto] }) sources: GenerationSourceDto[];
  @ApiProperty({ type: [GenerationStepDto] }) steps: GenerationStepDto[];
  @ApiProperty({ minimum: 0 }) lastEventId: number;
  @ApiProperty({ type: GenerationErrorDto, nullable: true })
  error: GenerationErrorDto | null;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt: string;
  @ApiProperty({ type: String, format: 'date-time' }) updatedAt: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  finishedAt: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  expiresAt: string | null;
}
