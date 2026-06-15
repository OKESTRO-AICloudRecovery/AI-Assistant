# 호스트 레지스트리 기반 빌드·배포 가이드

로컬 Mac(arm)에서 `linux/amd64` 이미지를 빌드해 **호스트(amd)의 로컬 Docker 레지스트리**로 push 하고,
호스트에서 그 이미지를 pull 해 전체 스택을 띄우는 절차를 정리한 문서다.

- **빌드 / push** : 로컬 Mac (buildx 크로스 빌드)
- **레지스트리 / 실행** : 호스트 (registry:2 컨테이너 + docker compose)

관련 파일
- `registry-compose.yml` : 호스트 레지스트리(registry:2) 정의
- `docker-compose.yml` : 전체 스택(db / wms / sam / prometheus-mcp / loki-mcp / k8s-mcp)
- `Dockerfile` : MCP 이미지 정의 (수정 불필요)

---

## 구조 한눈에

```
[로컬 Mac]                              [호스트 (amd)]
  buildx --platform linux/amd64         ┌─────────────────────────────┐
  -t <HOST_IP>:5000/mcp-server:1.0.0    │ registry:2  (:5000)         │
  -t <HOST_IP>:5000/mcp-server:latest   │   └ mcp-server:1.0.0,latest │
  --push  ───────────────────────────▶ │                             │
                                        │ docker compose up -d        │
                                        │   prometheus-mcp ─┐         │
                                        │   loki-mcp        ├ pull    │
                                        │   k8s-mcp        ─┘ localhost:5000/mcp-server:latest
                                        │   db / wms / sam            │
                                        └─────────────────────────────┘
```

- MCP 3개 컨테이너는 **같은 이미지 1개를 공유**하고 `command` 로 각자 담당 server.py 만 실행한다.
  (이미지를 서버별로 쪼개지 않는다 — 빌드/transfer 1회로 충분)
- 레지스트리 repository 경로는 `mcp-server` 로 동일하므로, push 할 때 `<HOST_IP>:5000/...`,
  pull 할 때 `localhost:5000/...` 로 호스트 부분만 달라도 **같은 이미지**다.

---

## 0단계 — (최초 1회) 로컬 Mac 에 insecure 레지스트리 등록 ⚠️ 필수

로컬에서 호스트 레지스트리로 push 하면 HTTP 통신이라, 등록하지 않으면 다음 에러가 난다.
`http: server gave HTTP response to HTTPS client`

**Docker Desktop → Settings → Docker Engine** 의 JSON 에 추가 후 **Apply & Restart**:

```json
{
  "insecure-registries": ["<HOST_IP>:5000"]
}
```

- `<HOST_IP>` : 호스트의 실제 IP (예: `10.0.0.5`) 또는 도메인.
- 호스트 자신은 `localhost:5000` 으로 접근하므로 insecure 설정이 **필요 없다**.

### 통신 조건 정리
같은 망에 있고 아래 3가지가 충족되면 push/pull 이 된다.
1. (로컬) daemon.json 에 `<HOST_IP>:5000` insecure 등록
2. 두 머신이 같은 네트워크에서 호스트 IP 로 통신 가능
3. **호스트 방화벽/보안그룹에서 5000 포트 오픈** ← 자주 빠뜨림

---

## 1단계 — 호스트에서 레지스트리 기동 (최초 1회)

```bash
# 호스트
docker compose -f registry-compose.yml up -d
curl -s http://localhost:5000/v2/_catalog      # {"repositories":[]} 면 정상
```

push 된 이미지는 `registry_data` 볼륨에 보존되어 재시작/리부트에도 유지된다.
레지스트리는 앱과 수명이 분리돼 있어, 앱을 `down` 해도 이미지는 남는다.

---

## 2단계 — 로컬에서 빌드 + push (버전 태그 + latest 동시)

```bash
# 로컬 Mac, mcp_server 폴더에서. 버전 태그와 latest 를 한 번에 push.
docker buildx build \
  --platform linux/amd64 \
  -t <HOST_IP>:5000/mcp-server:1.0.0 \
  -t <HOST_IP>:5000/mcp-server:latest \
  --push .
```

