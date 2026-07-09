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

## 알람 흐름

```
Prometheus → Alertmanager → n8n → AI Agent → WMS 승인 → AAM → SSH 조치
```

## 디렉토리

```
base/         네임스페이스
daemonsets/   node-exporter, promtail, node-diag-agent
monitoring/   Loki, Prometheus, Alertmanager, Grafana, KSM
rbac/         K8s MCP 읽기 전용 RBAC(+pods/proxy) + kubeconfig 생성 스크립트 (마스터에서 실행)
fault-test/   장애 유발 테스트 매니페스트
```

> **node-diag-agent** 는 `df`/`du` 로 안 보이는 노드 파일시스템 '현재 상태'를 read-only 로
> 조회하는 진단 모듈입니다. node-diag-mcp 가 Kubernetes API server 의 pods/proxy 로 호출합니다.
> 이미지 빌드·배포는 [node-diag-agent/README.md](../node-diag-agent/README.md) 참고
> (RBAC 에 `pods/proxy` get 권한이 추가되어 있습니다).
