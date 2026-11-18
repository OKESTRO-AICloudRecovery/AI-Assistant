# WMS — Web Monitoring Service

Prometheus 가 발화한 알람을 n8n 워크플로우(또는 그에 준하는 외부 자동화 시스템)에서 받아,
LLM 이 생성한 해결 계획(plan)을 운영자가 검토·수락·거절하고,
승인된 plan 을 자동 조치 모듈(Auto Action Module, AAM)로 forward 하는 운영자용 관제 콘솔.

알람 한 건의 생명주기:

```
unseen → regenerating ↔ in_progress → done → resolved
```

- **unseen**: 알람 도착, 운영자가 아직 안 봄
- **regenerating**: 거절 후 새 plan 생성 대기
- **in_progress**: 수락된 plan 이 AAM 으로 forward 되어 실행 중
- **done**: 실행 완료, Alertmanager 의 resolved 신호 대기
- **resolved**: Alertmanager 가 해소 신호를 보내 최종 확정 (manual=AI 조치 / auto=자가 회복 으로 분류)

---

## Tech stack

- **Next.js 16** (App Router, Server Components, `output: "standalone"`)
- **TypeScript 5** + **Tailwind v4**
- **Prisma 6** + **PostgreSQL 16**
- **bcryptjs** — 사용자 비밀번호 해시
- **recharts** — 통계 차트
- **Node 20 (alpine)** 런타임, **non-root** 컨테이너 사용자

---

## 디렉터리

```
src/
├── app/
│   ├── page.tsx                       # GET / — 노드 상태 그리드 (클러스터별 / 그룹별)
│   ├── NodesView.tsx                  # 클러스터·그룹 카드 + 큐브 그리드
│   ├── alerts/
│   │   ├── page.tsx                   # GET /alerts — 대시보드 + 상태별 섹션
│   │   ├── Dashboard.tsx, DashboardCharts.tsx
│   │   ├── AlertListSection.tsx       # 섹션 카드 + 5건 초과 펼치기 토글
│   │   ├── AutoRefresh.tsx
│   │   ├── [id]/
│   │   │   ├── page.tsx               # GET /alerts/:id — 상세
│   │   │   ├── action/route.ts        # POST /alerts/:id/action (수락/거절)
│   │   │   ├── PlanActionButtons.tsx, RollbackButton.tsx, ...
│   │   ├── status/[status]/page.tsx   # 상태별 전체 보기
│   │   ├── categories/page.tsx        # 카테고리 통계
│   │   ├── trend/page.tsx             # 월별 추이
│   │   └── daily/[date]/page.tsx      # 일자별 알람
│   ├── api/
│   │   ├── auth/login/route.ts
│   │   ├── alerts/
│   │   │   ├── plan/route.ts          # POST /api/alerts/plan (LLM plan 수신)
│   │   │   ├── resolved/route.ts      # POST /api/alerts/resolved (Alertmanager resolved 신호)
│   │   │   └── [id]/{verify-plan,rollback}/route.ts
│   │   └── nodes/
│   │       ├── route.ts               # GET/POST /api/nodes
│   │       ├── [id]/route.ts          # PATCH/DELETE /api/nodes/:id
│   │       ├── discover/route.ts      # 쿠버네티스 클러스터 자동 탐색
│   │       └── import/route.ts        # 탐색 결과 일괄 등록
│   ├── nodes/                          # 노드 관리 페이지
│   ├── login/page.tsx, logout/route.ts
│   ├── AppShell.tsx, Sidebar.tsx, ThemeToggle.tsx, AuthProvider.tsx
│   └── globals.css                    # 라이트/다크 모드 토큰
├── lib/
│   ├── prisma.ts                      # PrismaClient 싱글톤
│   ├── session.ts                     # HMAC-SHA256 토큰 발급/검증
│   ├── alerts.ts, alertVisibility.ts  # 알람 조회 + 계정별 가시성 필터
│   ├── nodes.ts                       # 노드 ↔ 알람 매칭
│   ├── stats.ts, summary.ts, rollback.ts, k8s.ts, time.ts
└── proxy.ts                            # Next 16 의 middleware (인증 게이트)
prisma/
├── schema.prisma
├── migrations/                         # PostgreSQL 마이그레이션
└── seed.ts                             # 빌드 시 esbuild 로 prisma/seed.js 로 번들됨
Dockerfile
docker-entrypoint.sh
docker-compose.yml
```

