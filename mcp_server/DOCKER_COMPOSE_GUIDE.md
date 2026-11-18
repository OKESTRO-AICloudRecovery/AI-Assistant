# MCP 서버 Docker Compose 세팅 & 운영 가이드 (멀티테넌트)

Prometheus / Loki / Kubernetes / Node-Diag 4개 MCP 서버를 **서버별 컨테이너 4개**로 띄우고 운영하는
방법을 정리한다. n8n(ReAct Agent)이 이 서버들의 Tool을 호출한다.

이 MCP 배포 하나로 **여러 고객사의 클러스터**를 다룬다. tool 호출 시 받은 `cluster` 인자로
WMS DB(`nodes` 테이블)에서 그 고객사의 접속정보(K8s/Prometheus/Loki)를 복호화해 접근한다.

```
                         ┌─ prometheus-mcp :8081 ─┐
 n8n ─(cluster=고객사)─▶  │  loki-mcp       :8082  │
                         │  k8s-mcp        :8083  │
                         │  node-diag-mcp  :8084  │
                         └───────────┬────────────┘
                                     ▼  cluster 로 접속정보 조회 + 복호화
                              WMS PostgreSQL (nodes.metadata, AES-256-GCM)
                                     │
                ┌────────────────────┼────────────────────┐
                ▼ (고객사 A)          ▼ (고객사 B)           ▼ ...
        PromA/LokiA/K8sA      PromB/LokiB/K8sB
```

- 세 컨테이너는 **같은 이미지(`mcp-server:latest`)** 를 공유하고, `command` 로 각자 담당 서버만 실행한다.
- 컨테이너가 분리되어 **개별 재시작·개별 로그·개별 healthcheck** 가 가능하다.
- kubeconfig 파일 마운트는 **없다.** k8s-mcp 는 고객사 접속정보로 호출 시점에 임시 kubeconfig 를
  만들어 `kubectl` 을 실행하고 즉시 삭제한다.
- **고객사 추가 = WMS 에 cluster 노드 등록**. MCP 재배포가 필요 없다.
- 이미지는 buildx 로 배포 대상(amd64) 아키텍처를 지정해 빌드한다.

---

## 1. 사전 준비

### 1-1. 고객사 접속정보를 WMS 에 등록

각 고객사 클러스터에 대해 WMS 의 **클러스터 자동 가져오기**에서 다음을 입력해 저장한다
(접속정보 저장 ON). MCP 는 이 값을 읽어 동작한다.

- **클러스터 이름** — 알람의 `cluster` 라벨과 동일. 이게 곧 MCP tool 의 `cluster` 인자.
- **K8s**: API URL + 읽기 전용 Bearer 토큰 (+ CA 또는 TLS 검증 건너뛰기)
- **Prometheus URL** (선택) + Basic Auth
- **Loki URL** (선택) + Org ID / Basic Auth

> 읽기 전용 K8s 토큰 발급 방법은 WMS '클러스터 자동 가져오기' 화면의 가이드(SA + `kubectl create token`)를 따른다.

### 1-2. 환경변수 파일 준비

```bash
cp .env.example .env
```

`.env` 에 두 가지만 설정한다.

| 변수 | 필수 | 설명 |
|---|---|---|
| `DATABASE_URL` | ✅ | WMS 와 동일한 PostgreSQL. `nodes` 테이블 read 권한이면 충분 (read-only 계정 권장). Prisma 형식(`?schema=public`) 그대로 가능. |
| `CLUSTER_SECRET_KEY` | ✅ | **WMS 와 바이트 단위로 동일**한 값. WMS 가 전용 키 없이 `AUTH_SECRET` 에서 파생한다면 그 `AUTH_SECRET` 값을 여기에 넣는다. |
| `MCP_HTTP_HOST` | ⬜ | 기본 `0.0.0.0` (변경 불필요) |

> `CLUSTER_SECRET_KEY` 가 WMS 와 다르면 복호화가 실패한다(InvalidTag). 이게 1순위 점검 대상이다.

---

## 2. 빌드 & 기동

> compose 파일에는 아키텍처(platform)를 지정하지 않는다. **빌드 시점에 `docker buildx`로
> 대상 아키텍처를 직접 지정**한 뒤, compose 는 빌드된 이미지를 실행만 하도록 한다.
> 배포 대상 서버가 **amd64** 이므로 항상 `--platform linux/amd64` 로 빌드한다.

### 2-1. buildx 로 amd64 이미지 빌드

