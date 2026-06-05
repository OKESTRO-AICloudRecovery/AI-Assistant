# SRM (Solution Routing Module)

SRM은 n8n이 생성한 해결책(solution)을 **타입(`type`)에 맞게 라우팅**하고, WMS의 롤백 요청을 **원래 해결책을 적용한 실행기로 위임**하는 Next.js 기반 라우팅 모듈입니다.

배포 VM: `10.0.2.42` / 기본 포트: `9100`

## 라우팅 규칙

| `type` | 위임 대상 | 처리 방식 |
| ------ | --------- | --------- |
| `ssh`  | AAM (`/api/execute`, `/api/rollback`) | AAM이 SSH로 대상 호스트에서 명령 실행 |
| `k8s`  | k3s 마스터 노드 | SRM이 마스터에 SSH 접속해 `kubectl` 명령을 직접 실행 |

> 전제: **쿠버네티스 문제는 쿠버네티스 명령어로만 해결한다.** 따라서 k8s 해결책은 AAM을 거치지 않고 k3s 마스터에서 직접 실행됩니다.

새 타입 추가는 `lib/schema.ts`의 `SOLUTION_TYPES`와 `lib/router.ts`의 executor 레지스트리에 항목을 추가하는 것으로 끝납니다.

## API

### POST /api/routing

- **호출자**: n8n
- **인증**: Bearer 토큰 + IP 허용 목록
- **입력**:
  ```json
  {
    "alertId": 123,
    "alertLogId": 456,
    "decision": "approved",
    "type": "k8s",
    "approvedBy": "system",
    "approvedAt": "2026-05-29T00:00:00Z",
    "instance": "100.90.177.14:9100",
    "plan": {
      "version": "1.0",
      "prechecks": [{ "id": "p1", "command": "kubectl get pods -n app" }],
      "actions": [{ "id": "a1", "command": "kubectl rollout restart deploy/app -n app" }],
      "rollback": [{ "id": "r1", "command": "kubectl rollout undo deploy/app -n app" }]
    }
  }
  ```
  - `type: "ssh"` 인 경우 `instance` 또는 `targetHost` 필수.
- **응답**: `{ routedTo, target, result }` — 200(성공) / 207(부분 실패·롤백) / 502(위임 실패)

### POST /api/rollback

- **호출자**: WMS
- **인증**: Bearer 토큰 + IP 허용 목록
- **입력**:
  ```json
  {
    "alertId": 123,
    "alertLogId": 456,
    "rollback": [{ "id": "r1", "command": "kubectl rollout undo deploy/app -n app" }]
  }
  ```
- **동작**:
  1. `alerts.status` 조회 → `done`/`resolved` 일 때만 진행 (그 외 409).
  2. `alert_logs.result` 에서 원래 실행기(`type`/`targetHost`) 복원.
  3. 해당 실행기(ssh→AAM / k8s→k3s 마스터)로 롤백 위임.
- **응답**: 200(성공) / 207(롤백 실패) / 404(대상 없음) / 409(롤백 불가 상태) / 502(위임 실패)

> WMS는 해결책 적용 전(예: status가 `pending`) alert에 대해 롤백 버튼을 비활성화하고, SRM도 status 게이트로 한 번 더 차단합니다.

### GET /api/health

- 서비스 및 DB 상태 확인

## 흐름

```
n8n ──POST /api/routing──▶ SRM ──type=ssh──▶ AAM ──SSH──▶ target host
                              └──type=k8s─▶ k3s master (SSH + kubectl)

WMS ──POST /api/rollback─▶ SRM ─(status gate)→ 원 실행기로 롤백 위임
```

## 환경 변수

`.env.example` 참고. 주요 항목:

- `SRM_BEARER_TOKEN`, `SRM_ALLOWED_IPS` — 인바운드 인증(n8n/WMS)
- `AAM_BASE_URL`, `AAM_BEARER_TOKEN` — ssh 타입 위임용 AAM 접속
- `K3S_MASTER_HOST`, `K3S_SSH_*` — k8s 타입 위임용 k3s 마스터 SSH
- `K3S_HOST_KEY` — 마스터 SSH 호스트키 핀(SHA256 지문). 설정 시 MITM 방지로 호스트키 불일치 연결 거부. 비우면 검증 생략(경고). `ssh-keyscan -t ed25519 <MASTER> | ssh-keygen -lf -` 로 지문 확인
- `SRM_ROLLBACK_ALLOWED_STATUSES` — 롤백 허용 status (기본 `done,resolved`)
- `DATABASE_URL` — AAM과 공유하는 PostgreSQL

## 개발

- Next.js 16 / TypeScript / PostgreSQL(`pg`) / SSH(`ssh2`) / 검증(`zod`) / 로깅(`pino`)
- `DRY_RUN=true` 면 precheck를 제외한 명령을 실제 실행 없이 시뮬레이션
