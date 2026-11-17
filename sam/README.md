# SAM (Solution & Action Module)

SAM은 n8n이 생성한 해결책(solution)을 **타입(`type`)에 맞게 실행**하고, WMS의 롤백 요청을 **원래 해결책을 적용한 실행기로 위임**하는 Next.js 기반 단일 모듈입니다.

> 이전에는 라우팅/k8s 실행을 담당하는 **SRM**과 ssh 실행을 담당하는 **AAM** 두 서비스로 나뉘어 있었으나, 운영 단순화를 위해 하나(SAM)로 통합했습니다. 외부 접근 제한은 호스트 방화벽으로 수행합니다.

## 실행 규칙

| `type` | 실행 방식                                                         |
| ------ | --------------------------------------------------------------- |
| `node` (예전 이름 `ssh`) | 기본: 문제 노드(임의 호스트)에 **직접 SSH** 접속해 명령 실행. `ssh` 로 와도 같은 타입으로 받는다<br>`NODE_EXEC_MODE=agent`: 조치용 토큰으로 apiserver pods/proxy 를 거쳐 그 노드의 **node-action-agent** 가 실행 (에이전트를 못 찾으면 SSH) |
| `k8s`  | 기본: k3s 마스터 노드에 SSH 접속해 `kubectl` 명령 실행 (`{{NODE}}` 치환 지원, sudo 없는 `kubectl` 은 `sudo kubectl` 로 실행)<br>`K8S_EXEC_MODE=apiserver`: WMS 에 등록된 **조치용 토큰**으로 SAM 안에서 `kubectl` 실행 (토큰이 없는 클러스터는 SSH) |

## 흐름

