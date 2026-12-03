import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentAdmin } from '../auth/decorators/current-admin.decorator';
import { AdminContext } from '../auth/context/admin-context.entity';
import { AdminJwtGuard } from '../auth/guards/admin-jwt.guard';
import { SuperAdminGuard } from '../auth/guards/super-admin.guard';
import { AdminUsersService } from './admin-users.service';
import {
  AdminUserDto,
  AdminUsersResponseDto,
  ListAdminUsersQueryDto,
  UpdateAdminRoleDto,
} from './dto/admin-user.dto';

@ApiTags('Admin Management')
@ApiBearerAuth('bearerAuth')
@UseGuards(AdminJwtGuard, SuperAdminGuard)
@Controller('api/v1/admin/users')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

  @Get()
  @ApiOperation({
    summary: '관리자 사용자 목록',
    description:
      'SUPER_ADMIN 전용. 한 번 이상 로그인하여 등록된 사용자를 조회합니다. 조직 역할과 별개인 전역 역할입니다.',
  })
  @ApiResponse({ status: 200, type: AdminUsersResponseDto })
  @ApiResponse({ status: 400, description: '잘못된 검색 조건' })
  @ApiResponse({ status: 401, description: '인증 실패' })
  @ApiResponse({ status: 403, description: 'SUPER_ADMIN 아님' })
  list(@Query() query: ListAdminUsersQueryDto): Promise<AdminUsersResponseDto> {
    return this.users.list(query);
  }

  @Patch(':adminId/role')
  @ApiOperation({
    summary: '관리자 전역 역할 변경',
    description:
      'SUPER_ADMIN만 ADMIN/SUPER_ADMIN으로 변경할 수 있습니다. 마지막 SUPER_ADMIN 강등은 금지됩니다. 다른 SUPER_ADMIN이 있으면 자기 자신도 강등할 수 있습니다. 변경 후 다음 인증 요청부터 DB의 현재 역할이 적용됩니다. 동일 역할 요청은 변경 없이 성공합니다.',
  })
  @ApiParam({
    name: 'adminId',
    format: 'uuid',
    description: '목록 응답의 id. idpUuid가 아닙니다.',
  })
  @ApiResponse({ status: 200, type: AdminUserDto })
  @ApiResponse({ status: 400, description: '잘못된 UUID 또는 역할' })
  @ApiResponse({ status: 401, description: '인증 실패' })
  @ApiResponse({ status: 403, description: 'SUPER_ADMIN 아님' })
  @ApiResponse({ status: 404, description: '대상 사용자 없음' })
  @ApiResponse({ status: 409, description: '마지막 SUPER_ADMIN 강등 불가' })
  updateRole(
    @Param('adminId', new ParseUUIDPipe()) adminId: string,
    @Body() body: UpdateAdminRoleDto,
    @CurrentAdmin() actor: AdminContext,
  ): Promise<AdminUserDto> {
    return this.users.updateRole(adminId, body.role, actor);
  }
}
