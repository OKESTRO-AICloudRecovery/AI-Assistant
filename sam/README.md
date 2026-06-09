# SAM (Solution & Action Module)

SAM은 n8n이 생성한 해결책(solution)을 **타입(`type`)에 맞게 실행**하고, WMS의 롤백 요청을 **원래 해결책을 적용한 실행기로 위임**하는 Next.js 기반 단일 모듈입니다.

> 이전에는 라우팅/k8s 실행을 담당하는 **SRM**과 ssh 실행을 담당하는 **AAM** 두 서비스로 나뉘어 있었으나, 운영 단순화를 위해 하나(SAM)로 통합했습니다. 외부 접근 제한은 호스트 방화벽으로 수행합니다.

## 실행 규칙

| `type` | 실행 방식                                                         |
| ------ | --------------------------------------------------------------- |
| `ssh`  | 문제 노드(임의 호스트)에 **직접 SSH** 접속해 명령 실행          |
| `k8s`  | k3s 마스터 노드에 SSH 접속해 `kubectl` 명령 실행 (`{{NODE}}` 치환 지원) |

## 흐름

```
n8n ──POST /api/routing──▶ SAM ──type=ssh──▶ SSH ──▶ target host
                              └──type=k8s─▶ k3s master (SSH + kubectl)

WMS ──POST /api/rollback─▶ SAM ─(status gate)→ 원 실행기로 롤백 위임
```

## 엔드포인트

- `GET  /api/health` — 상태 + DB 연결 확인
- `POST /api/routing` — n8n 해결책 실행 (ssh / k8s)
- `POST /api/rollback` — WMS 롤백 (alerts.status 게이트 후 원 실행기로 위임)

## 환경 변수

`.env.example` 참고. 주요 항목:

- `SAM_BEARER_TOKEN`, `SAM_ALLOWED_IPS` — 인바운드 인증(n8n/WMS)
- `SSH_USER`, `SSH_KEY_PATH`, `SSH_KNOWN_HOSTS`, `SSH_STRICT_HOST_KEY` — ssh 타입(문제 노드 직접 접속)
- `K3S_MASTER_HOST`, `K3S_SSH_*`, `K3S_HOST_KEY`, `K3S_COMMAND_PREFIX` — k8s 타입(k3s 마스터)
- `SAM_COMMAND_FILTER` — 위험 명령 차단 필터 (기본 `false`)
- `SAM_ROLLBACK_ALLOWED_STATUSES` — 롤백 허용 status (기본 `done,resolved`)
- `DATABASE_URL` — alerts / alert_logs PostgreSQL

> 호스트키 핀(`SSH_KNOWN_HOSTS` / `K3S_HOST_KEY`)을 설정하면 MITM 방지로 호스트키 불일치 시 연결을 거부합니다. 지문: `ssh-keyscan -t ed25519 <host> | ssh-keygen -lf -`

## 개발

- Next.js 16 / TypeScript / PostgreSQL(`pg`) / SSH(`ssh2`) / 검증(`zod`) / 로깅(`pino`)
- `DRY_RUN=true` 면 precheck를 제외한 action/rollback 명령을 실제 실행 없이 시뮬레이션
