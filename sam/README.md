# SAM (Solution & Action Module)

SAM은 n8n이 생성한 해결책(solution)을 **타입(`type`)에 맞게 실행**하고, WMS의 롤백 요청을 **원래 해결책을 적용한 실행기로 위임**하는 Next.js 기반 단일 모듈입니다.

> 이전에는 라우팅/k8s 실행을 담당하는 **SRM**과 ssh 실행을 담당하는 **AAM** 두 서비스로 나뉘어 있었으나 하나(SAM)로 통합했습니다.
> 실행 경로도 SSH 를 걷어내고 **대상 클러스터의 apiserver 하나**로 모았습니다 (설계: `design/EXECUTION-PATH.md`).
> 외부 접근 제한은 호스트 방화벽으로 수행합니다.

## 실행 규칙

| `type` | 실행 방식 |
| ------ | --------- |
| `k8s`  | 알람 클러스터의 **조치용 토큰**(sam-actor)으로 SAM 안에서 `kubectl` 실행 → apiserver 직접 호출 (`{{NODE}}` 치환 지원) |
| `node` (예전 이름 `ssh`) | 같은 토큰으로 apiserver pods/proxy 를 거쳐 문제 노드의 **node-action-agent** 가 실행. `ssh` 로 와도 같은 타입으로 받는다 |

조치용 토큰이나 그 노드의 준비된 에이전트를 찾지 못하면 **실행하지 않고**, 단계마다 `SKIPPED` 와 이유(`실행하지 않음: …`)를 남긴다
(실행 결과 `overallStatus: FAILED`, 롤백은 `ROLLBACK_FAILED`).

## 흐름

```
n8n ──POST /api/routing──▶ SAM ─(승인 토큰 확인)─┬ k8s : kubectl (SAM 안, 임시 kubeconfig) ──▶ 클러스터 apiserver
                                                 └ node: kubectl create --raw …/pods/<agent>:9102/proxy/v1/run
                                                         ──▶ apiserver ──▶ node-action-agent (해당 노드, nsenter)

WMS ──POST /api/rollback─▶ SAM ─(status gate · 승인 토큰 확인)→ 원 실행기로 롤백 위임
```

## 엔드포인트

- `GET  /api/health` — 상태 + DB 연결 확인
- `POST /api/routing` — n8n 해결책 실행 (node / k8s)
- `POST /api/rollback` — WMS 롤백 (alerts.status 게이트 후 원 실행기로 위임)

## 환경 변수

`.env.example` 참고. 주요 항목:

- `SAM_BEARER_TOKEN`, `SAM_ALLOWED_IPS` — 인바운드 인증(n8n/WMS)
- `CLUSTER_SECRET_KEY` — WMS 클러스터 접속정보(조치용 토큰) 복호화 키. WMS 와 같은 값 (없으면 `AUTH_SECRET`)
- `K8S_COMMAND_TIMEOUT_MS`(기본 120000) · `K8S_MAX_OUTPUT_BYTES`(기본 262144) · `K8S_SERVER_DRY_RUN`(기본 `false`) — k8s 타입
- `NODE_AGENT_NAMESPACE`(기본 `node-action`) · `NODE_AGENT_PORT`(기본 9102) · `NODE_COMMAND_TIMEOUT_MS`(기본 120000) — node 타입
- `APPROVAL_MODE` — 승인 토큰 확인 `off`(기본) / `log` / `enforce`, `WMS_APPROVAL_PUBLIC_KEY` — WMS 서명 공개키(아래 승인 토큰)
- `SAM_COMMAND_FILTER` — 위험 명령 차단 필터 (기본 `false`)
- `SAM_ROLLBACK_ALLOWED_STATUSES` — 롤백 허용 status (기본 `done,resolved`)
- `DATABASE_URL` — alerts / alert_logs PostgreSQL

## k8s 타입 — apiserver 에 kubectl

1. 알람의 `cluster` 라벨 → WMS `nodes`(kind = cluster, 알람 소유 계정) → `metadata.conn.actionTokenEnc` 복호화
   (MCP `common/cluster_conn.py` 와 같은 키 · 형식). 조회용 토큰(`tokenEnc`)은 쓰지 않는다
2. 호출마다 임시 디렉터리에 kubeconfig(0600)를 만들고 `sh -c` 로 명령을 실행한 뒤 디렉터리를 지운다
   - SAM 이 root 면 명령은 `nobody` 로 실행하고, 환경변수는 `PATH` · `HOME` · `KUBECONFIG` · `NODE_ENV` 만 넘긴다
   - `sudo kubectl` · `KUBECONFIG=… kubectl` 은 `kubectl` 로 실행한다 (권한은 조치용 토큰의 RBAC — `infra/rbac/sam-actor-rbac.yaml`)
   - 명령 하나 120초 상한, stdout · stderr 각 256KB 상한
3. 결과(`alert_logs.result`)에 `execPath: apiserver` · `cluster` (못 찾았으면 `error`)

## node 타입 — node-action-agent

노드에 SSH 하지 않고 그 노드의 `node-action-agent`(DaemonSet)가 실행한다 (에이전트: `node-action-agent/README.md`).

1. k8s 타입과 같은 방식으로 알람의 `cluster` 라벨 → WMS 조치용 토큰을 꺼낸다
2. 그 토큰으로 `kubectl -n node-action get pods -l app=node-action-agent` → 알람 `node` 라벨, 없으면 대상 호스트(이름 또는 IP)와
   `spec.nodeName` · `status.hostIP` 가 같은 Running · Ready 파드를 고른다
3. `kubectl create --raw /api/v1/namespaces/node-action/pods/<pod>:9102/proxy/v1/run -f -` 로 실행 요청.
   본문(`token` · `command` · `phase` · `timeoutSec` · `stepId` · `approval`)은 stdin 으로만 넘긴다.
   에이전트는 토큰이 sam-actor 인지 apiserver 로 확인하고(승인 토큰도 확인) 실행
4. 명령 통제 · DRY_RUN(precheck 만 실행) 규칙과 결과 형식은 k8s 타입과 같다. 결과에 `execPath: agent` · `agentPod` (못 찾았으면 `error`)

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

- Next.js 16 / TypeScript / PostgreSQL(`pg`) / 검증(`zod`) / 로깅(`pino`)
- `DRY_RUN=true` 면 precheck를 제외한 action/rollback 명령을 실제 실행 없이 시뮬레이션
  (k8s 타입 + `K8S_SERVER_DRY_RUN=true` 면 단일 kubectl 변경 명령은 `--dry-run=server` 로 apiserver 검증까지)
- 이미지에 kubectl(v1.36.2, 공식 sha256 검증)이 들어 있다 — k8s 실행 · 노드 에이전트 호출에 쓴다
