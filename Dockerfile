# Bun installs dependencies; Node runs the NestJS app and Jest.
FROM oven/bun:1.4.4 AS bun-runtime
FROM node:22.23.4-bookworm-slim AS base
COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY scripts/check-brotli-runtime.cjs scripts/check-brotli-runtime.cjs
# Check both Bun and the Node runtime before installing packages.
RUN bun scripts/check-brotli-runtime.cjs && node scripts/check-brotli-runtime.cjs

# 의존성 설치 단계 (postinstall에서 patch-package가 patches/ 적용)
FROM base AS install
RUN mkdir -p /temp/dev
COPY package.json bun.lock /temp/dev/
COPY patches /temp/dev/patches/
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc cd /temp/dev && bun install --frozen-lockfile

# 프로덕션 의존성만 설치 (postinstall에서 patch-package가 patches/ 적용)
RUN mkdir -p /temp/prod
COPY package.json bun.lock /temp/prod/
COPY patches /temp/prod/patches/
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc cd /temp/prod && bun install --frozen-lockfile --production

# 빌드 단계
FROM base AS build
COPY --from=install /temp/dev/node_modules node_modules
COPY . .
# Windows checkouts may use CRLF, but Linux requires LF for shell scripts.
RUN sed -i 's/\r$//' scripts/start.sh scripts/migrate.sh && bun run build

# 프로덕션 단계
FROM base AS release
COPY --from=install /temp/prod/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/libs libs
COPY --from=build /app/drizzle drizzle
COPY --from=build /app/drizzle.config.ts .
COPY --from=build /app/package.json .
COPY --from=build /app/tsconfig.json .
COPY --from=build /app/scripts scripts

# 스크립트 실행 권한 부여
RUN chmod +x /app/scripts/start.sh

# 포트 노출
EXPOSE 3000

# 애플리케이션 실행 (migration 후 start)
CMD ["/app/scripts/start.sh"]
