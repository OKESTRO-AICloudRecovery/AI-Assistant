# SRM (Solution Routing Module)

SRM은 n8n이 생성한 해결책(solution)을 **타입(`type`)에 맞게 라우팅**하고, WMS의 롤백 요청을 **원래 해결책을 적용한 실행기로 위임**하는 Next.js 기반 라우팅 모듈입니다.

## 라우팅 규칙

| `type` | 위임 대상                             | 처리 방식                                            |
| ------ | ------------------------------------- | ---------------------------------------------------- |
| `ssh`  | AAM (`/api/execute`, `/api/rollback`) | AAM이 SSH로 대상 호스트에서 명령 실행                |
| `k8s`  | k3s 마스터 노드                       | SRM이 마스터에 SSH 접속해 `kubectl` 명령을 직접 실행 |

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
