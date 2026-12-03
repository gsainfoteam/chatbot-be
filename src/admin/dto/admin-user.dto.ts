import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { Admin } from '../../db';

export const ADMIN_ROLES = ['ADMIN', 'SUPER_ADMIN'] as const;

export class UpdateAdminRoleDto {
  @ApiProperty({ enum: ADMIN_ROLES })
  @IsIn(ADMIN_ROLES)
  role: Admin['role'];
}

export class ListAdminUsersQueryDto {
  @ApiPropertyOptional({ default: 1, minimum: 1, maximum: 1000000 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000000)
  page: number = 1;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  size: number = 20;

  @ApiPropertyOptional({ enum: ADMIN_ROLES })
  @IsOptional()
  @IsIn(ADMIN_ROLES)
  role?: Admin['role'];

  @ApiPropertyOptional({
    description: '이름 또는 이메일 부분 검색',
    maxLength: 100,
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class AdminUserDto {
  @ApiProperty({
    format: 'uuid',
    description: '권한 변경 API에 사용하는 admins.id',
  })
  id: string;

  @ApiProperty({ description: 'IDP 사용자 식별자. 로그인 정보의 uuid에 해당' })
  idpUuid: string;

  @ApiProperty()
  email: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ enum: ADMIN_ROLES })
  role: Admin['role'];

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt: Date;
}

export class AdminUsersResponseDto {
  @ApiProperty({ type: [AdminUserDto] })
  items: AdminUserDto[];

  @ApiProperty({ description: '검색 조건에 해당하는 전체 사용자 수' })
  total: number;

  @ApiProperty({ example: 1 })
  page: number;

  @ApiProperty({ example: 20 })
  size: number;
}
