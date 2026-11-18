# n8n - AI Assistant Workflow (ReAct + MCP)

기존 `AI_Assistant_for_github.json`을 **MCP 기반 ReAct 구조**로 확장한 워크플로우입니다.
파일: [`AI_Assistant_ReAct_MCP.json`](AI_Assistant_ReAct_MCP.json)

기존 워크플로우는 알람의 labels/annotations만 보고 Claude가 단발성으로 해결책을 생성했습니다.
이 버전은 Claude가 **MCP 도구(Prometheus/Loki/Kubernetes)를 반복 호출(ReAct)하여 실제
메트릭·로그·클러스터 상태를 수집한 뒤** 근거 기반으로 해결책을 생성합니다.

## 기존 대비 핵심 변경점

| 항목 | 기존 (`AI_Assistant_for_github`) | 신규 (`AI_Assistant_ReAct_MCP`) |
|---|---|---|
| 데이터 수집 | 없음 (알람 텍스트 + 하드코딩 힌트) | **MCP 도구로 실데이터 수집** |
| 추론 구조 | 단일 턴(single-turn) | **ReAct 반복 루프**(reason→act→observe) |
| 도구 호출 | — | Claude **native tool-use** + MCP `tools/list`/`tools/call` |
| MCP 통신 | (논문은 stdio) | **HTTP/JSON-RPC** (n8n과 다른 호스트) |
| 조치 모듈 | SRM → AAM | **SAM** 1개로 통합 (`solution_type`로 분기) |
| 제거된 노드 | — | `CreatePrompt`, `ProvideHint`, `RecreatePrompt`, `AI Assistant(Solution)`, `SolutionResultParser` |

## 전체 흐름

```
[firing]
AlertWebhook → SwitchByStatus(firing)
  → ReActInit ──┐
                ├→ ReActStep → Claude(ReAct) → ReActObserve → ReActDone?
ReActRecreateInit┘                                   │  ├(false)→ ReActStep  (루프)
                                                     │  └(true) → PlanResultParser → WMS(Firing)
[resolved]
AlertWebhook → SwitchByStatus(resolved) → WMS(Resolved)

[approval]
ApprovalWebhook → SwitchByDecision
   ├(rejected) → ReActRecreateInit → (위 ReAct 루프) → WMS(Firing)   # 피드백 반영 재생성
   └(approved) → NullPrevent&FlattenParser → Solution Action Module (SAM)

[verify]   (기존과 동일: 플랜 품질 검증)
VerificationWebhook → CreateVerifyPrompt → Al Assistant(Verify) → VerifyResultParser
```

### ReAct 루프 노드

1. **ReActInit / ReActRecreateInit** — 알람 파싱 + 3개 MCP 서버에 `tools/list`(HTTP) 호출로 도구 목록을 동적 수집 → Claude `tools` 스키마 + `tool→server` 매핑 + 초기 대화 상태 구성. `ReActRecreateInit`는 거절된 플랜 + 피드백을 시드로 추가.
2. **ReActStep** — 현재 `messages`/`tools`로 Claude Messages API body(`anthropicBody`)를 구성. `forceFinal`이면 `tools`를 제거해 최종 plan을 강제.
3. **Claude(ReAct)** — Claude 호출(기존 `claude api key` credential 재사용). `stop_reason=tool_use`면 도구 호출, `end_turn`이면 최종 plan.
4. **ReActObserve** — 응답 해석. `tool_use`면 해당 MCP 서버에 `tools/call`(HTTP)을 실행하고 결과를 `tool_result`로 대화에 추가한 뒤 루프 계속. 충분하면(또는 예산 소진) `done=true`로 최종 plan 텍스트 추출.
5. **ReActDone?** — `done`이면 `PlanResultParser`로, 아니면 `ReActStep`으로 되돌아 반복(무한루프 방지: `MAX_ITERATIONS=6`).
6. **PlanResultParser** — 최종 plan JSON 파싱 → `WMS(Firing)` 저장 페이로드 `{plan, alert, feedback, callbackUrl}` 구성.

> MCP 호출은 n8n Code 노드의 `this.helpers.httpRequest`로 수행하므로 시크릿이 필요 없습니다.
> Claude 호출만 기존 credential을 쓰는 HTTP Request 노드(`Claude(ReAct)`)로 처리합니다.

## 설정 (Import 후 필수 수정)

### 1. MCP 서버 주소
`ReActInit`, `ReActRecreateInit` 노드 상단의 `MCP_SERVERS`를 실제 MCP 호스트로 수정:

```js
const MCP_SERVERS = {
  prometheus: 'http://<mcp-host>:8081',
  loki:       'http://<mcp-host>:8082',
  k8s:        'http://<mcp-host>:8083',
  node_diag:  'http://<mcp-host>:8084',   // 노드 파일시스템 진단 (df/du/inode/deleted)
};
```

MCP 서버 기동은 [`../mcp_server/README.md`](../mcp_server/README.md) 참고.

