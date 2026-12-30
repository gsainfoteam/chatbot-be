import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { InfoteamIdpService } from '@lib/infoteam-idp';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { AdminUsersController } from '../src/admin/admin-users.controller';
import { AdminUsersService } from '../src/admin/admin-users.service';
import { AuthController } from '../src/auth/auth.controller';
import { AdminAuthService } from '../src/auth/admin-auth.service';
import { AdminContext } from '../src/auth/context/admin-context.entity';
import { AdminJwtStrategy } from '../src/auth/strategies/admin-jwt.strategy';
import { admins, DB_CONNECTION, type Database, type Admin } from '../src/db';
import * as schema from '../src/db/schema';

const databaseUrl =
  process.env.ADMIN_ROLES_TEST_DATABASE_URL ??
  process.env.GENERATION_TEST_DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;
const SECRET = 'admin-roles-test-signing-secret-not-for-production';
const PATH = '/api/v1/admin/users';

describeDatabase('Admin role management with real JWT and PostgreSQL', () => {
  const namespace = `admin_roles_${randomUUID().replaceAll('-', '')}`;
  let client: Pool;
  let db: Database;
  let app: NestFastifyApplication;
  let jwt: JwtService;
  let root: Admin;
  let otherRoot: Admin;
  let member: Admin;

  beforeAll(async () => {
    if (!/_tests?$/.test(new URL(databaseUrl!).pathname))
      throw new Error('Use a dedicated _test or _tests database');
    client = new Pool({
      connectionString: databaseUrl!,
      max: 5,
      options: `-c search_path=${namespace},public`,
    });
    await client.query(`CREATE SCHEMA "${namespace}"`);
    // Only the existing admins table is needed; keep fixtures isolated from other E2E suites.
    await client.query(`CREATE TYPE admin_role AS ENUM ('ADMIN', 'SUPER_ADMIN');
      CREATE TABLE admins (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        idp_uuid varchar(255) NOT NULL UNIQUE,
        email varchar(255) NOT NULL UNIQUE,
        name varchar(255) NOT NULL,
        role admin_role NOT NULL DEFAULT 'ADMIN',
        last_login_at timestamp,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      )`);
    db = drizzle(client, { schema });
    const module = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: SECRET })],
      controllers: [AdminUsersController, AuthController],
      providers: [
        AdminUsersService,
        AdminJwtStrategy,
        { provide: DB_CONNECTION, useValue: db },
        {
          provide: ConfigService,
          useValue: new ConfigService({ JWT_SECRET: SECRET }),
        },
        { provide: AdminAuthService, useValue: {} },
        { provide: InfoteamIdpService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useLogger(false);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    jwt = app.get(JwtService);
  });

  beforeEach(async () => {
    await client.query('TRUNCATE admins');
    [root, otherRoot, member] = await db
      .insert(admins)
      .values([
        {
          idpUuid: 'root-a',
          name: 'Root A',
          email: 'a@example.test',
          role: 'SUPER_ADMIN',
        },
        {
          idpUuid: 'root-b',
          name: 'Root B',
          email: 'b@example.test',
          role: 'SUPER_ADMIN',
        },
        {
          idpUuid: 'member',
          name: 'Member',
          email: 'c@example.test',
          role: 'ADMIN',
        },
      ])
      .returning();
  });

  afterAll(async () => {
    await app?.close();
    if (client) {
      await client.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
      await client.end();
    }
  });

  const token = (admin: Admin) =>
    jwt.sign(
      {
        uuid: admin.idpUuid,
        email: admin.email,
        name: admin.name,
        role: admin.role,
      },
      { expiresIn: 3600 },
    );
  const headers = (admin: Admin) => ({
    authorization: `Bearer ${token(admin)}`,
  });
  const patch = (actor: Admin, target: string, payload: unknown) =>
    app.inject({
      method: 'PATCH',
      url: `${PATH}/${target}/role`,
      headers: headers(actor),
      payload: payload as object,
    });
  const list = (actor: Admin, query = '') =>
    app.inject({
      method: 'GET',
      url: `${PATH}${query}`,
      headers: headers(actor),
    });

  it('rejects missing, invalid and expired authentication', async () => {
    for (const authorization of [
      undefined,
      'Bearer invalid',
      `Bearer ${jwt.sign({ uuid: root.idpUuid }, { expiresIn: -1 })}`,
    ]) {
      const response = await app.inject({
        method: 'PATCH',
        url: `${PATH}/${member.id}/role`,
        headers: authorization ? { authorization } : {},
        payload: { role: 'SUPER_ADMIN' },
      });
      expect(response.statusCode).toBe(401);
    }
  });

  it('rejects identities absent from the database and tokens without an admin identity', async () => {
    for (const payload of [
      { uuid: 'missing', role: 'SUPER_ADMIN' },
      { role: 'SUPER_ADMIN' },
    ]) {
      const response = await app.inject({
        method: 'GET',
        url: PATH,
        headers: { authorization: `Bearer ${jwt.sign(payload)}` },
      });
      expect(response.statusCode).toBe(401);
    }
  });

  it('blocks an ADMIN from listing users or promoting themselves', async () => {
    expect((await list(member)).statusCode).toBe(403);
    expect(
      (await patch(member, member.id, { role: 'SUPER_ADMIN' })).statusCode,
    ).toBe(403);
  });

  it('promotes an ADMIN and honors the new role even with their old token', async () => {
    const response = await patch(root, member.id, { role: 'SUPER_ADMIN' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: member.id,
      idpUuid: member.idpUuid,
      name: member.name,
      email: member.email,
      role: 'SUPER_ADMIN',
    });
    expect(Object.keys(response.json()).sort()).toEqual(
      ['id', 'idpUuid', 'email', 'name', 'role', 'updatedAt'].sort(),
    );
    expect((await list(member)).statusCode).toBe(200);
  });

  it('revokes old SUPER_ADMIN tokens on the next request and verify returns the current role', async () => {
    const staleHeaders = headers(otherRoot);
    expect(
      (await patch(root, otherRoot.id, { role: 'ADMIN' })).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: PATH, headers: staleHeaders }))
        .statusCode,
    ).toBe(403);
    const verify = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/admin/verify',
      headers: staleHeaders,
    });
    expect(verify.statusCode).toBe(200);
    expect(verify.json()).toMatchObject({
      uuid: otherRoot.idpUuid,
      role: 'ADMIN',
    });
    expect(
      (await patch(otherRoot, member.id, { role: 'SUPER_ADMIN' })).statusCode,
    ).toBe(403);
  });

  it.each([
    {},
    { role: 'MANAGER' },
    { role: null },
    { role: ['ADMIN'] },
    { role: 'ADMIN', email: 'overwrite@example.test' },
  ])('rejects invalid update payload %j', async (payload) => {
    expect((await patch(root, member.id, payload)).statusCode).toBe(400);
  });

  it('requires a database UUID and reports a missing target', async () => {
    expect(
      (await patch(root, member.idpUuid, { role: 'ADMIN' })).statusCode,
    ).toBe(400);
    expect(
      (await patch(root, randomUUID(), { role: 'ADMIN' })).statusCode,
    ).toBe(404);
  });

  it('treats an unchanged role as a successful no-op', async () => {
    const response = await patch(root, root.id, { role: 'SUPER_ADMIN' });
    expect(response.statusCode).toBe(200);
    expect(response.json().updatedAt).toBe(root.updatedAt.toISOString());
  });

  it('allows self-demotion while another SUPER_ADMIN remains', async () => {
    expect((await patch(root, root.id, { role: 'ADMIN' })).statusCode).toBe(
      200,
    );
    expect((await list(root)).statusCode).toBe(403);
    expect((await list(otherRoot)).statusCode).toBe(200);
  });

  it('protects the last SUPER_ADMIN and permits requests after rollback', async () => {
    await patch(root, otherRoot.id, { role: 'ADMIN' });
    expect((await patch(root, root.id, { role: 'ADMIN' })).statusCode).toBe(
      409,
    );
    expect(
      (await patch(root, member.id, { role: 'SUPER_ADMIN' })).statusCode,
    ).toBe(200);
  });

  it('preserves one SUPER_ADMIN when two users concurrently demote themselves', async () => {
    const responses = await Promise.all([
      patch(root, root.id, { role: 'ADMIN' }),
      patch(otherRoot, otherRoot.id, { role: 'ADMIN' }),
    ]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const remaining = await db
      .select()
      .from(admins)
      .where(eq(admins.role, 'SUPER_ADMIN'));
    expect(remaining).toHaveLength(1);
  });

  it('rechecks the actor inside the transaction after another request demotes them', async () => {
    const staleActor = new AdminContext(
      otherRoot.email,
      otherRoot.idpUuid,
      otherRoot.name,
      'SUPER_ADMIN',
    );
    await patch(root, otherRoot.id, { role: 'ADMIN' });
    await expect(
      app
        .get(AdminUsersService)
        .updateRole(member.id, 'SUPER_ADMIN', staleActor),
    ).rejects.toMatchObject({ status: 403 });
    const [unchanged] = await db
      .select()
      .from(admins)
      .where(eq(admins.id, member.id));
    expect(unchanged.role).toBe('ADMIN');
  });

  it('paginates and filters the user list by role and case-insensitive name/email', async () => {
    const response = await list(root, '?page=2&size=1');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      page: 2,
      size: 1,
      total: 3,
      items: [{ id: otherRoot.id }],
    });
    const filtered = await list(root, '?role=SUPER_ADMIN&search=ROOT');
    expect(filtered.json().total).toBe(2);
    expect(
      (await list(root, '?search=c%40example')).json().items,
    ).toMatchObject([{ id: member.id }]);
    expect((await list(root, '?page=5')).json().items).toEqual([]);
  });

  it('treats wildcard characters in search as literal text', async () => {
    await db
      .update(admins)
      .set({ name: '100%_Test' })
      .where(eq(admins.id, member.id));
    const response = await list(root, '?search=%25_');
    expect(response.json().total).toBe(1);
    expect(response.json().items[0].id).toBe(member.id);
  });

  it.each([
    '?page=0',
    '?size=101',
    '?role=MEMBER',
    '?search=' + 'x'.repeat(101),
  ])('rejects invalid list query %s', async (query) => {
    expect((await list(root, query)).statusCode).toBe(400);
  });
});