```bash
# (최초 1회) buildx 빌더 생성·사용 — 이미 있으면 생략
docker buildx create --use --name mcpbuilder 2>/dev/null || docker buildx use mcpbuilder

# amd64 이미지로 빌드하여 로컬 docker 이미지로 적재(--load)
docker buildx build \
  --platform linux/amd64 \
  --tag mcp-server:latest \
  --load \
  .
```

- `--load` : 빌드 결과를 로컬 `docker images` 에 적재한다(단일 플랫폼일 때만 가능).
- arm64 맥에서 빌드해도 위 명령은 **amd64 이미지**를 만든다. (pip 의존성·kubectl·베이스 모두 amd64)
- 빌드 후 확인: `docker image inspect mcp-server:latest --format '{{.Architecture}}'` → `amd64`

> 이번 버전부터 이미지에 Python 의존성(`cryptography`, `psycopg`)이 포함된다. (DB 복호화용)

### 2-2. 기동

```bash
# 위에서 만든 mcp-server:latest 이미지를 그대로 실행 (compose 는 빌드하지 않음)
docker compose up -d

# 상태 확인 (4개 컨테이너 모두 healthy 가 될 때까지 약 15~30초)
docker compose ps
```

`prometheus-mcp` / `loki-mcp` / `k8s-mcp` / `node-diag-mcp` 네 컨테이너의 `STATUS` 가 모두
`Up (healthy)` 가 되면 정상이다.

> `docker compose up -d --build` 를 쓰면 compose 가 **빌드 머신 아키텍처**로 빌드하므로,
> arm64 맥에서는 amd 서버에서 못 도는 이미지가 만들어진다. 반드시 2-1 의 buildx 빌드를 먼저 하고
> `docker compose up -d`(--build 없이) 로 실행한다.

### (선택) 이미지를 amd 서버로 옮겨 실행

```bash
docker save mcp-server:latest | gzip > mcp-server.tar.gz
scp mcp-server.tar.gz user@<amd서버>:~
# amd 서버에서:
docker load < mcp-server.tar.gz && docker compose up -d
```

---

## 3. 동작 확인 (health check)

```bash
curl http://localhost:8081/health   # Prometheus MCP
curl http://localhost:8082/health   # Loki MCP
curl http://localhost:8083/health   # Kubernetes MCP
curl http://localhost:8084/health   # Node-Diag MCP
```

각 응답에 `"status": "ok"` 와 등록된 `tools` 목록이 나오면 서버는 정상이다.
(health 는 DB 접근과 무관 — 실제 조회는 아래 tool 호출로 확인한다.)

### Tool 직접 호출 테스트 (JSON-RPC) — `cluster` 인자 필수

모든 tool 은 첫 인자로 `cluster`(WMS 에 등록한 고객사 클러스터명)를 받는다.

```bash
# 등록된 Tool 목록 (cluster 불필요)
curl -s -X POST http://localhost:8081/ \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq

# firing 알람 조회 — 고객사 지정
curl -s -X POST http://localhost:8081/ \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call",
       "params":{"name":"get_firing_alerts","arguments":{"cluster":"company-a","state":"firing"}}}' | jq

# 다른 고객사 K8s Pod 목록
curl -s -X POST http://localhost:8083/ \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call",
       "params":{"name":"list_pods","arguments":{"cluster":"company-b"}}}' | jq
```

서로 다른 `cluster` 값으로 각기 다른 고객사 backend 결과가 나오면 멀티테넌트 동작이 정상이다.

---

## 4. 운영 명령어

service 이름: `prometheus-mcp` / `loki-mcp` / `k8s-mcp` (전체 대상은 service 생략)

| 작업 | 명령 |
|---|---|
| 전체 로그 팔로우 | `docker compose logs -f` |
| 특정 서버 로그 | `docker compose logs -f loki-mcp` |
| 최근 100줄 | `docker compose logs --tail=100 prometheus-mcp` |
| 전체 재시작 | `docker compose restart` |
| 특정 서버만 재시작 | `docker compose restart k8s-mcp` |
| 중지(컨테이너 제거) | `docker compose down` |
| 중지(컨테이너 유지) | `docker compose stop` |
| 코드 수정 후 재배포 | buildx 재빌드(2-1) 후 `docker compose up -d` |
| 컨테이너 셸 진입 | `docker compose exec k8s-mcp bash` |
| 헬스 상태만 확인 | `docker inspect --format '{{.State.Health.Status}}' k8s-mcp` |