> **Node-Diag 도구 활용.** 현재 alert rule 의 문제들은 Prometheus/Loki/k8s 로 '증상'은 잡아도
> '원인'은 노드에서만 나옵니다. 알람별로 node_diag 가 메우는 공백:
>
> | Alert | node_diag 도구 |
> |---|---|
> | DiskAlmostFull | `filesystem_usage`→`disk_usage`(depth↑)→`largest_files`, df≠du 면 `open_deleted_files` |
> | NodeHighCpu / NodeHighMemory | `process_usage`(by=cpu/mem) — 어느 프로세스인지 |
> | PodOOMKilled / PodCrashLooping | `kernel_messages` — 커널 oom-killer·segfault |
> | NodeNotReady / NodeDown | `kernel_messages` + `node_os_status`(load·D-state·PID) |
> | PodImagePullError | `node_network_config` — DNS/레지스트리 런타임 설정 |
>
> node_diag 도구는 `cluster`/`account` 외에 **`node`(알람의 node 라벨)** 를 받습니다 — 어느
> 노드인지 모르면 `list_diag_nodes` 로 목록을 먼저 확인합니다. agent(DaemonSet) 배포는
> [`../node-diag-agent/README.md`](../node-diag-agent/README.md).

### 2. Credentials (기존과 동일하게 등록)
- **`claude api key`** (httpHeaderAuth, `x-api-key`) — `Claude(ReAct)`, `Al Assistant(Verify)`
- **WMS Bearer** — `Web Monitoring Service (Firing/Resolved)`
- **SAM Bearer** — `Solution Action Module (SAM)` (기존 "SRM Bearer" 재사용 가능)

### 3. 엔드포인트 URL
- `Web Monitoring Service (Firing/Resolved)` : WMS 주소
- `Solution Action Module (SAM)` : SAM 라우팅 엔드포인트
- `PlanResultParser`의 `callbackUrl` : WMS 승인 콜백

### 4. (선택) 모델 / 예산
`ReActInit`·`ReActRecreateInit`의 `MODEL`(기본 `claude-opus-4-7`), `MAX_TOKENS`,
`MAX_ITERATIONS`(ReAct 도구 호출 예산, 기본 6)를 조정할 수 있습니다.

## 멀티테넌트 — `cluster` / `account` 라벨 중계

WMS·MCP는 알람을 **계정(고객사)별로 격리**합니다. 식별 정보는 알람에 실려 옵니다 — 각 고객사
Prometheus의 `external_labels`에 `cluster`(관측 대상 이름)와 `account`(그 고객사 WMS `userId` = ULID)를
설정해 두면 모든 알람 `labels`에 자동으로 붙습니다. **n8n은 이 값을 만들지 않고 그대로 중계**하면 됩니다:

- **WMS 인입**(`WMS(Firing/Resolved)`) — 저장 페이로드의 `alert.labels`에 `account`가 그대로 포함되면
  WMS가 `alerts.owner_id`로 저장해 해당 계정에만 표시합니다. (별도 필드 추가 불필요 — labels만 보존)
- **MCP 도구 호출**(`ReActObserve`의 `tools/call`) — `arguments`에 알람 `labels`의 `cluster`/`account`를
  **자동으로 강제 주입**합니다. Claude가 도구 인자에 빠뜨리거나 잘못 넣어도, n8n이 알람 라벨 값(신뢰원천)으로
  덮어씁니다(도구 스키마가 해당 파라미터를 선언한 경우에만 주입해 unknown-arg 에러 방지). MCP는
  `(account, cluster)`로 그 사용자의 Prometheus/Loki/K8s 접속정보를 골라 질의합니다. (MCP 서버측 `account`는
  선택값 — 단일 사용자거나 cluster 이름이 안 겹치면 없어도 되지만, 겹치면 모호 오류가 나므로 항상 주입하는 편이 안전합니다.)

> `account` 값은 WMS `연동 가이드` 페이지(`/guide`)에서 고객사가 자기 ULID를 복사해 자기 Prometheus에 넣습니다.

## SAM (Solution Action Module)

승인된 플랜을 받아 `solution_type`에 따라 실행하는 모듈(별도 구현). 워크플로우는 플랜을 POST만 합니다.
- `solution_type: "k8s"` → 조치용 토큰(sam-actor)으로 SAM 안에서 `kubectl` → 클러스터 apiserver (`{{NODE}}` 플레이스홀더 치환)
- `solution_type: "node"` (예전 이름 `"ssh"`) → apiserver pods/proxy 를 거쳐 그 노드의 `node-action-agent` 가 실행

## 사용 방법

n8n 인스턴스에서 `AI_Assistant_ReAct_MCP.json`을 import → 위 설정 수정 → 활성화.

## 참고/주의

- 플랜의 한글 표기: `alert_summary`·`solution_summary`뿐 아니라 `prechecks`/`actions`/`rollback`의 모든 `description`도
  **한국어로 강제**합니다(`id`·`command`와 기술 용어는 영어 유지). WMS가 요약이 비면 `actions[].description`을 fallback으로
  보여주므로, 영어 description이 섞여 들어오던 문제를 막습니다.
- ReAct 루프는 n8n의 노드 사이클(`ReActDone? → ReActStep`)로 구현되어 있습니다. `MAX_ITERATIONS`로 항상 종료가 보장됩니다.
- MCP 도구는 모두 **읽기 전용**입니다(조치는 SAM이 수행). 따라서 K8s MCP에 `exec_pod_command`는 없습니다.
- `verify` 경로(플랜 품질 검증)는 기존과 동일하게 유지됩니다.
