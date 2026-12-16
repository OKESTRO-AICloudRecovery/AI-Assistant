# AI-Assistant

쿠버네티스 클러스터의 장애 알람을 받아 **LLM이 원인을 분석해 해결 계획을 세우고, 운영자가 승인한 조치를 실행·기록하는** 장애 대응 서비스입니다.

Prometheus → Alertmanager → n8n (LLM ⇄ MCP 서버) → WMS (운영자 승인) → SAM → 대상 클러스터 apiserver

1. 알람 규칙이 발화하면 Alertmanager가 n8n 워크플로우로 알람을 보냅니다.
2. LLM이 MCP 도구로 메트릭·로그·클러스터 상태·노드 정보를 직접 조회하며 원인을 좁히고(ReAct), 근거와 함께 해결 계획을 만듭니다.
3. 운영자는 관제 웹(WMS)에서 계획을 검토해 승인하거나, 의견을 달아 거절해 다시 만들게 합니다.
4. 승인된 계획은 조치 모듈(SAM)이 SSH 없이 대상 클러스터의 apiserver를 거쳐, 권한을 좁힌 조치용 계정으로 실행합니다.
5. 실행 결과와 알람 해소 여부가 WMS에 남고, 필요하면 WMS에서 롤백합니다.

## 구성

| 디렉터리                                   | 역할                                                                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| [`n8n/`](n8n/)                             | 알람 수신, LLM 분석(ReAct)·해결 계획 생성·검증, 승인 결과 처리 워크플로우                                                               |
| [`mcp_server/`](mcp_server/)               | Prometheus·Loki·Kubernetes·노드 진단 조회를 MCP 도구로 제공하는 읽기 전용 서버 4종과 서비스 통합 Docker Compose                         |
| [`wms/`](wms/)                             | 운영자 관제 웹(Web Monitoring Service) — 알람·해결 계획 검토, 승인·거절, 롤백, 클러스터 등록                                            |
| [`sam/`](sam/)                             | 조치 모듈(Solution & Action Module) — 승인된 계획을 쿠버네티스 명령·노드 명령으로 실행하고 롤백                                         |
| [`node-action-agent/`](node-action-agent/) | SAM의 노드 명령을 SSH 없이 그 노드에서 실행하는 DaemonSet 에이전트                                                                      |
| [`node-diag-agent/`](node-diag-agent/)     | 디스크·프로세스·커널 로그처럼 노드에서만 볼 수 있는 원인 정보를 읽기 전용으로 모으는 DaemonSet                                          |
| [`infra/`](infra/)                         | 모니터링 스택(Prometheus·Alertmanager·Loki·Grafana) 매니페스트, 조회용·조치용 계정 권한(RBAC), apiserver 감사 로그 정책, 장애 주입 실험 |

## 시작하기

1. 대상 클러스터에 `infra/` 매니페스트를 적용합니다 — 모니터링 스택, 에이전트 2종, 조회용·조치용 계정 ([안내](infra/README.md)).
2. `mcp_server/`에서 `.env.stack.example`을 `.env`로, `../sam/.env.example`을 `.env.sam`으로 복사해 값을 채운 뒤 `docker compose up -d`로 PostgreSQL·WMS·SAM·MCP 서버를 함께 띄웁니다 ([안내](mcp_server/DOCKER_COMPOSE_GUIDE.md)).
3. n8n에서 `n8n/AI_Assistant_ReAct_MCP.json`을 가져와 LLM API 자격 증명과 MCP·WMS·SAM 주소를 설정하고 활성화합니다 ([안내](n8n/README_ReAct_MCP.md)).
4. WMS의 '클러스터 자동 가져오기'에서 대상 클러스터 접속 정보(조회용 조치용 토큰, IP 등)를 등록합니다.

## 사사

이 소프트웨어는 2025년도 정부(과학기술정보통신부)의 재원으로 정보통신기획평가원의 지원을 받아 수행된 연구의 결과물입니다.

(RS-2025-25441560, 클라우드 장애극복을 위한 AI 어시스턴트 기반 운영·관리 자동화 기술개발)

---

**English.** AI-Assistant is an alert-to-action incident response service for Kubernetes. For each Prometheus alert, an n8n workflow lets an LLM investigate through MCP servers (metrics, logs, cluster state, node diagnostics) and draft a remediation plan. An operator reviews it in the web monitoring service (WMS), and the solution action module (SAM) runs the approved plan through the cluster's API server with a least-privilege account — no SSH — recording each result and supporting rollback.
