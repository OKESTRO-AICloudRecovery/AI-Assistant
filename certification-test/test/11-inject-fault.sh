#!/usr/bin/env bash
# 11-inject-fault.sh — 쿠버네티스 시나리오 장애를 주입한다 (서버2 에서 실행, kubectl 만 사용).
#
#   사용: ./11-inject-fault.sh oom         # ② 메모리 초과   → PodOOMKilled     (chaos-victim, Chaos Mesh StressChaos)
#         ./11-inject-fault.sh crashloop   # ③ 반복 종료     → PodCrashLooping  (chaos-victim, Chaos Mesh Schedule)
#         ./11-inject-fault.sh --clear     # 주입된 장애 회수 + chaos-victim 원상 복구
#
#   ① 디스크 포화는 서버4 에서 직접 실행한다: test/server4/disk-fill.sh · disk-clean.sh (노드 간 SSH 없음)
#   한 번에 하나만 켠다(주입 전에 이전 장애를 자동 회수한다).
. "$(dirname "$0")/../lib/common.sh"
load_env
require_cmd python3
require_vars FAULT_NS VICTIM

usage() {
  cat <<'USAGE'
사용법: 11-inject-fault.sh <시나리오>

  oom        chaos-victim 컨테이너에 메모리 한도 초과 부하(StressChaos) → PodOOMKilled
  crashloop  chaos-victim 컨테이너를 40초마다 강제 종료(Schedule)       → PodCrashLooping
  --clear    주입된 장애 회수(Chaos 객체 삭제, chaos-victim 원상 복구)

  ① 디스크 포화는 서버4 에서: ~/cert-disk/disk-fill.sh (정리: ~/cert-disk/disk-clean.sh)
USAGE
}

# chaos-victim 을 원래 매니페스트로 되돌리고, 재시작·OOM 흔적이 있으면 파드를 새로 만든다.
reset_victim() {
  kc apply -f "$FAULT_DIR/chaos-victim.yaml" >/dev/null
  local residue
  residue=$(kc -n "$FAULT_NS" get pods -l "app=$VICTIM" -o json 2>/dev/null | python3 -c "
import json,sys
bad=0
for p in json.load(sys.stdin).get('items',[]):
    for c in (p.get('status',{}).get('containerStatuses') or []):
        if c.get('restartCount',0) > 0 or (c.get('lastState',{}).get('terminated') or {}).get('reason')=='OOMKilled': bad+=1
print(bad)" 2>/dev/null || echo 0)
  if [ "${residue:-0}" != 0 ]; then
    kc -n "$FAULT_NS" rollout restart "deploy/$VICTIM" >/dev/null
  fi
  kc -n "$FAULT_NS" rollout status "deploy/$VICTIM" --timeout=180s >/dev/null
}

clear_fault() {
  # ② ③ 쿠버네티스: Chaos 객체 (Schedule 을 지우면 자식 PodChaos 도 함께 정리된다)
  kc -n "$FAULT_NS" delete stresschaos f1-oom --ignore-not-found >/dev/null 2>&1 || true
  kc -n "$FAULT_NS" delete schedule f2-crashloop --ignore-not-found >/dev/null 2>&1 || true
  for pc in $(kc -n "$FAULT_NS" get podchaos -o name 2>/dev/null | grep 'f2-crashloop' || true); do
    kc -n "$FAULT_NS" delete "$pc" --ignore-not-found >/dev/null 2>&1 || true
  done
  reset_victim
}

FAULT="${1:-}"
[ -z "$FAULT" ] && { usage; exit 1; }
if [ "$FAULT" = "--clear" ] || [ "$FAULT" = "clear" ]; then
  step "장애 회수 · chaos-victim 원상 복구"; clear_fault; ok "회수 완료"; exit 0
fi
[ "$FAULT" = disk ] && die "디스크 포화는 서버4 에서 ~/cert-disk/disk-fill.sh 로 주입합니다"
ALERT=$(scenario_alert "$FAULT") || { usage; die "알 수 없는 시나리오: $FAULT"; }

step "이전 장애 회수"
clear_fault
ok "정리 완료"

step "장애 주입: $FAULT (기대 알람 $ALERT)"
case "$FAULT" in
oom)
  kc apply -f "$FAULT_DIR/k8s-oom.yaml" >/dev/null
  echo "    주입 시각(UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  wait_for "chaos-victim 컨테이너 OOMKilled 발생" 180 bash -c \
    "$KUBECTL -n $FAULT_NS get pods -l app=$VICTIM -o jsonpath='{..lastState.terminated.reason}' | grep -q OOMKilled" \
    || warn "아직 OOMKilled 가 보이지 않습니다 — 잠시 후 관제 콘솔(WMS)에서 알람을 확인하세요"
  ;;
crashloop)
  kc apply -f "$FAULT_DIR/k8s-crashloop.yaml" >/dev/null
  echo "    주입 시각(UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  wait_for "chaos-victim 컨테이너 강제 종료·재시작 시작" 180 bash -c \
    "$KUBECTL -n $FAULT_NS get pods -l app=$VICTIM -o jsonpath='{..restartCount}' | tr ' ' '\n' | grep -qv '^0$'" \
    || warn "아직 재시작이 보이지 않습니다 — 잠시 후 관제 콘솔(WMS)에서 알람을 확인하세요"
  ;;
esac
kc -n "$FAULT_NS" get pods -l "app=$VICTIM" -o wide 2>/dev/null | sed 's/^/    /' || true

echo
ok "장애 주입 완료 — 관제 콘솔(WMS) 알람 목록에서 확인하세요 (${WMS_URL:-http://10.0.2.41:3000}/alerts)"
echo "    예상 발화까지: oom ~2분 / crashloop ~3분"
