# MCP Server (Incident Response, HTTP transport)

클라우드 장애 대응 전주기 자동화를 위한 **MCP 서버 3종**입니다.
이기종 모니터링 데이터(Prometheus / Loki / Kubernetes)를 표준 JSON-RPC 2.0
인터페이스로 래핑하여, n8n(MCP Client)이 동일한 방식으로 호출할 수 있게 합니다.

> 이 버전은 논문 프로토타입(stdio)을 **운영 구성에 맞게 변형**한 것입니다.
> - **HTTP transport**: n8n과 MCP 서버가 **서로 다른 호스트**에 있으므로 HTTP/JSON-RPC로 통신합니다.
> - **읽기 전용(observation only)**: 실제 조치 실행은 MCP가 아니라 **SAM(Solution Action Module)** 이 별도의 조치용 계정(sam-actor)으로 대상 클러스터의 apiserver 를 거쳐 수행합니다. 따라서 K8s MCP의 `exec_pod_command`(Pod 내 명령 실행) Tool은 **제거**되었습니다.

> ## ⚠️ 멀티테넌트 전환 (중요)
> 이 MCP 배포 하나로 **여러 고객사 클러스터**를 다룹니다. 단일 backend 환경변수
> (`PROMETHEUS_URL`/`LOKI_URL`/`KUBECONFIG`)와 kubeconfig 파일 마운트는 **더 이상 쓰지 않습니다.**
> - 모든 tool 은 첫 인자로 `cluster`(고객사 클러스터명 = 알람 `cluster` 라벨)를 받습니다.
> - 접속정보(K8s/Prometheus/Loki)는 **WMS DB(`nodes`)에 고객사별로 암호화 저장**되며, MCP 가 `cluster`
>   인자로 조회·복호화합니다. **고객사 추가 = WMS 에 등록**(MCP 재배포 불필요).
> - 필요한 환경변수는 `DATABASE_URL`(WMS 와 동일 PostgreSQL) 과 `CLUSTER_SECRET_KEY`(WMS 와 동일 값) 둘뿐입니다.
> - k8s-mcp 는 호출 시점에 임시 kubeconfig 를 생성해 `kubectl` 을 실행하고 즉시 삭제합니다.
> - **Docker Compose 로 띄우는 전체 절차/운영은 [DOCKER_COMPOSE_GUIDE.md](./DOCKER_COMPOSE_GUIDE.md) 를 보세요.**
> 아래의 `make-kubeconfig.sh`/`KUBECONFIG`/`PROMETHEUS_URL` 기반 설명은 단일 backend 시절의 참고용입니다.
> (단, 고객사용 read-only K8s 토큰을 만드는 RBAC/SA 발급 절차는 그대로 유효하며, 그 값은 WMS 에 입력합니다.)

## 디렉토리 구조

```
mcp_server/
├── common/mcp_server.py     # MCP 베이스 프레임워크 (stdio + HTTP transport)
├── common/cluster_conn.py   # 멀티테넌트: WMS DB 접속정보 조회 + AES-256-GCM 복호화
├── prometheus_mcp/server.py # Prometheus MCP (포트 8081)
├── loki_mcp/server.py       # Loki MCP (포트 8082)
├── k8s_mcp/server.py        # Kubernetes MCP, read-only (포트 8083)
├── k8s_mcp/kubeconfig.py    # 고객사 접속정보 → 임시 kubeconfig 생성
├── node_diag_mcp/server.py  # Node-Diag MCP, read-only (포트 8084)
├── node_diag_mcp/nodeagent.py # 노드별 진단 agent 를 API server proxy 로 호출
# ※ 마스터에서 실행하는 K8s 매니페스트/스크립트는 infra/ 로 이동:
#     infra/rbac/mcp-readonly-rbac.yaml       (읽기 전용 RBAC + pods/proxy)
#     infra/rbac/make-kubeconfig.sh           (읽기 전용 kubeconfig 생성)
#     infra/daemonsets/node-diag-agent.yaml   (노드 진단 agent DaemonSet)
#   노드에 배포하는 진단 모듈(agent) "이미지"는 repo 루트 node-diag-agent/ 에 있음.
#   이 mcp_server 폴더는 MCP 서버 "이미지"만 담당(빌드→레지스트리→compose 로 컨테이너 기동).
├── Dockerfile               # amd64 멀티아키 빌드 (kubectl + pip 의존성 포함)
├── docker-compose.yml       # 서버별 컨테이너 4개
├── requirements.txt         # cryptography, psycopg
├── run_all.sh               # (로컬/단일 컨테이너) 4종 동시 기동 헬퍼
├── .env.example             # 환경변수 템플릿 (DATABASE_URL, CLUSTER_SECRET_KEY)
├── DOCKER_COMPOSE_GUIDE.md  # Compose 세팅 & 운영 가이드
└── README.md
```

