# node-diag-agent

고객사 클러스터의 각 노드에 **DaemonSet** 으로 배포되는 **read-only 노드 진단 모듈**입니다.
현재 alert rule 의 문제들이 발생했을 때, Prometheus/Loki/K8s API 로는 확인할 수 없는
'노드에서만 얻을 수 있는 원인 정보'를 수집합니다.

## 무엇을 하나

우리쪽 `node-diag-mcp` 가 **Kubernetes API server 의 pods/proxy** 를 통해 이 agent 를 호출하면,
agent 는 아래를 **읽기 전용**으로 수행해 JSON 으로 돌려줍니다.

| 엔드포인트 | 하는 일 | 대응 alert |
|---|---|---|
| `GET /df` | 파일시스템별 사용률 + inode (`df` + `df -i`) | DiskAlmostFull, PvcAlmostFull |
| `GET /du?path=&depth=` | 디렉터리 용량 분해 (`du -x -B1 --max-depth`) | DiskAlmostFull |
| `GET /topfiles?path=&top=` | 가장 큰 파일 top N | DiskAlmostFull |
| `GET /deleted` | 삭제됐지만 열려있어 공간 회수 안 되는 파일 (`/proc/<pid>/fd`) | DiskAlmostFull |
| `GET /proctop?by=cpu\|mem&top=` | CPU/메모리 상위 **프로세스** (`/proc` 파싱) | NodeHighCpu, NodeHighMemory |
| `GET /kmsg?filter=&lines=` | 커널 링버퍼 `dmesg` (oom-killer/segfault/I-O 오류) | PodOOMKilled, PodCrashLooping, NodeNotReady |
| `GET /nodestat` | load·uptime·메모리 + 프로세스 상태(D/Z)·PID 고갈 | NodeNotReady, NodeDown |
| `GET /netcfg` | 노드 DNS/hosts/컨테이너 런타임 레지스트리 설정 | PodImagePullError |
| `GET /healthz` | 상태 확인 | — |

## 왜 이 방식인가 (SSH 대비)

- **인바운드 포트 불필요**: agent 는 외부에 포트를 열지 않습니다. 접근은 API server proxy 로만
  이뤄지고, 접근 통제는 기존 read-only RBAC(`pods/proxy` get)가 담당합니다.
- **노드 IP 인벤토리 불필요**: DaemonSet 이라 신규 노드도 자동 커버. private IP 여도 됩니다.
- **자격증명 스프롤 없음**: 우리쪽이 SSH 키를 보관하지 않습니다(멀티테넌시에서 단일 유출 →
  전 고객 사고를 막음). 인증은 이미 있는 고객사별 kubeconfig 를 재사용합니다.
- **임의 명령 실행 아님**: 셸을 열지 않고 고정 op allowlist 만 실행하며, 경로는 호스트 루트
  하위로 검증하고 depth·출력 크기·timeout 에 상한을 둡니다.

## 안전 모델

- 호스트를 **read-only hostPath** 로만 마운트(`/`→`/host/root`, `/proc`→`/host/proc`).
  root 로 실행하지만 마운트가 읽기 전용이라 **호스트에 쓰기가 불가능**합니다.
- root 로 도는 이유: `du` 로 root 소유 디렉터리(`/var/lib/docker` 등)를 순회하고,
  다른 프로세스의 `/proc/<pid>/fd` 를 조회하려면 read 권한이 필요하기 때문입니다.
- `privileged: false`, `allowPrivilegeEscalation: false`, capability 는 전부 drop 하고
  **`SYSLOG` 하나만 add** 합니다(`dmesg` 가 `kernel.dmesg_restrict=1` 에서 커널 링버퍼를
  읽기 위한 read-only 권한). `hostPID: true` 는 삭제-후-오픈 파일·프로세스 조회에만 씁니다.

## 1) 이미지 빌드 & 레지스트리 푸시

레지스트리(`registry:2`)는 호스트 **10.0.2.122:5000** 에서 평문 HTTP 로 뜹니다.

> ⚠️ 이 레지스트리는 HTTP(비-TLS)입니다. push 하는 Mac 의 Docker 는 `10.0.2.122:5000` 을
> **insecure registry** 로 신뢰해야 합니다 (Docker Desktop → Settings → Docker Engine 의
> `"insecure-registries": ["10.0.2.122:5000"]`, 저장 후 재시작).
>
> 또한 buildx **container 드라이버**는 이 데몬 설정을 물려받지 못해 `--push` 가 HTTP 레지스트리에
> 실패합니다. 그래서 `--load`(로컬 적재) 후 `docker push`(데몬 경유) 순서로 올립니다.

```bash
cd node-diag-agent

# amd64 노드용: 로컬 적재 후 데몬으로 push
docker buildx build --platform linux/amd64 \
  -t 10.0.2.122:5000/node-diag-agent:1.0.0 --load .
docker push 10.0.2.122:5000/node-diag-agent:1.0.0

# 확인
curl -s http://10.0.2.122:5000/v2/node-diag-agent/tags/list
```

> arm64(k3s/라즈베리파이) 노드가 섞여 있으면 각 아키텍처로 빌드해 같은 태그로 push 하거나,
> 사설/폐쇄망이면 고객사 내부 레지스트리에 미러링하고 아래 DaemonSet 의 `image` 를 그 경로로 바꾸세요.

## 2) 대상 클러스터에 배포 (연동 절차)

마스터 노드에서 순서대로 apply 합니다.

```bash
# a. 읽기 전용 RBAC (기존 것에 pods/proxy 권한이 추가돼 있음)
sudo kubectl apply -f infra/rbac/mcp-readonly-rbac.yaml

# b. (노드가 10.0.2.122:5000 을 insecure registry 로 신뢰하도록) — k3s 예시
#    /etc/rancher/k3s/registries.yaml 에 아래를 넣고 sudo systemctl restart k3s
#      mirrors:
#        "10.0.2.122:5000":
#          endpoint: ["http://10.0.2.122:5000"]
#    (이 파일이 곧 node_network_config 가 읽어 이미지 pull 문제를 진단하는 대상)

# c. 진단 agent DaemonSet (매니페스트 image 는 10.0.2.122:5000/node-diag-agent:1.0.0)
sudo kubectl apply -f infra/daemonsets/node-diag-agent.yaml

# d. 확인 (노드 수만큼 Running 이어야 함)
kubectl -n monitoring get pods -l app=node-diag-agent -o wide
```

WMS 에 이미 등록된 K8s 접속정보(apiUrl+token)를 그대로 재사용하므로, **backend 접속정보를
추가로 등록할 필요는 없습니다.** 배포만 하면 `node-diag-mcp` 가 즉시 사용합니다.

## 파일

```
node-diag-agent/
├── agent.py       # read-only 진단 HTTP 서비스 (Python 표준 라이브러리만)
├── Dockerfile     # python:3.11-slim (du/df 포함, pip 의존성 없음)
└── README.md
```