```
n8n ──POST /api/routing──▶ SAM ──type=ssh──▶ SSH ──▶ target host
                              └──type=k8s─▶ k3s master (SSH + kubectl)               ← K8S_EXEC_MODE=ssh (기본)
                                          └▶ kubectl (SAM 안, 임시 kubeconfig) ──▶ 클러스터 apiserver
                                                                                     ← K8S_EXEC_MODE=apiserver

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
- `K8S_EXEC_MODE` — k8s 타입 실행 경로 `ssh`(기본) / `apiserver`
- `CLUSTER_SECRET_KEY` — apiserver 경로에서 WMS 접속정보(조치용 토큰) 복호화 키. WMS 와 같은 값 (없으면 `AUTH_SECRET`)
- `K8S_COMMAND_TIMEOUT_MS`(기본 120000) · `K8S_MAX_OUTPUT_BYTES`(기본 262144) · `K8S_SERVER_DRY_RUN`(기본 `false`) — apiserver 경로 전용
- `NODE_EXEC_MODE` — node 타입 실행 경로 `ssh`(기본) / `agent`. `NODE_AGENT_NAMESPACE`(기본 `node-action`) · `NODE_AGENT_PORT`(기본 9102) · `NODE_COMMAND_TIMEOUT_MS`(기본 120000) 는 agent 경로 전용
- `APPROVAL_MODE` — 승인 토큰 확인 `off`(기본) / `log` / `enforce`, `WMS_APPROVAL_PUBLIC_KEY` — WMS 서명 공개키(아래 승인 토큰)
- `SAM_COMMAND_FILTER` — 위험 명령 차단 필터 (기본 `false`)
- `SAM_ROLLBACK_ALLOWED_STATUSES` — 롤백 허용 status (기본 `done,resolved`)
- `DATABASE_URL` — alerts / alert_logs PostgreSQL

> 호스트키 핀(`SSH_KNOWN_HOSTS` / `K3S_HOST_KEY`)을 설정하면 MITM 방지로 호스트키 불일치 시 연결을 거부합니다. 지문: `ssh-keyscan -t ed25519 <host> | ssh-keygen -lf -`

## k8s apiserver 경로 (`K8S_EXEC_MODE=apiserver`)

마스터 SSH 대신 클러스터 apiserver 로 kubectl 을 실행한다 (설계: `design/EXECUTION-PATH.md` 2단계).

1. 알람의 `cluster` 라벨 → WMS `nodes`(kind = cluster, 알람 소유 계정) → `metadata.conn.actionTokenEnc` 복호화
   (MCP `common/cluster_conn.py` 와 같은 키 · 형식). 조회용 토큰(`tokenEnc`)은 쓰지 않는다
2. 호출마다 임시 디렉터리에 kubeconfig(0600)를 만들고 `sh -c` 로 명령을 실행한 뒤 디렉터리를 지운다
   - SAM 이 root 면 명령은 `nobody` 로 실행하고, 환경변수는 `PATH` · `HOME` · `KUBECONFIG` · `NODE_ENV` 만 넘긴다
   - `sudo kubectl` · `KUBECONFIG=… kubectl` 은 `kubectl` 로 실행한다 (권한은 조치용 토큰의 RBAC — `infra/rbac/sam-actor-rbac.yaml`)
   - 명령 하나 120초 상한, stdout · stderr 각 256KB 상한
3. 조치용 토큰을 못 찾으면(라벨 없음 · 미등록 · 복호화 실패) 그 요청은 SSH 경로로 실행하고, 결과 `execPathNote` 에 이유를 남긴다
4. 결과(`alert_logs.result`)의 `execPath` 가 실제로 쓴 경로(`apiserver` / `ssh`)다

켜기 — 클러스터에 `sam-actor` RBAC 를 적용하고 WMS 클러스터 접속정보에 조치용 토큰을 등록한 뒤, `.env.sam` 에

```bash
K8S_EXEC_MODE=apiserver
CLUSTER_SECRET_KEY=<WMS .env 와 같은 값>
# 처음 확인할 때만: 변경 명령을 건너뛰지 않고 apiserver 검증(--dry-run=server)만 받는다
DRY_RUN=true
K8S_SERVER_DRY_RUN=true
```

를 넣고 `docker compose up -d --no-deps sam`. 되돌리기는 `K8S_EXEC_MODE` 를 지우거나 `ssh` 로 바꾸고 같은 명령.

## node 에이전트 경로 (`NODE_EXEC_MODE=agent`)

노드에 SSH 대신 그 노드의 `node-action-agent`(DaemonSet)로 실행한다 (설계: `design/EXECUTION-PATH.md` 4단계, 에이전트: `node-action-agent/README.md`).

1. k8s apiserver 경로와 같은 방식으로 알람의 `cluster` 라벨 → WMS 조치용 토큰을 꺼낸다
2. 그 토큰으로 `kubectl -n node-action get pods -l app=node-action-agent` → 알람 `node` 라벨, 없으면 대상 호스트(이름 또는 IP)와
   `spec.nodeName` · `status.hostIP` 가 같은 Running · Ready 파드를 고른다
3. `kubectl create --raw /api/v1/namespaces/node-action/pods/<pod>:9102/proxy/v1/run -f -` 로 실행 요청.
   본문(`token` · `command` · `phase` · `timeoutSec`)은 stdin 으로만 넘긴다. 에이전트는 토큰이 sam-actor 인지 apiserver 로 확인한 뒤 실행
4. 명령 통제 · DRY_RUN(precheck 만 실행) 규칙과 결과 형식은 SSH 경로와 같다. 결과 `execPath` 가 `agent` / `ssh`, 에이전트를 못 쓰면 `execPathNote` 에 이유

켜기 — 클러스터에 `infra/daemonsets/node-action-agent.yaml` 을 적용하고(조치용 토큰은 k8s 경로와 같은 것), `.env.sam` 에
`NODE_EXEC_MODE=agent` 를 넣고 `docker compose up -d --no-deps --force-recreate sam`. 되돌리기는 그 줄을 지우고 같은 명령.

## 승인 토큰 (`APPROVAL_MODE`)

운영자가 WMS 에서 승인한 해결책의 단계만 실행되게 한다 (설계: `design/EXECUTION-PATH.md` 5단계 · 3-3).

- WMS 가 승인 · 롤백 때 Ed25519 로 서명한 토큰(`approval`)을 n8n 이 그대로 싣는다 — 형식 `v1.<payload>.<signature>`,
  payload 에 종류(execute / rollback) · alertId · alertLogId · cluster · 만료(10분) · **승인된 단계 목록 `[id, command]`**
- SAM 은 실행 전에 요청의 모든 단계가 그 목록에 그대로 있는지, 종류 · alertId · alertLogId · 서명 · 만료를 확인한다
  (n8n 이 의미 없는 rollback 을 비워도 승인된 것의 일부라 통과). 노드 해결책은 토큰과 단계 id 를 에이전트에도 넘겨 한 번 더 확인
- `off`(기본) 확인 안 함 → `log` 결과만 기록 → `enforce` 실패면 403. 만료 안에서 같은 토큰을 다시 쓰는 것은 막지 않는다

키 만들기(한 번, 비밀키는 WMS `.env` 에만):

```bash
openssl genpkey -algorithm ed25519 -out wms-approval.key
base64 -w0 wms-approval.key; echo                                # → WMS .env 의 WMS_APPROVAL_SIGNING_KEY
openssl pkey -in wms-approval.key -pubout | base64 -w0; echo     # → .env.sam 의 WMS_APPROVAL_PUBLIC_KEY · 에이전트 ConfigMap
```

## 개발

- Next.js 16 / TypeScript / PostgreSQL(`pg`) / SSH(`ssh2`) / 검증(`zod`) / 로깅(`pino`)
- `DRY_RUN=true` 면 precheck를 제외한 action/rollback 명령을 실제 실행 없이 시뮬레이션
  (apiserver 경로 + `K8S_SERVER_DRY_RUN=true` 면 단일 kubectl 변경 명령은 `--dry-run=server` 로 apiserver 검증까지)
- 이미지에 kubectl(v1.36.2, 공식 sha256 검증)이 들어 있다 — apiserver 경로 전용