- 다음 릴리스부터는 버전만 올린다: `:2.0.0` + `:latest`, `:3.0.0` + `:latest` …
- 이전 버전(`1.0.0`, `2.0.0` …)은 레지스트리에 **영구 보존**되어 롤백에 쓸 수 있고,
  `latest` 는 항상 최신을 가리키므로 `docker-compose.yml` 은 **수정할 필요가 없다**.

push 확인:
```bash
curl -s http://<HOST_IP>:5000/v2/mcp-server/tags/list
# {"name":"mcp-server","tags":["1.0.0","latest"]}
```

> 참고: custom `docker-container` 빌더를 쓰면 buildkit 자체에 insecure 레지스트리를
> 따로 알려줘야 한다(`--config buildkitd.toml`). Docker Desktop 기본 빌더는 daemon.json 의
> insecure-registries 설정을 그대로 사용하므로 추가 설정이 필요 없다.

---

## 3단계 — 호스트에서 앱 스택 기동

```bash
# 호스트, mcp_server 폴더에서. .env / .env.sam 준비 필요
cp .env.example .env        # 최초 1회. DATABASE_URL / CLUSTER_SECRET_KEY 등 채우기
docker compose up -d
```

`docker-compose.yml` 의 MCP 이미지 기본값이 `localhost:5000/mcp-server:latest` 라
별도 설정 없이 호스트 레지스트리에서 pull 한다.
호스트에서 `localhost` 대신 IP 로 참조하려면 `.env` 에 다음을 추가한다.

```bash
MCP_IMAGE=127.0.0.1:5000/mcp-server:latest
```

---

## 이미지 갱신 (재배포) 루프

```bash
# 1) 로컬: 코드 수정 후 새 버전으로 빌드 + push
docker buildx build --platform linux/amd64 \
  -t <HOST_IP>:5000/mcp-server:2.0.0 \
  -t <HOST_IP>:5000/mcp-server:latest \
  --push .

# 2) 호스트: 최신 이미지 받아서 재기동
docker compose pull && docker compose up -d
```

- `docker compose pull` 은 레지스트리의 `latest` **digest** 를 로컬 캐시와 비교해
  다르면 새로 받아온다 → `rmi` 없이도 갱신된다.
- 실행 중인 컨테이너의 이미지는 "사용 중" 이라 `docker rmi ...:latest` 가 거부될 수 있으니,
  굳이 `rmi → pull` 하지 말고 `pull → up -d` 를 쓴다. `up -d` 는 이미지가 바뀐 컨테이너만 재생성한다.

### 특정 버전으로 롤백
```bash
# 호스트 .env 에서 latest 대신 버전을 고정
MCP_IMAGE=localhost:5000/mcp-server:1.0.0
docker compose up -d
```

---

## 자주 겪는 문제

| 증상 | 원인 / 해결 |
|---|---|
| `http: server gave HTTP response to HTTPS client` | 로컬 daemon.json 에 `insecure-registries` 미등록. 0단계 수행 후 Docker 재시작 |
| push 시 connection timeout | 호스트 5000 포트 미개방(방화벽/보안그룹) 또는 IP 오기입 |
| `pull` 했는데 옛 코드 그대로 | `latest` 가 아직 안 올라갔거나, `up -d` 를 안 함. tags/list 로 push 확인 후 `pull && up -d` |
| `no matching manifest for linux/amd64` | 빌드 시 `--platform linux/amd64` 누락(로컬이 arm 이라 arm64 로 올라감) |
| 레지스트리 용량 증가 | 오래된 태그 삭제 후 `registry garbage-collect` 실행 (REGISTRY_STORAGE_DELETE_ENABLED=true 필요) |

---

## 빠른 참조 (cheat sheet)

```bash
# 호스트: 레지스트리 (최초 1회)
docker compose -f registry-compose.yml up -d

# 로컬: 빌드 + push
docker buildx build --platform linux/amd64 \
  -t <HOST_IP>:5000/mcp-server:<버전> -t <HOST_IP>:5000/mcp-server:latest --push .

# 호스트: 기동 / 갱신
docker compose up -d
docker compose pull && docker compose up -d

# 레지스트리 확인
curl -s http://<HOST_IP>:5000/v2/_catalog
curl -s http://<HOST_IP>:5000/v2/mcp-server/tags/list
```
