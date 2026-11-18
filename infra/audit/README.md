# apiserver 감사 로그 (마스터 노드)

k3s apiserver 가 받은 요청을 마스터 노드의 파일에 남긴다. SAM 조치를 SAM 쪽 기록(WMS 실행 결과)과 별개로
클러스터 쪽에서도 남기려는 것이다 — 안전장치 6계층 "결과 기록"의 apiserver 감사 로그.

- 마스터(10.0.2.42)에만 적용한다. 워커 · apphost · SAM · WMS · n8n 은 바뀌지 않는다.
- `kubectl apply` 대상이 아니다. 아래 두 파일을 마스터의 k3s 설정 위치에 복사하고 k3s 를 재시작한다.

| 파일 | 마스터 위치 | 내용 |
|---|---|---|
| `audit-policy.yaml` | `/etc/rancher/k3s/audit-policy.yaml` | 무엇을 얼마나 자세히 남길지 |
| `k3s-config-audit.yaml` | `/etc/rancher/k3s/config.yaml.d/audit.yaml` | 정책 위치 · 로그 위치 · 크기 상한 (k3s 가 apiserver 옵션으로 넘긴다) |

로그는 `/var/log/k3s-audit/audit.log` 에 쌓인다. 한 줄이 요청 하나(JSON)이고, root 만 읽을 수 있다.
파일이 100MB 가 되면 새 파일로 넘기고, 넘긴 파일은 10개 · 365일까지 둔다(최대 약 1.1GB).

## 남기는 것

| 누구 | 요청 | 남기는 내용 |
|---|---|---|
| sam-actor (SAM 조치용 계정) | 변경 (patch · delete · create …) | 누가 · 언제 · 어디서 · 무엇 · 결과 코드 + **요청 본문** (예: rollout restart 의 패치, scale 의 replicas). 서버 dry-run 은 requestURI 에 `dryRun=All` |
| sam-actor | 조회 · rollout status · 노드 에이전트 호출(pods/proxy) | 누가 · 언제 · 어디서 · 무엇 · 결과 코드. 에이전트로 가는 본문에는 sam-actor 토큰이 들어 있어서 본문은 남기지 않는다 |
| 그 밖의 계정 (관리자 · 컨트롤러 · Chaos Mesh 등) | 변경 · exec · port-forward | 누가 · 언제 · 어디서 · 무엇 · 결과 코드. exec 로 실행한 명령은 requestURI 에 들어 있다 |
| 모두 | 조회 · 헬스체크 · lease · 이벤트 · kubelet 상태 갱신 · 인증/권한 확인 대행 · Chaos Mesh 리더 선출 | 남기지 않는다 |

- 응답 본문은 어떤 요청도 남기지 않는다(Deployment 전체 · 새로 발급된 토큰 등이 들어갈 수 있다). Secret 은 sam-actor 요청이라도 본문을 남기지 않는다.
- 요청 본문에는 SAM 이 보낸 내용만 들어간다. `rollout undo` 처럼 파드 템플릿을 통째로 보내는 명령은 템플릿 전체(env 값 포함)가 남는다.
- 권한 밖 시도도 남는다 — RBAC 거절은 403, kube-system 보호 정책(ValidatingAdmissionPolicy) 거절은 422.
- 정상적인 sam-actor 요청의 출발지(`sourceIPs`)는 두 곳이다. 이 밖의 출발지가 보이면 토큰이 SAM 밖에서 쓰인 것이다.
  - SAM 이 도는 apphost(10.0.2.41) — SAM 의 kubectl
  - node-action-agent 파드 IP(10.42.x.x) — 에이전트가 받은 토큰을 확인하는 SelfSubjectReview
- 노드에서 실행한 명령과 출력은 지금처럼 WMS 실행 결과와 에이전트 로그(`sudo kubectl -n node-action logs …`)에서 본다.

## 적용 전 확인 (master)

1. dev 가 main 으로 머지된 뒤 infra 최신본을 받는다. `infra/audit/` 에 파일 세 개가 보여야 한다.

```bash
cd ~/AI-Assistant && git pull && ls infra/audit/
```

2. 디스크의 k3s 가 지금 돌고 있는 k3s 와 같은 버전인지 본다. 두 값이 다르면 재시작이 곧 업그레이드가 되므로 멈추고 먼저 확인한다.

```bash
k3s --version | head -1
```

