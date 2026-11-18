# node-action-agent

SAM 이 승인된 **노드 해결책**(`solution_type = node`)을 노드에 SSH 로 접속하지 않고 실행하게 하는 에이전트.
대상 클러스터의 모든 노드에 DaemonSet 으로 배포한다 (`infra/daemonsets/node-action-agent.yaml`, 설계: `design/EXECUTION-PATH.md` 4단계).

```
SAM ─(kubectl, 조치용 토큰)→ 클러스터 apiserver pods/proxy ─→ node-action-agent (그 노드)
                                                              └─ nsenter 로 호스트에서 실행
```

## 동작

- `POST /v1/run` `{token, command, phase?, timeoutSec?}` → `{status, stdout, stderr, exitCode, durationSeconds, node}`
  - 명령이 실패해도 HTTP 200 — `status` · `exitCode` 로 구분 (SAM 단계 결과와 같은 형식)
  - 400 잘못된 요청 · 401 토큰 없음/무효 · 403 허용되지 않은 주체 · 429 동시 실행 초과 · 503 토큰 확인 불가
- `GET /healthz` → 200 `{ok, node, runAs}`. `RUN_AS_USER` 계정이나 `runuser` 가 그 노드에 없으면 503 `{ok: false, reason}`
  (60초마다 다시 확인). readinessProbe 가 이걸 보므로 그 노드 파드는 Ready 에서 빠지고, SAM 은 그 노드의 해결책을 실행하지 않고 이유를 남긴다
- 실행: `nsenter -t 1 -m -u -i -n -p --` 로 호스트에 들어가 `RUN_AS_USER` 계정의 로그인 셸(`runuser -l`)로, 비어 있으면 root 의 `sh -c` 로 실행
  - 지금 운영은 `RUN_AS_USER=sm` — 예전 SSH 실행기와 같은 계정이라 해결책 작성 규칙(sudo 는 필요할 때만)이 그대로 맞다
  - 계정은 클러스터(DaemonSet)마다 정한다. 기존 운영 계정을 쓰려면 모든 노드에 같은 이름 · 로그인 셸 · 비밀번호 없는 sudo 가 있어야 하고,
    비우면 root — 이때 해결책의 `sudo …` 는 노드에 sudo 가 있어야 하고, NFS root_squash 경로는 root 가 거절될 수 있다.
    SAM 이나 AI 는 계정을 고를 수 없다
  - 시간 상한(기본 120초, 최대 `MAX_TIMEOUT`)을 넘으면 프로세스 그룹째 종료하고 exitCode 124
  - stdout · stderr 각각 `MAX_OUTPUT_BYTES` 까지만, 동시 실행 `MAX_CONCURRENT` 개까지
  - 명령은 이 컨테이너의 cgroup 안에서 돈다 — DaemonSet 의 `resources.limits` 가 해결책 명령의 상한

## 안전

- **인증**: 본문의 `token`(sam-actor ServiceAccount 토큰)을 apiserver `SelfSubjectReview` 로 확인해
  `ALLOWED_USERNAMES`(기본 `system:serviceaccount:sam:sam-actor`)일 때만 실행한다.
  apiserver 를 거치지 않고 파드 IP 로 직접 들어온 요청도 같은 확인을 거친다. 확인에 성공한 토큰만 60초 기억한다
- 이 파드의 ServiceAccount 에는 RBAC 를 붙이지 않는다 (SelfSubjectReview 는 보낸 토큰의 권한으로 호출)
- 외부 포트 없음 (hostPort · NodePort 없음). sam-actor 의 pods/proxy create 권한은 `node-action` 네임스페이스에만
- 로그(JSON 한 줄)에는 명령 앞부분 · 단계 · 종료 코드만 남기고 토큰은 남기지 않는다
- **승인 토큰**(5단계): `APPROVAL_MODE` 가 `log` · `enforce` 면 본문의 `approval`(WMS 가 Ed25519 로 서명한 토큰)에
  실행할 단계의 `[stepId, command]` 가 그대로 있는지 · 서명 · 만료를 확인한다. `enforce` 면 실패 시 403.
  sam-actor 토큰을 가진 쪽이 SAM 을 거치지 않고 임의 명령을 보내는 경우를 막는다. 설정은 ConfigMap `node-action-approval`:

  ```bash
  sudo kubectl -n node-action create configmap node-action-approval \
    --from-literal=APPROVAL_MODE=log --from-literal=WMS_APPROVAL_PUBLIC_KEY=<공개키 PEM 을 base64 한 줄로>
  sudo kubectl -n node-action rollout restart ds/node-action-agent
  ```

## 환경변수

| 이름 | 기본값 | 설명 |
|---|---|---|
| `NODE_NAME` | | 노드 이름 (Downward API) |
| `AGENT_PORT` | `9102` | 수신 포트 |
| `ALLOWED_USERNAMES` | `system:serviceaccount:sam:sam-actor` | 실행을 허용할 주체 (쉼표 구분) |
| `RUN_AS_USER` | (root) | 호스트에서 명령을 실행할 계정 |
| `DEFAULT_TIMEOUT` / `MAX_TIMEOUT` | `120` / `600` | 시간 상한 초 (기본값은 최대값 이하로 맞춤) |
| `MAX_OUTPUT_BYTES` | `262144` | stdout · stderr 각각 상한 |
| `MAX_COMMAND_LENGTH` | `4000` | 명령 길이 상한 |
| `MAX_CONCURRENT` | `2` | 동시 실행 상한 |
| `APISERVER_URL` / `APISERVER_CA` | in-cluster | 토큰 확인에 쓸 apiserver 와 CA |
| `APPROVAL_MODE` | `off` | 승인 토큰 확인 `off` / `log` / `enforce` (ConfigMap `node-action-approval`) |
| `WMS_APPROVAL_PUBLIC_KEY` | | WMS 서명 공개키 (Ed25519 PEM 을 base64 한 줄로) |

## 빌드 · 배포

Python 표준 라이브러리와 cryptography(승인 토큰 검증) 하나를 쓴다. 이 Mac 에서 amd64 로 빌드해 레지스트리에 올린다.

```bash
cd node-action-agent
docker buildx build --builder desktop-linux --platform linux/amd64 \
  -t 10.0.2.41:5000/node-action-agent:1.1.0 --push .
```

마스터에서 (레지스트리 pull 설정은 `infra/README.md` 의 registries.yaml 참고 — node-diag-agent 와 같다):

```bash
sudo kubectl apply -f infra/daemonsets/node-action-agent.yaml
sudo kubectl -n node-action get pods -o wide
```

SAM 은 노드 해결책을 늘 이 에이전트로 실행한다 — 그 노드에 준비된 에이전트가 없으면 실행하지 않고 이유를 남긴다 (`sam/README.md`).
