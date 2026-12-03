import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, count, eq, ilike, or, sql } from 'drizzle-orm';
import { admins, DB_CONNECTION, type Admin, type Database } from '../db';
import { AdminContext } from '../auth/context/admin-context.entity';
import {
  AdminUserDto,
  AdminUsersResponseDto,
  ListAdminUsersQueryDto,
} from './dto/admin-user.dto';

const USER_FIELDS = {
  id: admins.id,
  idpUuid: admins.idpUuid,
  email: admins.email,
  name: admins.name,
  role: admins.role,
  updatedAt: admins.updatedAt,
};

@Injectable()
export class AdminUsersService {
  private readonly logger = new Logger(AdminUsersService.name);

  constructor(@Inject(DB_CONNECTION) private readonly db: Database) {}

  async list(query: ListAdminUsersQueryDto): Promise<AdminUsersResponseDto> {
    const search = query.search?.replace(/[\\%_]/g, '\\$&');
    const where = and(
      query.role ? eq(admins.role, query.role) : undefined,
      search
        ? or(
            ilike(admins.name, `%${search}%`),
            ilike(admins.email, `%${search}%`),
          )
        : undefined,
    );
    const [items, [total]] = await Promise.all([
      this.db
        .select(USER_FIELDS)
        .from(admins)
        .where(where)
        .orderBy(asc(admins.email), asc(admins.id))
        .limit(query.size)
        .offset((query.page - 1) * query.size),
      this.db.select({ value: count() }).from(admins).where(where),
    ]);
    return { items, total: total.value, page: query.page, size: query.size };
  }

  async updateRole(
    adminId: string,
    role: Admin['role'],
    actor: AdminContext,
  ): Promise<AdminUserDto> {
    if (actor.role !== 'SUPER_ADMIN')
      throw new ForbiddenException('Super admin role required');
    const result = await this.db.transaction(async (tx) => {
      // Serialize role mutations on all replicas before checking actor and count.
      // Transaction-scoped ownership is automatically released on rollback.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(1128352846, 1633971566)`,
      );
      const [currentActor] = await tx
        .select({ role: admins.role })
        .from(admins)
        .where(eq(admins.idpUuid, actor.uuid))
        .for('update');
      if (currentActor?.role !== 'SUPER_ADMIN') {
        throw new ForbiddenException('Super admin role required');
      }
      const [target] = await tx
        .select(USER_FIELDS)
        .from(admins)
        .where(eq(admins.id, adminId))
        .for('update');
      if (!target) throw new NotFoundException('Admin user not found');
      if (target.role === role)
        return { user: target, previousRole: target.role };

      if (target.role === 'SUPER_ADMIN' && role === 'ADMIN') {
        const [remaining] = await tx
          .select({ value: count() })
          .from(admins)
          .where(eq(admins.role, 'SUPER_ADMIN'));
        if (remaining.value <= 1) {
          throw new ConflictException('Cannot demote the last super admin');
        }
      }
      const [user] = await tx
        .update(admins)
        .set({ role, updatedAt: new Date() })
        .where(eq(admins.id, adminId))
        .returning(USER_FIELDS);
      return { user, previousRole: target.role };
    });
    if (result.previousRole !== result.user.role) {
      this.logger.log(
        `Admin role changed: actor=${actor.uuid} target=${adminId} ${result.previousRole}->${role}`,
      );
    }
    return result.user;
  }
}