의존성은 `requirements.txt` 의 `cryptography`(DB 복호화)·`psycopg`(PostgreSQL 조회) 둘뿐이며,
그 외는 Python 표준 라이브러리만 사용합니다. `k8s_mcp` 는 `kubectl` 바이너리가 필요합니다.
(Docker 이미지에 모두 포함됩니다.)

## Tool 구성

| 서버 | 포트 | Tool | 단계 |
|---|---|---|---|
| Prometheus MCP | 8081 | `get_firing_alerts`, `query_metric`, `query_metric_range`, `get_alert_rules`, `get_target_health` | 감지·분석·검증 |
| Loki MCP | 8082 | `query_logs`, `search_error_logs`, `get_log_labels`, `get_log_context` | 원인 분석 |
| Kubernetes MCP | 8083 | `list_pods`, `get_pod_logs`, `describe_resource`, `get_node_status`, `get_events` | 원인 분석(읽기 전용) |
| Node-Diag MCP | 8084 | `list_diag_nodes`, `filesystem_usage`, `disk_usage`, `largest_files`, `open_deleted_files`, `process_usage`, `kernel_messages`, `node_os_status`, `node_network_config` | 원인 분석(노드 OS·파일시스템, 읽기 전용) |

> **Node-Diag MCP 는 왜 필요한가.** Prometheus/Loki/K8s API 는 알람의 '증상'은 주지만,
> **노드에서만 얻을 수 있는 '원인'** 은 못 줍니다. 현재 alert rule 기준으로 각 tool 이 메우는 공백:
>
> | Alert | Prom/Loki/k8s 가 주는 것 | Node-Diag 가 추가로 주는 것 |
> |---|---|---|
> | `DiskAlmostFull` | 마운트 사용률% | 어느 디렉터리·파일(`disk_usage`/`largest_files`), inode(`filesystem_usage`), 삭제-후-오픈(`open_deleted_files`) |
> | `NodeHighCpu`/`NodeHighMemory` | 노드 총사용률 | **어느 프로세스**가 소모(`process_usage` by=cpu/mem) |
> | `PodOOMKilled` | OOMKilled 사실 | 커널 oom-killer 상세(`kernel_messages`) |
> | `NodeNotReady`/`NodeDown` | k8s 가 본 상태 | dmesg(`kernel_messages`), load·D-state·PID 고갈(`node_os_status`) |
> | `PodCrashLooping` | 재시작수·로그 | 커널 레벨 segfault/OOM(`kernel_messages`) |
> | `PodImagePullError` | 이벤트 메시지 | 노드 DNS/hosts/레지스트리 런타임 설정(`node_network_config`) |
> | `PvcAlmostFull` | PVC 사용률 | PV 마운트 경로 du/inode(`disk_usage`/`filesystem_usage`) |
>
> Node-Diag MCP 는 각 노드에 배포된 **read-only 진단 agent(DaemonSet)** 를 **Kubernetes API server
> 의 pods/proxy 로 경유 호출**합니다. SSH·NodePort·노드 IP 인벤토리가 필요 없고, 인증은 기존
> read-only kubeconfig 를 재사용합니다. 모든 tool 은 `cluster`(+`account`) 외에 **`node`(알람의 node
> 라벨)** 를 받습니다. agent 이미지/배포는 [node-diag-agent/README.md](../node-diag-agent/README.md).

---

# 세팅 가이드 (권한·네트워크 포함)

MCP 서버는 백엔드(Prometheus/Loki/K8s API)에 **요청을 보내는 쪽**이므로, 각 백엔드에 닿을 수 있는
**네트워크 도달성**과 **접근 권한**이 필요합니다. 백엔드별로 필요한 수준이 다릅니다.

## 0. 어디서 무엇을 하나 (작업 위치 요약)

