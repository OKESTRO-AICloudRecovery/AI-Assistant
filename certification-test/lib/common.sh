#!/usr/bin/env bash
# 공인시험 스크립트 공용 함수 — test/ 의 각 스크립트 맨 위에서 source 한다.
#   시험용 서버1 WMS·MCP·SAM / 서버2 k3s 마스터 / 서버3 k3s 모니터링 / 서버4 k3s 워커(장애 주입 대상)
#   서버5 n8n / 서버6 GPU(Local sLLM, vLLM)

set -euo pipefail

CERT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_DIR="$CERT_DIR/test"
FAULT_DIR="$TEST_DIR/faults"
export CERT_DIR TEST_DIR FAULT_DIR

_c_red=$'\033[31m'; _c_grn=$'\033[32m'; _c_yel=$'\033[33m'; _c_blu=$'\033[34m'; _c_off=$'\033[0m'
step() { printf '%s\n' "${_c_blu}▶ $*${_c_off}"; }
ok()   { printf '%s\n' "${_c_grn}  ✔ $*${_c_off}"; }
warn() { printf '%s\n' "${_c_yel}  ! $*${_c_off}"; }
die()  { printf '%s\n' "${_c_red}  ✘ $*${_c_off}" >&2; exit 1; }

# cert.env 로딩 + 기본값
load_env() {
  local f="${CERT_ENV:-$CERT_DIR/cert.env}"
  [ -f "$f" ] || die "환경 파일이 없습니다: $f  (cp cert.env.example cert.env 후 값을 채우세요)"
  set -a; . "$f"; set +a
  : "${KUBECTL:=kubectl}"
  : "${WMS_PSQL:=ssh ${SSH_USER}@${SERVER1_IP} docker exec -i db psql -U wms -d wms}"
  : "${PROM_URL:=http://${SERVER2_IP}:30090}"
  : "${AM_URL:=http://${SERVER2_IP}:30093}"
  : "${WMS_URL:=http://${SERVER1_IP}:3000}"
  : "${N8N_URL:=http://${SERVER5_IP}:30582}"
  : "${SLLM_URL:=http://${SERVER6_IP}:8000}"
  : "${CERT_WORKFLOW_NAME:=AI Assistant (ReAct + MCP) — 공인시험 Local sLLM}"
  : "${SLLM_MODEL:=llama-3.1-8b-instruct}"
  : "${FAULT_NS:=default}"
  : "${VICTIM:=chaos-victim}"
  : "${CERTDISK_MOUNT:=/mnt/certdisk}"
  : "${CERTDISK_FILL_PCT:=92}"
  SLLM_URL="${SLLM_URL%/}"
  export KUBECTL WMS_PSQL PROM_URL AM_URL WMS_URL N8N_URL SLLM_URL CERT_WORKFLOW_NAME SLLM_MODEL \
         FAULT_NS VICTIM CERTDISK_MOUNT CERTDISK_FILL_PCT
}

require_vars() {
  local missing=()
  for v in "$@"; do [ -n "${!v:-}" ] || missing+=("$v"); done
  [ ${#missing[@]} -eq 0 ] || die "cert.env 에 다음 값이 비어 있습니다: ${missing[*]}"
}
require_cmd() {
  for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "필요한 명령을 찾을 수 없습니다: $c"; done
}

# 결과 파일 경로 (results/ 아래, 타임스탬프 접미사)
result_path() {
  mkdir -p "$CERT_DIR/results"
  printf '%s/results/%s-%s' "$CERT_DIR" "$1" "$(date +%Y%m%d-%H%M%S)"
}

http_get() { curl -fsS --max-time "${2:-10}" "$1" 2>/dev/null || true; }

# 조건이 참이 될 때까지 대기. wait_for <설명> <타임아웃초> <명령...>
wait_for() {
  local desc="$1" timeout="$2"; shift 2
  local start; start=$(date +%s)
  while :; do
    if "$@" >/dev/null 2>&1; then ok "$desc"; return 0; fi
    [ $(( $(date +%s) - start )) -ge "$timeout" ] && { warn "$desc — ${timeout}초 안에 조건을 만족하지 못했습니다"; return 1; }
    sleep 5
  done
}

# kubectl (cert.env 의 KUBECTL)
kc() { $KUBECTL "$@"; }

# WMS DB 질의 — 결과를 한 줄씩 반환 (cert.env 의 WMS_PSQL: 표준입력으로 SQL 을 받는 psql 명령)
wms_sql() { printf '%s\n' "$1" | $WMS_PSQL -qtAX 2>/dev/null; }

# n8n 공개 API (cert.env 의 N8N_API_KEY 가 있을 때만)
n8n_api_enabled() { [ -n "${N8N_API_KEY:-}" ]; }
n8n_api() {  # n8n_api <METHOD> <경로>
  curl -fsS --max-time 30 -X "$1" "$N8N_URL/api/v1$2" -H "X-N8N-API-KEY: $N8N_API_KEY" -H 'accept: application/json'
}
# 공인시험 워크플로우 ID (이름으로 조회)
cert_workflow_id() {
  n8n_api GET "/workflows?limit=250" 2>/dev/null | python3 -c "
import json,sys
name=sys.argv[1]
for w in json.load(sys.stdin).get('data',[]):
    if w.get('name')==name and not w.get('isArchived'): print(w['id']); break
" "$CERT_WORKFLOW_NAME"
}

# SSH
SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10)
node_ssh() { local ip="$1"; shift; ssh -n "${SSH_OPTS[@]}" "$SSH_USER@$ip" "$@"; }

# 로컬 sLLM Chat Completions 호출: sllm_chat <요청 JSON> → 응답 JSON
sllm_chat() {
  curl -fsS --max-time 300 -X POST "$SLLM_URL/v1/chat/completions" -H 'content-type: application/json' --data-binary "$1"
}

# 시나리오 → 기대 알람 이름
scenario_alert() {
  case "$1" in
    disk)      echo DiskAlmostFull ;;
    oom)       echo PodOOMKilled ;;
    crashloop) echo PodCrashLooping ;;
    *) return 1 ;;
  esac
}
