# AAM

AAM은 **ssh 타입** 해결책을 받아 SSH 대상 서버에서 사전 점검(prechecks), 실행(actions), 롤백(rollback)을 수행하고 결과를 저장하는 Next.js 기반 서비스입니다.

해결책은 더 이상 n8n이 AAM으로 직접 보내지 않습니다. n8n은 **SRM(Solution Routing Module)** 으로 해결책을 보내고, SRM이 해결책의 `type` 값(`ssh`/`k8s`/…)에 따라 라우팅합니다.

- `type: "ssh"` → SRM이 AAM으로 위임 (이 서비스)
- `type: "k8s"` → SRM이 k3s 마스터 노드로 위임 (AAM 경유하지 않음)

## 주요 기능

- `POST /api/execute`: ssh 타입 실행 계획 수신 및 실행 (k8s 타입은 400 거부)
- `POST /api/rollback`: SRM이 위임한 ssh 타입 롤백 실행
- `GET /api/health`: 서비스 및 DB 상태 확인
- IP 기반 허용 목록과 Bearer 토큰을 이용한 인증 (SRM IP `10.0.2.42` 허용 필요)
- 위험 명령어 패턴 차단
- 실행/롤백 결과를 PostgreSQL에 저장 (`alert_logs.result`, `alert_logs.rollback_result`)
- `DRY_RUN` 모드로 실제 SSH 명령 없이 시뮬레이션 가능

기본 포트: `9000`

## 실행 흐름

```
요청 수신
  ↓
IP 및 Bearer 토큰 검증
  ↓
사전 점검(prechecks) 실행
  ↓
메인 액션(actions) 실행
  ↓
실패 시 롤백(rollback) 실행
  ↓
결과 저장 및 응답
```

## API

### POST /api/execute

- **설명**: 승인된 실행 계획 실행
- **인증**: Bearer 토큰 + IP 허용 목록
- **응답**: 200 (성공), 207 (부분 실패/롤백), 400+ (오류)

### POST /api/rollback

- **설명**: SRM이 위임한 ssh 타입 롤백 명령 실행
- **인증**: Bearer 토큰 + IP 허용 목록 (SRM 전용)
- **입력**: `{ alertId, alertLogId, targetHost, rollback: [{ id, command }] }`
- **응답**: 200 (롤백 성공), 207 (롤백 실패), 400+ (오류)
- **참고**: 롤백 허용 여부(`status` 게이트)는 SRM에서 검증된 뒤 호출됩니다.

### GET /api/health

- **설명**: 서비스 상태 확인
- **응답**: 서비스 및 DB 상태

## 개발

- Next.js 16
- TypeScript
- PostgreSQL
- SSH 연결: `ssh2`
- 데이터 검증: `zod`
- 로깅: `pino`
