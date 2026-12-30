import {
  Module,
  Global,
  Inject,
  OnModuleInit,
  OnModuleDestroy,
  OnApplicationShutdown,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DB_CONNECTION,
  createDatabaseConnection,
  runMigrations,
  type Database,
  type DatabaseConnectionParams,
} from './index';

@Global()
@Module({
  providers: [
    {
      provide: DB_CONNECTION,
      useFactory: (configService: ConfigService): Database => {
        const host = configService.getOrThrow<string>('DB_HOST');
        const port = configService.getOrThrow<number>('DB_PORT');
        const user = configService.getOrThrow<string>('DB_USER');
        const password = configService.getOrThrow<string>('DB_PASSWORD');
        const database = configService.getOrThrow<string>('DB_NAME');

        // 환경 변수는 문자열이므로 명시적으로 boolean 변환
        const sslValue = configService.get<string>('DB_SSL', 'false');
        const ssl = sslValue === 'true';

        // 보안: connection string 대신 개별 파라미터 사용하여 GitGuardian 감지 방지
        const params: DatabaseConnectionParams = {
          host,
          port,
          user,
          password,
          database,
          sslEnabled: ssl,
        };

        return createDatabaseConnection(params);
      },
      inject: [ConfigService],
    },
  ],
  exports: [DB_CONNECTION],
})
export class DbModule
  implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = new Logger(DbModule.name);
  private shutdownStartedAt?: number;

  constructor(
    private readonly configService: ConfigService,
    @Inject(DB_CONNECTION) private readonly db: Database,
  ) {}

  onModuleDestroy(): void {
    // This hook runs before workers drain in beforeApplicationShutdown.
    this.shutdownStartedAt = performance.now();
  }

  async onApplicationShutdown(): Promise<void> {
    const elapsed =
      this.shutdownStartedAt === undefined
        ? 0
        : performance.now() - this.shutdownStartedAt;
    const timeoutMs = Math.min(
      5_000,
      // Keep pool cleanup within the existing GenerationWorker drain budget.
      Math.max(0, 310_000 - elapsed),
    );
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.db.$client.end(),
        new Promise<void>((resolve) => {
          timeout = setTimeout(() => {
            this.logger.warn(
              'Database pool shutdown exceeded its remaining shutdown budget',
            );
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async onModuleInit() {
    // Run migrations on startup
    const host = this.configService.getOrThrow<string>('DB_HOST');
    const port = this.configService.getOrThrow<number>('DB_PORT');
    const user = this.configService.getOrThrow<string>('DB_USER');
    const password = this.configService.getOrThrow<string>('DB_PASSWORD');
    const database = this.configService.getOrThrow<string>('DB_NAME');

    // 환경 변수는 문자열이므로 명시적으로 boolean 변환
    const sslValue = this.configService.get<string>('DB_SSL', 'false');
    const ssl = sslValue === 'true';

    // 보안: connection string 대신 개별 파라미터 사용하여 GitGuardian 감지 방지
    const params: DatabaseConnectionParams = {
      host,
      port,
      user,
      password,
      database,
      sslEnabled: ssl,
    };

    this.logger.log(`Connecting to database at ${host}:${port}/${database}`);
    this.logger.log(`DB_SSL env value: ${sslValue}`);
    this.logger.log(`SSL enabled: ${ssl}`);

    try {
      await runMigrations(params);
      this.logger.log('Database migrations completed');
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.logger.error('Failed to run migrations', errorMessage);
      throw error;
    }
  }
}