| 작업 | 실행 위치 |
|---|---|
| Python·코드 배치, `kubectl` 설치, MCP 서버 기동 | **MCP 호스트** |
| 백엔드(9090/3100/6443)로의 방화벽/VPN 개방 | **MCP 호스트** 기준 아웃바운드 |
| K8s 읽기 전용 RBAC(`kubectl apply`) | **대상 클러스터의 마스터 노드** |
| 읽기 전용 kubeconfig 생성(`make-kubeconfig.sh`) | **대상 클러스터의 마스터 노드** |
| 생성한 kubeconfig 복사(`scp`) | 마스터 노드 → **MCP 호스트** |
| `KUBECONFIG`/`PROMETHEUS_URL` 등 환경변수 설정 | **MCP 호스트** |

> "MCP 호스트" = MCP 서버 3종을 실행하는 서버(논문 구성의 Oracle 서버에 해당). n8n과는 다른 호스트입니다.

## 1. [MCP 호스트] 사전 준비

```bash
# 1) 코드 배치
sudo mkdir -p /opt/mcp && sudo chown "$USER" /opt/mcp
# (이 저장소의 mcp_server/ 디렉토리를 /opt/mcp 로 복사)

# 2) Python 확인 (3.9+ 권장, 표준 라이브러리만 사용 → pip 설치 불필요)
python3 --version

# 3) kubectl 설치 (k8s_mcp가 사용). 클러스터 버전과 근접한 버전 권장.
ARCH=$(uname -m); case "$ARCH" in x86_64) ARCH=amd64;; aarch64|arm64) ARCH=arm64;; esac
curl -fsSLO "https://dl.k8s.io/release/$(curl -fsSL https://dl.k8s.io/release/stable.txt)/bin/linux/${ARCH}/kubectl"
sudo install -m 0755 kubectl /usr/local/bin/kubectl && rm kubectl
kubectl version --client
```

## 2. [MCP 호스트] 네트워크 도달성

MCP 호스트에서 각 백엔드로 **나가는 통신**이 열려 있어야 합니다(논문 구성은 Tailscale VPN 사용).

```bash
# 닿는지 먼저 확인 (인증과 무관하게 거부되면 방화벽/VPN 문제)
curl -s http://<prometheus>:9090/-/ready          # Prometheus
curl -s http://<loki>:3100/ready                  # Loki
curl -sk https://<master>:6443/version            # K8s API (TLS, 401이어도 "도달"은 된 것)
```

방화벽/보안그룹에서 **MCP 호스트 → 9090 / 3100 / 6443** 아웃바운드를 허용하세요.

## 3. Prometheus 권한

- Prometheus는 **기본적으로 인증이 없습니다.** URL만 닿으면 됩니다.
- 리버스 프록시 등으로 Basic Auth가 걸린 경우에만 `.env`에서 `PROMETHEUS_USERNAME/PASSWORD` 설정.

## 4. Loki 권한

- 단일 테넌트 Loki는 인증 없음. URL만 닿으면 됩니다.
- **멀티 테넌트**면 `LOKI_ORG_ID`(= `X-Scope-OrgID`) 필수, Basic Auth가 걸렸으면 `LOKI_USERNAME/PASSWORD`.

## 5. Kubernetes 권한 (RBAC) — 핵심

K8s MCP는 `kubectl`로 클러스터에 질의합니다. 필요한 동작은 전부 **읽기(get/list)** 뿐이므로
(조치는 SAM 이 별도의 조치용 계정 sam-actor 로 수행), **읽기 전용 ServiceAccount + ClusterRole** 하나면 충분합니다.
아래 a~d 순서로 진행합니다.

> 왜 admin kubeconfig를 그냥 복사하지 않나요? 최소 권한 원칙 때문입니다. 읽기 전용 SA를 쓰면
> MCP 호스트가 탈취돼도 클러스터를 변경/삭제할 수 없습니다.

### a. [마스터 노드] 읽기 전용 RBAC 적용

대상 클러스터의 **마스터(컨트롤플레인) 노드**에서, admin kubectl 권한으로:

```bash
# (RBAC 매니페스트는 infra/rbac/ 에 있다 — 마스터에서 infra 만 sparse-checkout 해도 포함됨)
kubectl apply -f infra/rbac/mcp-readonly-rbac.yaml
# k3s라면: sudo k3s kubectl apply -f infra/rbac/mcp-readonly-rbac.yaml
```

이 매니페스트가 만드는 것:
- Namespace `mcp`
- ServiceAccount `mcp-reader`
- ClusterRole `mcp-readonly` (pods/pods.log/nodes/events/services/deployments 등 **get,list**)
- ClusterRoleBinding (위 SA ↔ Role 연결)
- 장기 토큰 Secret `mcp-reader-token` (k8s 1.24+는 SA 토큰 자동 생성 안 하므로 명시 생성)