---

## 빠른 시작 (compose)

`.env` 를 먼저 채워야 한다. 저장소에는 `.env.example` 만 들어있다.

```bash
cp .env.example .env

# 1) 세션 토큰 서명용 비밀키 (필수)
echo "AUTH_SECRET=\"$(openssl rand -hex 32)\"" >> .env

# 2) PostgreSQL 비밀번호 (필수)
echo "POSTGRES_PASSWORD=\"$(openssl rand -hex 16)\"" >> .env

# 3) 컴포즈 기동 (db → wms 순으로 healthy 대기)
docker compose up -d

# 4) 처음 한 번 시드 데이터 적재 (compose 환경변수 SEED_ON_START=1 기본값)
docker compose logs -f wms     # "migrations applied" → "seeding database"
```

기본 포트는 `3000` — `http://<HOST>:3000/login` 으로 접속한다.

> **데모 사용자**: 시드에는 `admin`, `ops01` 두 개의 데모 계정이 들어가며 비밀번호는 ID 와 동일한 값으로 bcrypt 해시되어 저장된다. **운영 인스턴스에서는 즉시 비밀번호를 교체하거나 row 를 삭제할 것**. 운영 데이터 적재 후 시드를 더 안 돌리려면 `.env` 에 `SEED_ON_START=0` 으로 두고 재기동.

---

## 빠른 시작 (로컬 개발)

PostgreSQL 을 별도로 띄우고 `next dev` 로 붙는 경우.

```bash
# 1) 로컬 postgres 컨테이너 — 비번은 직접 채울 것
export WMS_DB_PASSWORD="$(openssl rand -hex 16)"
docker run -d --name wms-pg -p 5432:5432 \
  -e POSTGRES_USER=wms -e POSTGRES_PASSWORD="$WMS_DB_PASSWORD" -e POSTGRES_DB=wms \
  postgres:16-alpine

# 2) .env.local (next dev 가 .env 보다 우선으로 읽는다)
cat > .env.local <<EOF
AUTH_SECRET="$(openssl rand -hex 32)"
DATABASE_URL="postgresql://wms:${WMS_DB_PASSWORD}@localhost:5432/wms?schema=public"
EOF

# 3) 의존성 + Prisma client + 마이그레이션 + 시드
npm install
npx prisma generate
npx prisma migrate deploy
npm run db:seed

# 4) 개발 서버
npm run dev                              # http://localhost:3000
```

---

## 환경변수

| 키 | 기본값 | 용도 |
|---|---|---|
| `AUTH_SECRET` | *(필수, 기본값 없음)* | 세션 토큰(HMAC-SHA256) 서명용 비밀키. **32바이트 이상**, 누락 시 부팅 실패. 생성: `openssl rand -hex 32` |
| `DATABASE_URL` | `postgresql://wms:<password>@db:5432/wms?schema=public` | Prisma 가 쓸 Postgres DSN. compose 환경에선 `POSTGRES_USER/PASSWORD/DB` 로 자동 합성 |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | `wms` / *(필수)* / `wms` | db 컨테이너 초기화 + DSN 합성에 사용 |
| `WMS_INGEST_BEARER` | *(없음)* | n8n 등 외부 자동화가 `/api/alerts/plan`, `/api/alerts/resolved` 로 알람을 인입할 때 검증하는 단일 bearer 토큰. **미설정 시 두 라우트는 503**. 생성: `openssl rand -hex 32` |
| `WMS_APPROVAL_WEBHOOK_URL` | *(없음)* | 수락/거절 결과를 forward 할 외부 자동화(웹훅) URL |
| `WMS_VERIFY_WEBHOOK_URL` | *(없음)* | 해결책 검증을 요청할 외부 검증기(웹훅) URL |
| `WMS_ROLLBACK_URL` | *(없음)* | 롤백 실행 엔드포인트(SAM `/api/rollback`) URL |
| `WMS_ROLLBACK_AUTH_BEARER` | *(없음)* | 위 URL 호출 시 `Authorization: Bearer <token>` 헤더로 첨부될 토큰 |
| `SEED_ON_START` | `1` (compose) / `0` (이미지 기본) | `1` 이면 컨테이너 부팅 시 `prisma/seed.js` 실행 (truncate-then-insert) |
| `PORT` | `3000` | Next standalone 서버 포트 |
| `HOSTNAME` | `0.0.0.0` | listen 주소 |

