import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { AdminAccessTokenJwtPayload } from '../jwt/admin-jwt.payload';
import { AdminContext } from '../context/admin-context.entity';
import { admins, DB_CONNECTION, type Database } from '../../db';
import { eq } from 'drizzle-orm';

@Injectable()
export class AdminJwtStrategy extends PassportStrategy(Strategy, 'admin-jwt') {
  constructor(
    configService: ConfigService,
    @Inject(DB_CONNECTION) private readonly db: Database,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_SECRET'),
    });
  }

  async validate(payload: AdminAccessTokenJwtPayload): Promise<AdminContext> {
    if (typeof payload.uuid !== 'string' || !payload.uuid.trim()) {
      throw new UnauthorizedException('Invalid admin identity');
    }
    // Roles in existing JWTs can be stale after a promotion or demotion.
    const [admin] = await this.db
      .select({
        email: admins.email,
        idpUuid: admins.idpUuid,
        name: admins.name,
        role: admins.role,
      })
      .from(admins)
      .where(eq(admins.idpUuid, payload.uuid))
      .limit(1);
    if (!admin) throw new UnauthorizedException('Admin user not found');
    return new AdminContext(admin.email, admin.idpUuid, admin.name, admin.role);
  }
}
