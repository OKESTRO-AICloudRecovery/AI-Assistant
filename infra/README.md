# k3s Monitoring Stack

k3s 클러스터의 메트릭·로그·알람 인프라 매니페스트.

## 구성

| 컴포넌트 | 역할 | 형태 |
|---|---|---|
| Prometheus | 메트릭 수집 / 알람 룰 평가 | Deployment |
| Alertmanager | 알람 라우팅 (→ n8n webhook) | Deployment |
| Loki | 로그 저장 | Deployment |
| promtail | 노드 로그 수집 | DaemonSet |
| Grafana | 메트릭·로그 시각화 | Deployment |
| kube-state-metrics | k8s 리소스 상태 메트릭화 | Deployment |
| node-exporter | 노드 OS 메트릭 | DaemonSet |
| node-diag-agent | 노드 파일시스템 on-demand 진단 (df/du/inode/deleted, read-only) | DaemonSet |
| node-action-agent | SAM 노드 해결책 실행 (nsenter, sam-actor 토큰 확인 후) | DaemonSet (`node-action` 네임스페이스) |

## 알람 흐름

```
Prometheus → Alertmanager → n8n → AI Agent → WMS 승인 → SAM 조치
                                                         ├ k8s : apiserver 로 kubectl (sam-actor 토큰)
                                                         └ node: apiserver pods/proxy → node-action-agent
```

## 디렉토리

```
base/         네임스페이스
daemonsets/   node-exporter, promtail, node-diag-agent, node-action-agent
monitoring/   Loki, Prometheus, Alertmanager, Grafana, KSM
rbac/         K8s MCP 읽기 전용 RBAC(+pods/proxy) + kubeconfig 생성 스크립트, SAM 조치용 RBAC(sam-actor) (마스터에서 실행)
audit/        apiserver 감사 로그 정책 + k3s 설정 조각 (마스터 k3s 설정에 복사, kubectl apply 대상 아님)
fault-test/   장애 유발 테스트 매니페스트
```

> **apiserver 감사 로그** 는 SAM 조치(sam-actor 요청)를 클러스터 쪽에서도 남깁니다.
> 적용 · 확인 · 되돌리기는 [audit/README.md](audit/README.md) 참고 (마스터 k3s 재시작 1회).

> **node-diag-agent** 는 `df`/`du` 로 안 보이는 노드 파일시스템 '현재 상태'를 read-only 로
> 조회하는 진단 모듈입니다. node-diag-mcp 가 Kubernetes API server 의 pods/proxy 로 호출합니다.
> 이미지 빌드·배포는 [node-diag-agent/README.md](../node-diag-agent/README.md) 참고
> (RBAC 에 `pods/proxy` get 권한이 추가되어 있습니다).

---

## 사설 레지스트리(10.0.2.41:5000)에서 이미지 pull 하기 — k3s insecure registry 설정

`node-diag-agent` DaemonSet 은 사내 레지스트리 `10.0.2.41:5000` 에 push 된 이미지를 pull 한다.
이 레지스트리는 **HTTP(평문)** 이라, 노드의 컨테이너 런타임이 이를 신뢰(insecure registry)하지
않으면 다음과 같이 `ImagePullBackOff` 로 실패한다.

```
http: server gave HTTP response to HTTPS client
```

k3s 는 containerd 를 쓰므로 `docker` 데몬 설정이 아니라 **`registries.yaml`** 로 등록한다.

### 1) registries.yaml 배치 (server + 모든 agent 노드)

모든 노드(마스터 포함)의 `/etc/rancher/k3s/registries.yaml` 에 아래를 작성한다. 파일이 없으면 새로 만든다.