`AUTH_SECRET` 과 `POSTGRES_PASSWORD` 는 누락된 채로 `docker compose up` 을 돌리면 즉시 에러로 멈춘다 (compose 의 `${VAR:?...}` 검증). 둘 다 운영자가 직접 `.env` 에 채워야 한다. 저장소에는 `.env.example` 만 들어 있다.

---

## 데이터베이스

Postgres 16. 주요 테이블:

- `users` — `id VARCHAR(50) PK`, `password TEXT(bcrypt)`, `name VARCHAR(100)`, timestamptz x2
- `alerts` — `id SERIAL PK`, `name`, `severity`, `instance`, `summary`, `ko_summary`, `category`, `labels TEXT(JSON)`, `annotations TEXT(JSON)`, `alert_summary TEXT(JSON)`, `fingerprint`, `status TEXT DEFAULT 'unseen'`, `resolution_type` (`manual` / `auto` / NULL), timestamptz x2
- `alert_logs` — `id SERIAL PK`, `alert_id FK(alerts.id) ON DELETE CASCADE`, `feedback`, `plan TEXT(JSON)`, `result TEXT(JSON)`, `ko_plan_summary`, `ko_result_summary`, `solution_summary TEXT(JSON)`, `solution_type`, `is_approve`, `verify_result TEXT(JSON)`, `verified_at`, 롤백 관련 컬럼들, timestamptz x2
- `nodes` — `id SERIAL PK`, `kind` (`host`/`cluster`/`deployment`), `name`, `group_name`, `ip`, `hostname`, `cluster`, `namespace`, `owner_id FK(users.id) ON DELETE SET NULL`, timestamptz x2

> `labels` / `annotations` / `plan` / `result` / `*_summary` / `verify_result` 는 코드가 String 으로 다루고 `JSON.parse` 한다. jsonb 로 옮기려면 마이그레이션 + Prisma 모델 양쪽에서 `Json` 타입으로 바꾸면 된다.

### Partial unique 인덱스

같은 fingerprint 의 active 알람은 항상 1건만 존재하도록 partial unique 인덱스가 잡혀 있다 (`alerts_fingerprint_active_unique` — 마이그레이션 `20260601000000_alert_fingerprint_partial_unique` 참조). resolved 된 row 는 history 로 남아 같은 fingerprint 의 새 incident 가 발생하면 새 row 가 생긴다.

### 자주 쓰는 Prisma 명령

```bash
npx prisma migrate dev --name <change>   # 스키마 변경 후 새 마이그레이션 + 적용 (로컬)
npx prisma migrate deploy                # 운영에 idempotent 적용 (entrypoint 가 자동 호출)
npm run db:seed                          # 시드 (직접 실행은 tsx로, 컨테이너 안에선 node prisma/seed.js)
npx prisma studio                        # DB GUI (로컬)
```

---

## Docker 이미지 빌드

`buildx` 로 cross-build 후 사내 registry 로 push.

```bash
# 1) builder 한 번만 만들어 두기 (multi-arch QEMU 활성화 포함)
docker buildx create --name wms-builder --use --bootstrap

# 2) amd64 빌드 + push
docker buildx build \
  --platform linux/amd64 \
  -t <REGISTRY>/wms:<TAG> \
  --push \
  .

# 3) 빌드만 하고 로컬 daemon 으로 load (검증용)
docker buildx build --platform linux/amd64 -t <REGISTRY>/wms:<TAG> --load .

# 4) registry 없이 tar 로 옮기기 (오프라인 VM)
docker buildx build --platform linux/amd64 -t <REGISTRY>/wms:<TAG> \
  --output type=docker,dest=wms-<TAG>.tar .
# VM 에서:
docker load -i wms-<TAG>.tar
```

> **이미지 내용**
> - Next standalone (`server.js` + 최소 `node_modules`)
> - Prisma client + alpine musl query engine + Prisma CLI (entrypoint 가 `migrate deploy` 호출용)
> - `prisma/seed.js` (esbuild 번들; bcryptjs/@prisma/client external)
> - non-root user `nextjs(1001)`, `tini` 를 PID 1