```bash
sudo kubectl get nodes
```

3. 다른 곳에 apiserver 옵션이 없는지 본다. 아무것도 나오지 않아야 한다(나와도 `+` 로 뒤에 붙으므로 덮어쓰지는 않는다).

```bash
sudo grep -rn "kube-apiserver-arg" /etc/rancher/k3s/ /etc/systemd/system/k3s.service
```

4. 알람과 조치가 없는 때에 한다. Alertmanager(http://10.0.2.42:30093)에 발생 중인 알람이 없는지 보고,
   재시작하는 동안 WMS 에서 승인 버튼을 누르지 않는다.

## 적용 (master)

```bash
cd ~/AI-Assistant
```

```bash
sudo install -m 600 -o root -g root infra/audit/audit-policy.yaml /etc/rancher/k3s/audit-policy.yaml
```

```bash
sudo install -D -m 600 -o root -g root infra/audit/k3s-config-audit.yaml /etc/rancher/k3s/config.yaml.d/audit.yaml
```

```bash
sudo systemctl restart k3s
```

재시작하는 동안(보통 수십 초 안) apiserver 가 응답하지 않는다. 그 사이 kubectl · MCP 조회 · SAM 조치는 실패한다.
이미 돌던 파드는 멈추지 않는다(k3s 재시작은 컨테이너를 멈추지 않는다).
apiserver 인증서는 2027-07-27 까지라 이번 재시작으로 바뀌지 않는다.

## 확인 (master)

```bash
sudo systemctl is-active k3s
```

`active` 이면 된다.

```bash
sudo kubectl get nodes
```

세 노드가 모두 `Ready` 여야 한다.

```bash
sudo kubectl get pods -A | grep -v -E "Running|Completed"
```

머리글 한 줄만 나오면 된다.

기록이 시작됐는지는 관리자 요청 하나를 보내고 그 줄을 찾아 본다. `auth can-i` 는 아무것도 바꾸지 않는 요청이다.

```bash
sudo kubectl auth can-i list pods
```

```bash
sudo grep '"username":"system:admin"' /var/log/k3s-audit/audit.log | grep -c selfsubjectaccessreviews
```

1 이상이면 기록이 시작된 것이다.

다음 SAM 조치(또는 f1 시험)가 지나간 뒤 sam-actor 요청이 남았는지 본다. 1 이상이어야 한다.

```bash
sudo grep -c 'system:serviceaccount:sam:sam-actor' /var/log/k3s-audit/audit.log
```

토큰이 남지 않았는지 본다. 0 이어야 한다(서비스 계정 토큰 · 승인 토큰은 모두 `eyJ` 로 시작한다).

```bash
sudo grep -c 'eyJ' /var/log/k3s-audit/audit.log
```

## 보는 법 (master)

SAM 조치(sam-actor 의 변경 요청과 노드 에이전트 호출)를 시간순으로 본다. 시각은 한국 시간이다.

```bash
sudo python3 - <<'EOF'
import json, datetime
KST = datetime.timezone(datetime.timedelta(hours=9))
for line in open("/var/log/k3s-audit/audit.log"):
    try:
        e = json.loads(line)
    except ValueError:  # 쓰는 중인 마지막 줄
        continue
    if e["user"]["username"] != "system:serviceaccount:sam:sam-actor" or e["stage"] != "ResponseComplete":
        continue
    if e["verb"] in ("get", "list", "watch"):
        continue
    o = e.get("objectRef", {})
    t = datetime.datetime.fromisoformat(e["requestReceivedTimestamp"].replace("Z", "+00:00")).astimezone(KST)
    what = o.get("resource", "") + ("/" + o["subresource"] if o.get("subresource") else "")
    dry = " dry-run" if "dryRun=" in e.get("requestURI", "") else ""
    body = json.dumps(e["requestObject"], ensure_ascii=False)[:120] if "requestObject" in e else ""
    print(t.strftime("%m-%d %H:%M:%S"), e["verb"], what, o.get("namespace", "-"), o.get("name", "-"),
          e["responseStatus"]["code"], ",".join(e["sourceIPs"]) + dry, body)
EOF
```

넘긴 파일(`audit-<시각>.log`)까지 보려면 `ls /var/log/k3s-audit/` 로 이름을 보고 위의 경로를 바꾼다.

## 되돌리기 (master)

설정 조각을 지우고 재시작하면 apiserver 가 감사 로그 없이 지금처럼 뜬다.

```bash
sudo rm /etc/rancher/k3s/config.yaml.d/audit.yaml
```

```bash
sudo systemctl restart k3s
```

정책 파일과 쌓인 로그는 남겨도 영향이 없다. 지우려면:

```bash
sudo rm /etc/rancher/k3s/audit-policy.yaml
```

```bash
sudo rm -r /var/log/k3s-audit
```

## k3s 가 다시 뜨지 않을 때

정책 파일이 잘못되면 apiserver 가 시작되지 않아 k3s 가 몇 초 만에 멈추고, systemd 가 계속 다시 띄운다.
이미 돌던 파드는 그대로지만 apiserver 가 없어서 kubectl · SAM · MCP 가 모두 실패하므로 바로 되돌린다. 원인은 로그에서 본다.

```bash
sudo journalctl -u k3s -n 50 --no-pager | grep -i "audit policy"
```

예: `loading audit policy file: rules[0].level: Unsupported value: "Metadat"` (오타가 있는 규칙 번호와 값이 나온다).
복구는 위의 "되돌리기" 두 명령이다.

## 기록량

운영 apiserver 통계(2026-11-18 기준 114일 평균)로 보면 쓰기 요청은 시간당 약 5,300건이다. 그중 lease 갱신
약 3,200건 · Chaos Mesh 리더 선출 ConfigMap 약 1,800건 · kubelet 의 상태 갱신과 인증/권한 확인 대행 약 370건 · 이벤트 약 7건은
이 정책에서 빠진다. 남는 것은 컨트롤러 · 관리자 · SAM 요청으로 시간당 20건 안팎(한 줄 약 1KB)이라 하루 1MB 이하다.
k3s 재시작 한 번에는 100줄 안쪽이 더해진다(로컬 시험 75줄).

새 애드온이 리더 선출 등으로 같은 객체를 계속 갱신하면 로그가 빨리 찬다. 그때는 어떤 계정 · 리소스가 많은지 보고
`audit-policy.yaml` 의 "반복 갱신" 규칙에 더한다.

```bash
sudo python3 -c 'import json,collections; c=collections.Counter((e["user"]["username"],e["verb"],e.get("objectRef",{}).get("resource","")) for e in map(json.loads,open("/var/log/k3s-audit/audit.log"))); [print(n,*k) for k,n in c.most_common(10)]'
```

## 시험 기록

로컬 Docker 의 k3s v1.36.2+k3s1(운영과 같은 버전)에 같은 두 파일과 저장소의 `sam-actor-rbac.yaml` · `node-action-agent.yaml` 을 넣어 확인했다(2026-11-18).

- 설정 조각의 `kube-apiserver-arg+` 는 config.yaml 에 있던 `kube-apiserver-arg` 뒤에 붙는다(둘 다 적용). 로그 디렉터리 · 파일은 apiserver 가 root 전용(0700 · 0600)으로 만든다
- sam-actor: rollout restart · scale · 파드 삭제는 요청 본문까지, 서버 dry-run 은 `dryRun=All` 로 남는다. 조회 · rollout status 와 에이전트 호출(pods/proxy, SAM 과 같은 `kubectl create --raw … -f -`)은 본문 없이 결과 코드만 남는다. 에이전트의 SelfSubjectReview 는 에이전트 파드 IP 에서 온 sam-actor 요청으로 남는다
- 거절도 남는다: Secret 생성 403(본문 없음), kube-system 변경 422
- 관리자: annotate 는 본문 없이, exec 는 verb `get` 으로 실행 명령이 requestURI 에, `create token` 은 토큰 없이 남는다. 조회는 남지 않는다
- 로그 안에 sam-actor 토큰 · 새로 발급한 토큰 · Secret 값 · `eyJ` 가 하나도 없다
- 아무 일 없는 4분 동안 2줄, k3s 재시작 한 번에 75줄(약 90KB). 한 줄 평균 약 1KB
- 정책 파일 오타(`level: Metadat`) → k3s 가 몇 초 안에 멈추고 `loading audit policy file: … Unsupported value` 를 남긴다. 고친 파일로 다시 뜬다
- 설정 조각을 지우고 재시작 → apiserver 옵션에서 audit 가 빠지고, 그 뒤 요청은 남지 않는다
