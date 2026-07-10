#!/usr/bin/env bash
#
# 4개 MCP 서버를 HTTP transport로 한 프로세스 그룹으로 기동하는 헬퍼 스크립트.
# (docker compose 는 서버별 컨테이너로 분리 실행하므로 이 스크립트를 쓰지 않는다.
#  단일 컨테이너/로컬에서 한 번에 띄울 때만 사용한다 — Dockerfile 기본 CMD.)
#
# 멀티테넌트: 고객사 접속정보는 tool 의 cluster 인자로 WMS DB 에서 조회한다.
# 사용 전 필요한 환경변수:
#   export DATABASE_URL=postgresql://...        # WMS 와 동일
#   export CLUSTER_SECRET_KEY=...               # WMS 와 동일 (없으면 AUTH_SECRET)
#
# 포트: prometheus 8081 / loki 8082 / k8s 8083 / node-diag 8084
# 외부(n8n)에서 접근 가능하도록 방화벽/보안그룹에서 위 포트를 열어야 합니다.

set -euo pipefail
cd "$(dirname "$0")"

HOST="${MCP_HTTP_HOST:-0.0.0.0}"
PY="${PYTHON:-python3}"

echo "[mcp] starting prometheus_mcp on ${HOST}:8081"
MCP_HTTP_HOST="$HOST" "$PY" prometheus_mcp/server.py --http --port 8081 &
PROM_PID=$!

echo "[mcp] starting loki_mcp on ${HOST}:8082"
MCP_HTTP_HOST="$HOST" "$PY" loki_mcp/server.py --http --port 8082 &
LOKI_PID=$!

echo "[mcp] starting k8s_mcp on ${HOST}:8083"
MCP_HTTP_HOST="$HOST" "$PY" k8s_mcp/server.py --http --port 8083 &
K8S_PID=$!

echo "[mcp] starting node_diag_mcp on ${HOST}:8084"
MCP_HTTP_HOST="$HOST" "$PY" node_diag_mcp/server.py --http --port 8084 &
DIAG_PID=$!

echo "[mcp] PIDs: prometheus=$PROM_PID loki=$LOKI_PID k8s=$K8S_PID node-diag=$DIAG_PID"
echo "[mcp] health check: curl http://localhost:8081/health"

# 어느 하나라도 죽으면 전체 종료
trap 'echo "[mcp] stopping..."; kill $PROM_PID $LOKI_PID $K8S_PID $DIAG_PID 2>/dev/null || true' INT TERM
wait -n $PROM_PID $LOKI_PID $K8S_PID $DIAG_PID
echo "[mcp] a server exited, shutting down the rest"
kill $PROM_PID $LOKI_PID $K8S_PID $DIAG_PID 2>/dev/null || true