이미지 태그는 `docker-compose.yml` 의 `image:` 필드와 일치해야 한다. private registry 면 `docker login` 으로 인증 후 `docker compose pull && up -d`.

---

## 외부 시스템 연동

WMS 는 인입과 송출 양쪽 모두에 webhook 를 사용한다.

### 인입 (외부 → WMS)

두 라우트 모두 `Authorization: Bearer <WMS_INGEST_BEARER>` 필요. 사용자 세션 토큰과 검증 경로가 분리되어 인입 토큰으로 사용자 API 는 호출 불가.

| 엔드포인트 | 호출 주체 | 설명 |
|---|---|---|
| `POST /api/alerts/plan` | LLM/오케스트레이터 | 새 알람 + LLM 해결 계획 등록 (또는 기존 알람에 plan append) |
| `POST /api/alerts/resolved` | n8n / Alertmanager | resolved 신호 수신 → 같은 fingerprint 의 active row 를 `status="resolved"` 로 마킹 |

### 송출 (WMS → 외부)

| 환경변수 | 호출 시점 | 페이로드 요약 |
|---|---|---|
| `WMS_APPROVAL_WEBHOOK_URL` | 운영자가 plan 수락/거절 시 | Alertmanager 모양의 alert + 운영자 결정 + plan |
| `WMS_VERIFY_WEBHOOK_URL` | 운영자가 plan 검증 버튼 클릭 시 | alert + plan, 응답은 `{ verdict, score, short_comment, reason }` |
| `WMS_ROLLBACK_URL` (+ `WMS_ROLLBACK_AUTH_BEARER`) | done/resolved 알람의 적용된 plan 에 대해 롤백 클릭 시 | `{ alertId, alertLogId, rollback[] }` |

---

## API 명세

### 1. 인증 / 세션

세션은 HMAC-SHA256 서명된 자체 토큰 (`payload.signature` 형태) 이다. 로그인 성공 시 클라이언트에 토큰이 반환되고, 클라이언트가 `localStorage` 에 보관해 이후 모든 요청에 `Authorization: Bearer <token>` 으로 첨부한다. 미인증 시 `proxy.ts` 가 307 로 `/login` 으로 보낸다.

| 메서드 | 경로 | 인증 | 본문 | 응답 |
|---|---|---|---|---|
| POST | `/api/auth/login` | – | `{ id, password }` | `{ token, userName }` (성공) / `{ error: "invalid"\|"required" }` (401/400) |
| GET | `/logout` | – | – | 302→`/login` |

토큰 페이로드: `{ sub: userId, name: userName, iat, exp }` — 만료 24시간.

