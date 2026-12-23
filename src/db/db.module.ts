import {
  Module,
  Global,
  Inject,
  OnModuleInit,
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

function databaseConnectionParams(
  configService: ConfigService,
): DatabaseConnectionParams {
  const ssl = configService.get<boolean | string>('DB_SSL', false);
  return {
    host: configService.getOrThrow<string>('DB_HOST'),
    port: configService.getOrThrow<number>('DB_PORT'),
    user: configService.getOrThrow<string>('DB_USER'),
    password: configService.getOrThrow<string>('DB_PASSWORD'),
    database: configService.getOrThrow<string>('DB_NAME'),
    sslEnabled: ssl === true || ssl === 'true',
  };
}

@Global()
@Module({
  providers: [
    {
      provide: DB_CONNECTION,
      useFactory: (configService: ConfigService): Database =>
        createDatabaseConnection(databaseConnectionParams(configService)),
      inject: [ConfigService],
    },
  ],
  exports: [DB_CONNECTION],
})
export class DbModule implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(DbModule.name);

  constructor(
    private readonly configService: ConfigService,
    @Inject(DB_CONNECTION) private readonly db: Database,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    await this.db.$client.end();
  }

  async onModuleInit() {
    // Run migrations on startup
    const params = databaseConnectionParams(this.configService);

    this.logger.log(
      `Connecting to database at ${params.host}:${params.port}/${params.database}`,
    );
    this.logger.log(`SSL enabled: ${params.sslEnabled}`);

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
