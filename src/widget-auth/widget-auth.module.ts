import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { WidgetAuthController } from './widget-auth.controller';
import { WidgetAuthService } from './widget-auth.service';

@Module({
  imports: [
    // Keep the signed session handle stable across activity. The widget guard
    // enforces the database deadline on every request, including SSE reconnects.
    // The shared JWT module's fixed admin token lifetime must not cap this one.
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_SECRET'),
      }),
    }),
  ],
  controllers: [WidgetAuthController],
  providers: [WidgetAuthService],
})
export class WidgetAuthModule {}