### 2. 페이지

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/` | 노드 상태 그리드 (클러스터별 / 그룹별 토글) |
| GET | `/alerts` | 대시보드 + 상태별 알람 섹션 + 5초 자동 새로고침 |
| GET | `/alerts/:id` | 알람 상세, plan 이력, 수락/거절/검증/롤백 액션 |
| GET | `/alerts/status/:status` | 상태별 전체 보기 |
| GET | `/alerts/categories` | 카테고리 통계 |
| GET | `/alerts/trend` | 월별 발생 추이 |
| GET | `/alerts/daily/:date` | 특정 일자 알람 |
| GET | `/nodes` | 노드 등록/삭제/그룹 편집 + 클러스터 자동 탐색 |

### 3. 알람 액션

#### POST `/alerts/:id/action` (form-encoded, Bearer 필요)

| 필드 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `decision` | `"approved"` \| `"rejected"` | ✓ | 운영자 결정 |
| `feedback` | string | `decision=rejected` 일 때 필수 | 거절 사유 |
| `log_id` | number | 선택 | 대상 plan log id (생략 시 최신) |

처리:
1. 대상 plan log 의 `is_approve` / `feedback` 갱신
2. approved → `alert.status="in_progress"`, rejected → `alert.status="regenerating"`
3. `WMS_APPROVAL_WEBHOOK_URL` 가 설정돼 있으면 fire-and-forget 으로 forward

송출 페이로드 요지(배열로 1건 전송):

```json
[{
  "headers": { "host": "<wms-host>", "content-type": "application/json" },
  "body": {
    "receiver": "n8n-webhook",
    "status": "resolved",
    "alerts": [{ "labels": {…}, "annotations": {…}, "fingerprint": "<alert.id>" }]
  },
  "decision": "approved",
  "alertId": 103, "alertLogId": 7,
  "approvedBy": "<userId>", "approvedAt": "ISO-UTC",
  "feedback": null,
  "plan": { … LLM 객체 … }
}]
```

#### POST `/api/alerts/:id/verify-plan` (Bearer 필요)

```json
{ "log_id": 7 }   // 선택, 없으면 최신 plan log
```

WMS 가 `WMS_VERIFY_WEBHOOK_URL` 로 `{ alert, plan }` 을 POST 하고 응답을 정규화해 돌려준다:

```json
{ "verdict": "good" | "bad" | "uncertain", "score": 0.87, "short_comment": "...", "reason": "..." }
```

결과는 `alert_logs.verify_result` 에 1건만 저장(재호출 시 덮어쓰기).

#### POST `/api/alerts/:id/rollback` (Bearer 필요)

`alert.status ∈ {done, resolved}` 이고 대상 log 가 `is_approve=true` 이며 `plan.rollback[]` 이 비어있지 않을 때만 허용. SAM(`WMS_ROLLBACK_URL`)으로 `{ alertId, alertLogId, rollback }` 을 POST 한다. SAM 의 2xx 응답이라도 본문에 `FAIL`/`ERROR` 키워드가 보이면 실패로 간주해 DB 기록을 남기지 않고 502 로 응답.

### 4. 알람 인입

두 인입 라우트는 모두 헤더 `Authorization: Bearer <WMS_INGEST_BEARER>` 를 요구한다. 이 토큰은 사용자 세션 토큰(HMAC 서명)과는 다른 단일 상수 문자열이며, 검증 경로가 분리되어 있어 인입 토큰으로 사용자 API(`/api/nodes/*` 등)를 호출할 수 없다(반대 방향도 마찬가지). `WMS_INGEST_BEARER` 가 비어있으면 두 라우트는 503 으로 응답해 인입 자체를 차단한다.

#### POST `/api/alerts/plan` (인입 bearer 필요)

```json
{
  "alert": {
    "id": null,
    "name": "DiskAlmostFull", "severity": "critical",
    "instance": "10.0.0.21:9100",
    "summary": "...",
    "labels": { "alertname": "DiskAlmostFull", "instance": "10.0.0.21:9100" },
    "annotations": { },
    "fingerprint": "abc123"
  },
  "alert_summary":    { … LLM 알람 요약 객체 … },
  "solution_summary": { … LLM 해결책 요약 객체 … },
  "solution_type":    "k8s" | "node"(예전 이름 "ssh") | "<자유 문자열>",
  "plan": { "version": "1.0", "prechecks": [], "actions": [], "rollback": [] }
}
```

- `alert.id` 가 정수면 그 alert 에 새 log append + `status="unseen"` 으로 reset
- `alert.id` 가 비어있고 `fingerprint` 가 있으면 같은 fingerprint 의 active row(`unseen/regenerating/in_progress`) 에 append
- 둘 다 매칭 안 되면 새 alert + log 생성

응답: `{ message, alert_id, log_id, status: "unseen" }`

#### POST `/api/alerts/resolved` (인입 bearer 필요)

Alertmanager 페이로드 모양 (`{ alerts: [{ status, fingerprint, ... }], ... }`). n8n 의 wrapping(`body:`/배열) 도 흡수한다.

처리:
- `status === "resolved"` 인 alert 의 `fingerprint` 들로 DB 의 active row 를 찾아 일괄 마킹
- 직전 상태가 `done` 이면 `resolution_type="manual"` (운영자 조치로 해결), 그 외이면 `"auto"` (자가 회복)

응답: `{ updated: [{ id, fingerprint, resolutionType }], not_found: [<fingerprint>] }`

### 5. 노드 관리

| 메서드 | 경로 | 인증 | 설명 |
|---|---|---|---|
| GET    | `/api/nodes` | Bearer | 본인이 등록한 노드 목록 |
| POST   | `/api/nodes` | Bearer | 노드 추가. body: `{ kind, name, group?, ip?, hostname?, cluster?, namespace? }` |
| PATCH  | `/api/nodes/:id` | Bearer | 본인 노드의 `group` 만 변경. body: `{ group: string \| null }` |
| DELETE | `/api/nodes/:id` | Bearer | 본인 노드 삭제 (다른 사람 노드 시도 시 not_found) |
| POST   | `/api/nodes/discover` | Bearer | 쿠버네티스 API 서버에 직접 호출해 `{ hosts, deployments }` 미리보기. body: `{ apiUrl, token, ca?, insecure? }` (DB 저장 X) |
| POST   | `/api/nodes/import` | Bearer | discover 결과를 일괄 등록 |

소유자 분리: 로그인한 사용자는 본인이 등록한 노드와, 그 노드에 매칭된 알람만 본다 (어떤 노드에도 매칭되지 않는 알람은 안전망으로 모두에게 노출).

---

## 운영

### Entrypoint 동작

`docker-entrypoint.sh` 가 컨테이너 부팅 시 다음을 수행:

1. `DATABASE_URL` 이 비어 있으면 곧장 CMD 실행
2. 아니면 `npx prisma migrate deploy` 가 성공할 때까지 최대 2분 재시도 (db 대기)
3. `SEED_ON_START=1` 이면 `node prisma/seed.js` 실행 (truncate-then-insert)
4. `exec node server.js`

### 헬스체크

compose 의 healthcheck 는 `GET /login` 200 으로 판정. 쿠버네티스에 올릴 경우 동일 경로를 readiness/liveness probe 의 `httpGet` 으로.

### 로그

stdout/stderr 만 사용. `docker compose logs -f wms` / `docker compose logs -f db`.

### 백업 / 복원 (Postgres)

```bash
# 백업
docker compose exec db pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB" > wms-backup-$(date +%F).sql

# 복원
docker compose exec -T db psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" < wms-backup-YYYY-MM-DD.sql
```

볼륨 자체 백업:
```bash
docker run --rm -v wms_pg_data:/data -v "$PWD":/backup alpine \
  tar czf /backup/wms_pg_data-$(date +%F).tgz -C /data .
```

### 시드 재실행

`seed.js` 는 **모든 테이블을 truncate-then-insert** 하므로 운영 데이터가 날아간다. 백업 후에만 실행.

```bash
docker compose exec wms node prisma/seed.js
```

### 마이그레이션

- 로컬: `npx prisma migrate dev --name <change>` → 생성된 SQL 을 커밋
- 운영: 새 이미지 빌드 후 컨테이너 재기동 시 entrypoint 가 `prisma migrate deploy` 로 idempotent 적용

### 트러블슈팅

| 증상 | 원인 / 해결 |
|---|---|
| 부팅 시 `AUTH_SECRET environment variable is not set` | `.env` 에 `AUTH_SECRET` 미설정 또는 32B 미만. `openssl rand -hex 32` 로 새로 생성 후 재기동 |
| `Prisma Client could not locate the Query Engine for runtime "linux-musl-openssl-3.0.x"` | `schema.prisma` 의 `binaryTargets` 에 `linux-musl-openssl-3.0.x` 포함 + `npx prisma generate` 재실행 후 이미지 재빌드 |
| `connect ECONNREFUSED db:5432` | compose `db` 가 아직 안 올라옴. healthcheck healthy 까지 wms 가 대기. 2분 넘게 같으면 `docker compose logs db` 로 db 로그 확인 |
| 부팅 시 `EACCES /app/...` | 호스트 볼륨 권한 문제. 컨테이너 user `nextjs(1001)` 가 쓸 수 있도록 권한 조정 |
| 모든 경로 404 | `proxy.ts` matcher 캐시. 로컬에선 `rm -rf .next && npm run build` |
| 수락/거절 시 외부 forward 실패 | `WMS_APPROVAL_WEBHOOK_URL` 가 잘못 설정. 로그 (`approval webhook failed`) 확인 |

---

## 개발 스크립트

| 스크립트 | 동작 |
|---|---|
| `npm run dev` | Next dev 서버 (Turbopack) |
| `npm run build` | `next build` (standalone 출력) |
| `npm start` | `next start` (build 후) — 컨테이너에서는 `node server.js` |
| `npm run lint` | ESLint |
| `npm run db:seed` | 시드 데이터 재적재 (`tsx prisma/seed.ts`) |