> **sudo 필요.** `/etc/rancher/k3s/` 는 root 소유라 일반 사용자로는 쓰기가 안 된다.
> `sudo vi /etc/rancher/k3s/registries.yaml` 로 편집하거나, 아래처럼 `sudo tee` 로 한 번에 작성한다.
> "파일이 없다(No such file or directory)" 가 뜨면 상위 디렉터리가 없는 것이니 먼저 만든다
> (`sudo vi`/`sudo tee` 는 파일 자체는 자동 생성하므로 `touch` 는 불필요).

```bash
# 디렉터리가 없을 때만 (k3s 설치 노드면 보통 이미 존재)
sudo mkdir -p /etc/rancher/k3s

sudo tee /etc/rancher/k3s/registries.yaml >/dev/null <<'EOF'
mirrors:
  "10.0.2.41:5000":
    endpoint:
      - "http://10.0.2.41:5000"     # http:// 로 명시해야 평문 HTTP 로 접속(핵심)
configs:
  "10.0.2.41:5000":
    tls:
      insecure_skip_verify: true    # 자체 인증서/HTTP 대비. 평문이면 endpoint 만으로도 충분하나 안전차원
EOF
```

> 인증(basic auth)을 건 레지스트리라면 `configs` 아래에 `auth: { username, password }` 를 추가한다.
> 현재 `registry:2` 는 인증 없이 떠 있으므로 불필요.

### 2) k3s 재시작 (설정 반영)

`registries.yaml` 은 서비스 재시작 시점에만 로드되므로, 파일 작성 후 **그 노드에서 active 인 유닛**을
restart 한다. 어느 쪽이 도는지는 `systemctl status k3s` / `systemctl status k3s-agent` 로 확인한다
(master 는 보통 `k3s`, 워커는 `k3s-agent`).

```bash
# server(마스터) 노드에서 k3s 가 active 이면
sudo systemctl restart k3s
```

```bash
# agent(워커) 노드에서 k3s-agent 가 active 이면
sudo systemctl restart k3s-agent
```

> restart 하면 그 노드의 파드가 잠깐(수 초) 재연결된다. 운영 트래픽에 민감하면 노드별로 순차 진행한다.

### 3) 사전 조건 체크리스트

1. 워커노드에서 레지스트리까지 **네트워크 도달** 가능해야 한다: `curl -s http://10.0.2.41:5000/v2/_catalog`
2. 레지스트리 호스트 방화벽/보안그룹에서 **5000 포트 오픈** (자주 빠뜨림)
3. `node-diag-agent` 는 DaemonSet 이라 **모든 노드**(master 42 / worker-mnt 43 / worker-svc 44)에서 pull 한다.
   따라서 위 1)·2) 단계(파일 작성 + active 유닛 restart)를 **모든 노드에 각각** 적용해야 한다.
   한 노드라도 빠지면 그 노드에 스케줄된 파드가 `ImagePullBackOff` 로 뜬다.
4. `/etc/rancher/k3s/` 디렉터리가 없으면 먼저 `sudo mkdir -p /etc/rancher/k3s` (1단계 참고).

### 4) pull 검증

```bash
# 아무 노드에서 (k3s 내장 crictl)
sudo k3s crictl pull 10.0.2.41:5000/node-diag-agent:1.0.2
sudo k3s crictl images | grep node-diag-agent
```

### RKE2 / Rancher UI 인 경우

- **RKE2** : 경로만 다르다 → `/etc/rancher/rke2/registries.yaml`, 재시작은 `rke2-server` / `rke2-agent`.
- **Rancher(Provisioning)** : 클러스터 생성/편집 시 **Registries** 항목 또는 `Cluster Configuration → Registry`
  에 위와 동일한 mirror/insecure 설정을 넣으면 Rancher 가 각 노드의 `registries.yaml` 을 자동 배포한다.
  이미 떠 있는 클러스터는 위의 파일을 직접 배치하고 재시작하는 방식이 가장 확실하다.

---

## master 노드에서 `infra` 폴더만 git 연결하기 (sparse-checkout)