> 각 컨테이너는 독립적이다. 한 서버가 죽어도 나머지는 계속 동작하며, 죽은 컨테이너만
> `restart: unless-stopped` 정책으로 자동 재기동된다.
>
> 접속정보는 30초 캐시된다. WMS 에서 고객사 conn 을 바꾼 직후 즉시 반영하려면 해당 컨테이너를
> `docker compose restart <service>` 한다.

---

## 5. n8n 연동

n8n 의 MCP Client(HTTP transport) 노드에서 아래 주소를 사용하고, tool 호출 인자에 `cluster` 를 넣는다.

| MCP | n8n 이 **같은 docker 네트워크**일 때 | n8n 이 **외부 호스트**일 때 |
|---|---|---|
| Prometheus | `http://prometheus-mcp:8081` | `http://<MCP호스트IP>:8081` |
| Loki | `http://loki-mcp:8082` | `http://<MCP호스트IP>:8082` |
| Kubernetes | `http://k8s-mcp:8083` | `http://<MCP호스트IP>:8083` |
| Node-Diag | `http://node-diag-mcp:8084` | `http://<MCP호스트IP>:8084` |

- `cluster` 인자에는 **알람 페이로드의 `cluster` 라벨**을 그대로 전달하면 된다 (WMS 등록 이름과 동일).
- Node-Diag tool 은 추가로 **`node`(알람의 node 라벨)** 를 받는다. agent(DaemonSet) 배포는 [node-diag-agent/README.md](../node-diag-agent/README.md) 참고.
- 같은 네트워크로 붙이려면 n8n 컨테이너를 이 compose 에 합치거나 외부 네트워크를 공유한다.
- 외부 호스트라면 MCP 호스트의 방화벽/보안그룹에서 `8081-8084` 인바운드를 **n8n IP 에 한해** 허용한다.

---

## 6. 트러블슈팅

### 모든 tool 이 "복호화 실패(InvalidTag)" 를 반환
- `CLUSTER_SECRET_KEY` 가 WMS 와 다르다. WMS 의 `CLUSTER_SECRET_KEY`(없으면 `AUTH_SECRET`)와
  **정확히 동일한 값**을 `.env` 에 넣고 `docker compose up -d` 로 재기동한다.

### "cluster '...' 를 찾을 수 없습니다"
- WMS 에 동일 이름의 cluster 노드가 없다. 알람 `cluster` 라벨과 WMS 등록 이름이 문자열로 일치하는지 확인.

### "... 에 prometheus/loki 접속정보가 설정돼 있지 않습니다"
- 해당 고객사 cluster 노드에 Prometheus/Loki URL 이 저장돼 있지 않다. WMS 에서 그 고객사에 URL 을 등록한다.

### DB 접속 오류 / 컨테이너 unhealthy
```bash
docker compose logs --tail=200 prometheus-mcp
docker compose exec prometheus-mcp python3 -c "import os;print(os.environ.get('DATABASE_URL'))"
```
- MCP 호스트에서 PostgreSQL 로 네트워크가 닿는지, 자격증명/DB명이 맞는지 확인.

### k8s tool 에러
- API 서버 주소가 `127.0.0.1` 로 저장돼 있으면 MCP 컨테이너에서 접근 불가 → WMS 에 마스터의
  **도달 가능한 IP**(`https://<IP>:6443`)로 다시 등록.
- 토큰 권한 부족이면 read-only SA 토큰을 재발급해 WMS 에 갱신.

### `.env` 없이 `up` 실행 시 에러
- compose 가 `env_file: .env` 를 요구한다. `cp .env.example .env` 를 먼저 수행.

### 포트 충돌
- 8081~8084 가 이미 쓰이면 `docker-compose.yml` 의 `ports` **좌측** 값을 변경(예: `"18081:8081"`).

---

## 7. 보안 권장 사항

- MCP 포트(8081-8084)는 인증이 없다. **외부에 직접 노출하지 말고** n8n IP 로만 접근을 제한한다.
- MCP 의 DB 계정은 **`nodes` 테이블 read 전용**으로 최소화한다.
- `CLUSTER_SECRET_KEY` 는 고객사 토큰을 복호화하는 키다. WMS 와 동일 값이며, 유출 시 모든 고객사
  자격증명이 위험하므로 시크릿 매니저/`.env` 권한 관리에 주의한다.
- 고객사 토큰은 **읽기 전용**이다. 실제 조치/변경은 MCP 가 아니라 SAM 모듈이 별도의 조치용 토큰(sam-actor)으로 수행한다 (k8s-mcp 는 관찰 전용).
- `.env` 는 비밀정보이므로 git 에 커밋하지 않는다. (`.gitignore` 확인)