### b. [마스터 노드] 읽기 전용 kubeconfig 생성

여전히 **마스터 노드**에서:

```bash
chmod +x make-kubeconfig.sh
# API 서버 주소는 "MCP 호스트에서 도달 가능한" 주소로 지정해야 합니다.
# (k3s 기본값 https://127.0.0.1:6443 은 외부에서 접근 불가)
SERVER=https://<마스터-도달가능-IP>:6443 ./make-kubeconfig.sh
# → mcp-kubeconfig.yaml 생성 (mcp-reader SA 토큰 + 클러스터 CA 포함)
```

### c. [마스터 → MCP 호스트] kubeconfig 복사

```bash
scp mcp-kubeconfig.yaml <user>@<mcp-host>:/opt/mcp/mcp-kubeconfig.yaml
```

### d. [MCP 호스트] 적용 및 검증

```bash
export KUBECONFIG=/opt/mcp/mcp-kubeconfig.yaml
kubectl get nodes          # 노드가 보이면 RBAC/네트워크 정상
kubectl get pods -A        # Pod 목록 조회 가능
kubectl auth can-i create pods   # → "no" 가 정상 (읽기 전용 확인)
```

## 6. [MCP 호스트] 환경변수 정리

```bash
cd /opt/mcp
cp .env.example .env        # 값 수정 (PROMETHEUS_URL/LOKI_URL/KUBECONFIG 등)
set -a; . ./.env; set +a    # 현재 셸에 로드
```

---

# 실행

```bash
cd /opt/mcp
./run_all.sh                # prometheus:8081, loki:8082, k8s:8083 동시 기동
```

개별 실행:
```bash
python3 prometheus_mcp/server.py --http --port 8081
python3 loki_mcp/server.py        --http --port 8082
python3 k8s_mcp/server.py         --http --port 8083
```

> transport: `--http`(기본) / `--stdio`. 포트: `--port N` 또는 `MCP_HTTP_PORT`,
> 바인드 호스트: `MCP_HTTP_HOST`(기본 `0.0.0.0`).

상시 구동은 systemd 서비스로 등록하는 것을 권장합니다(재부팅/크래시 자동 복구).

# 동작 확인 (HTTP/JSON-RPC)

stdio와 달리 `initialize` 핸드셰이크 없이 곧바로 호출할 수 있습니다.

```bash
curl http://localhost:8081/health     # 상태 + 등록된 tool 목록

# Tool 목록
curl -X POST http://localhost:8081/ -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# Tool 실행 (Prometheus)
curl -X POST http://localhost:8081/ -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call",
       "params":{"name":"query_metric","arguments":{"query":"up"}}}'

# Tool 실행 (K8s, RBAC 검증 겸용)
curl -X POST http://localhost:8083/ -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call",
       "params":{"name":"get_node_status","arguments":{}}}'
```

응답의 `result.content[0].text`에 실제 결과(JSON 문자열)가 담깁니다. 권한/네트워크 문제가 있으면
이 text에 `Error executing ...` 메시지가 들어오므로 원인 파악이 쉽습니다.

# n8n 연동

n8n 워크플로우([../n8n/AI_Assistant_ReAct_MCP.json](../n8n/AI_Assistant_ReAct_MCP.json))의
`ReActInit` / `ReActRecreateInit` 노드 상단 `MCP_SERVERS` 주소를 이 서버들의 실제 호스트로 수정하세요.

```js
const MCP_SERVERS = {
  prometheus: 'http://<mcp-host>:8081',
  loki:       'http://<mcp-host>:8082',
  k8s:        'http://<mcp-host>:8083',
};
```

# 보안 참고

- 이 서버들은 **읽기 전용 조회**만 노출하지만, 모니터링/클러스터 데이터에 접근하므로
  **공개망에 노출하지 말고** VPN(예: Tailscale) 또는 사설망 내부에서만 접근되게 하세요.
  현재 MCP HTTP 엔드포인트에는 별도 인증이 없습니다(포트에 닿는 누구나 조회 가능).
- K8s 권한은 위 읽기 전용 SA로 제한하고, admin kubeconfig를 MCP 호스트에 두지 마세요.
- 실제 변경/조치는 전부 SAM이 승인된 플랜에 대해서만 조치용 계정(sam-actor)으로 수행합니다(MCP와 분리).