전체 레포(`AI-Assistant`)를 받지 않고, 마스터 노드에는 **`infra/` 디렉토리만** 체크아웃해
`kubectl apply` 로 매니페스트를 배포하고 `git pull` 로 갱신만 받고 싶을 때 사용한다.
Git 의 **partial clone + sparse-checkout(cone 모드)** 를 쓴다.

### 최초 1회 — infra 만 클론

```bash
# master 노드
git clone --filter=blob:none --no-checkout https://github.com/ketiops/AI-Assistant.git
cd AI-Assistant
git sparse-checkout init --cone
git sparse-checkout set infra
git checkout main            # 배포 브랜치 (개발본은 dev)
```

- `--filter=blob:none` : 파일 blob 을 지연 다운로드 → 필요한 것만 받아 가볍다.
- `--no-checkout` + `sparse-checkout set infra` : 워킹트리에 `infra/` 만 나타난다.
- 결과: `AI-Assistant/infra/...` 만 존재하고, 나머지 wms/sam/mcp_server 등은 체크아웃되지 않는다.

### 갱신

```bash
cd AI-Assistant
git pull                     # infra 변경분만 받아온다
```

### 배포 대상 확대/축소

```bash
git sparse-checkout list           # 현재 포함 경로 확인
git sparse-checkout set infra n8n  # 예) n8n 도 추가로 받기
git sparse-checkout disable        # 전체 레포로 되돌리기
```

### 배포

```bash
kubectl apply -f infra/base/00-namespace.yaml
kubectl apply -f infra/monitoring/
kubectl apply -f infra/daemonsets/
kubectl apply -f infra/rbac/
```

### 인증 설정 (private 레포 — 한 번 설정하면 다시 안 물어보도록)

private 레포라 clone/pull 에 인증이 필요하다. **토큰을 URL 에 직접 박지 말고** 아래 둘 중 하나로
자격증명을 한 번만 등록해 이후 프롬프트가 안 뜨게 한다.

#### 방식 A — HTTPS + PAT + credential store

GitHub 비밀번호 인증은 폐지됐으므로 **PAT(Personal Access Token)** 가 필요하다.

1. GitHub → Settings → Developer settings → Personal access tokens 에서 발급.
   - Fine-grained 권장: *Repository access* = `ketiops/AI-Assistant`, *Contents: **Read-only*** (clone/pull 은 읽기면 충분).
   - 발급된 토큰 문자열 복사(한 번만 표시됨).
2. credential helper 를 영구 저장 모드로 설정(= "다시 안 묻게" 하는 핵심):

```bash
git config --global credential.helper store
```

3. 최초 clone 시 프롬프트에 입력하면 그때 `~/.git-credentials` 에 저장된다.
   - **Username**: GitHub 아이디  /  **Password**: 발급한 **PAT** (로그인 비번 아님)
   - 평문 저장이므로 서버에선 read-only 토큰 + 파일 권한 제한:

```bash
chmod 600 ~/.git-credentials
```

> 잠깐만 캐시하려면 `store` 대신 `git config --global credential.helper 'cache --timeout=3600'`
> (1시간 메모리 캐시). "계속 안 묻게"가 목적이면 `store` 를 쓴다.

#### 방식 B — SSH Deploy Key (서버에 가장 안전·영구, 권장)

이 레포에만 한정된 read-only 키를 노드에 두는 방식. 토큰 평문 저장을 피할 수 있다.

```bash
ssh-keygen -t ed25519 -C "k3s-master-infra" -f ~/.ssh/id_ed25519 -N ""
cat ~/.ssh/id_ed25519.pub    # 출력값을 GitHub 레포 Settings → Deploy keys → Add (write access 체크 안 함)
```

등록 후 clone URL 을 SSH 로 바꾼다(키가 있으면 프롬프트 없음):

```bash
git clone --filter=blob:none --no-checkout git@github.com:ketiops/AI-Assistant.git
```

이후 `sparse-checkout` 단계는 위 "최초 1회" 와 동일하다.
