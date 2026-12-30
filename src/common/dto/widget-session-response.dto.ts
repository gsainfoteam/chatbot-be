import { ApiProperty } from '@nestjs/swagger';

export class WidgetSessionResponseDto {
  @ApiProperty({
    description: 'JWT Access Token',
    example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
  })
  sessionToken: string;

  @ApiProperty({
    description:
      '위젯 세션의 비활동 만료 시간(초). 인증된 API 요청마다 갱신됩니다.',
    example: 86400,
  })
  expiresIn: number;
}
