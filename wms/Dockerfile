# syntax=docker/dockerfile:1.7
#
# Next.js 16 (App Router, output: standalone) + Prisma 6 + PostgreSQL 멀티스테이지 빌드.
# ARM(Apple Silicon)에서 빌드, AMD64 VM 에 배포한다. buildx 사용 권장:
#
#   docker buildx build --platform linux/amd64 -t nkey24/keti-wms:latest --push .
#
# 컨테이너 시작 시 docker-entrypoint.sh 가 DB 가 살아날 때까지 대기 → migrate deploy
# → (옵션) seed → CMD(`node server.js`) 실행한다.

############################
# 1) deps : 의존성 설치 (dev 포함 — builder 단계의 prisma generate / next build 가 사용)
############################
FROM --platform=$BUILDPLATFORM node:20-alpine AS deps
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

############################
# 2) builder : Prisma client 생성 + Next 프로덕션 빌드
############################
FROM --platform=$BUILDPLATFORM node:20-alpine AS builder
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Prisma client 생성. schema.prisma 의 binaryTargets 에 linux-musl-openssl-3.0.x 가
# 있어야 amd64 alpine 런타임의 query engine 이 동작한다.
RUN npx prisma generate

ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build \
 && cp -r public .next/standalone/public \
 && cp -r .next/static .next/standalone/.next/static

# seed.ts 를 platform-neutral 한 self-contained JS 로 번들.
#  - 런타임에 tsx (→ esbuild native binary) 를 호출하면 cross-build 시 arch mismatch 로 터진다.
#    (이번 사고: BUILDPLATFORM=arm64 에서 @esbuild/linux-arm64 가 설치 → amd64 runner 에서 실행 불가)
#  - 빌드 시점에 한 번 JS 로 번들해 두면 런타임에는 plain `node prisma/seed.js` 로 끝.
#  - @prisma/client / bcryptjs 는 external 로 두고 node_modules 에서 require.
RUN npx --yes esbuild prisma/seed.ts \
      --bundle --platform=node --target=node20 \
      --external:@prisma/client --external:bcryptjs \
      --outfile=prisma/seed.js

############################
# 3) runner : 최종 런타임 이미지 (target 플랫폼 = buildx --platform)
############################
FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

RUN apk add --no-cache libc6-compat openssl tini \
 && addgroup -g 1001 -S nodejs \
 && adduser -S -u 1001 -G nodejs nextjs

# standalone 산출물 (public + .next/static 까지 builder 단계에서 합쳐 둠)
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./

# node_modules 를 통째로 가져온다.
#  - Next standalone 의 file trace 는 앱 코드가 require/import 한 것만 포함하므로
#    prisma CLI, @prisma/config 가 의존하는 effect, tsx 등이 빠진다.
#  - 그 결과 entrypoint 의 `prisma migrate deploy` 가 모듈 누락으로 실패한다.
#    (실제 사고: Error: Cannot find module 'effect')
#  - 이미지 슬림함을 살짝 포기하고 deps 의 전체 트리를 그대로 옮긴다.
COPY --from=builder --chown=nextjs:nodejs /app/node_modules ./node_modules

# Prisma schema / migrations / seed.ts (entrypoint 가 prisma CLI + tsx 로 실행)
COPY --from=builder --chown=nextjs:nodejs /app/prisma ./prisma

COPY --chown=nextjs:nodejs docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

USER nextjs
EXPOSE 3000

ENTRYPOINT ["/sbin/tini", "--", "docker-entrypoint.sh"]
CMD ["node", "server.js"]
