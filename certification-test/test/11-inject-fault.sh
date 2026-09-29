#!/usr/bin/env bash
# 11-inject-fault.sh — 시험 시나리오별 장애를 주입한다 (서버2 에서 실행).
#
#   사용: ./11-inject-fault.sh disk        # ① 디스크 포화   → DiskAlmostFull   (서버4 /mnt/certdisk)
#         ./11-inject-fault.sh oom         # ② 메모리 초과   → PodOOMKilled     (chaos-victim, Chaos Mesh StressChaos)
#         ./11-inject-fault.sh crashloop   # ③ 반복 종료     → PodCrashLooping  (chaos-victim, Chaos Mesh Schedule)
#         ./11-inject-fault.sh --clear     # 주입된 장애 회수 + chaos-victim 원상 복구
#
#   한 번에 하나만 켠다(주입 전에 이전 장애를 자동 회수한다).
. "$(dirname "$0")/../lib/common.sh"
load_env
require_cmd ssh python3
require_vars TARGET_NODE TARGET_NODE_IP SSH_USER CERTDISK_MOUNT CERTDISK_FILL_PCT

usage() {
  cat <<'USAGE'
사용법: 11-inject-fault.sh <시나리오>

  disk       서버4 검증용 파일시스템(/mnt/certdisk)을 92%까지 채움     → DiskAlmostFull
  oom        chaos-victim 컨테이너에 메모리 한도 초과 부하(StressChaos) → PodOOMKilled
  crashloop  chaos-victim 컨테이너를 40초마다 강제 종료(Schedule)       → PodCrashLooping
  --clear    주입된 장애 회수(더미 파일 삭제, Chaos 객체 삭제, chaos-victim 원상 복구)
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
  # ① 디스크: 채우기 Job + 더미 파일
  kc -n "$FAULT_NS" delete job fault-disk-fill --ignore-not-found --wait=false >/dev/null 2>&1 || true
  node_ssh "$TARGET_NODE_IP" "rm -f ${CERTDISK_MOUNT}/cert_fill_*.dat; sync" >/dev/null 2>&1 || true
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
ALERT=$(scenario_alert "$FAULT") || { usage; die "알 수 없는 시나리오: $FAULT"; }

step "이전 장애 회수"
clear_fault
ok "정리 완료"

step "장애 주입: $FAULT (기대 알람 $ALERT)"
case "$FAULT" in
disk)
  node_ssh "$TARGET_NODE_IP" "test -f '${CERTDISK_MOUNT}/.certdisk'" \
    || die "검증용 파일시스템이 없습니다 — SETUP.md 의 서버4 준비 절차를 먼저 수행하세요"
  # 더미 파일 소유자 = SSH 조치 계정 → 조치 시 sudo 없이 삭제 가능
  OWNER="$(node_ssh "$TARGET_NODE_IP" 'id -u'):$(node_ssh "$TARGET_NODE_IP" 'id -g')"
  sed -e "s#__NS__#${FAULT_NS}#g" -e "s#__TARGET_NODE__#${TARGET_NODE}#g" -e "s#__MOUNT__#${CERTDISK_MOUNT}#g" \
      -e "s#__FILL_PCT__#${CERTDISK_FILL_PCT}#g" -e "s#__OWNER__#${OWNER}#g" "$FAULT_DIR/disk-fill.yaml" \
    | kc apply -f - >/dev/null
  echo "    주입 시각(UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  kc -n "$FAULT_NS" wait --for=condition=complete job/fault-disk-fill --timeout=300s >/dev/null \
    || { kc -n "$FAULT_NS" logs job/fault-disk-fill | sed 's/^/    /'; die "디스크 채우기 Job 실패"; }
  kc -n "$FAULT_NS" logs job/fault-disk-fill | tail -3 | sed 's/^/    /'
  ;;
oom)
  kc apply -f "$FAULT_DIR/k8s-oom.yaml" >/dev/null
  echo "    주입 시각(UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  wait_for "chaos-victim 컨테이너 OOMKilled 발생" 180 bash -c \
    "$KUBECTL -n $FAULT_NS get pods -l app=$VICTIM -o jsonpath='{..lastState.terminated.reason}' | grep -q OOMKilled" \
    || warn "아직 OOMKilled 가 보이지 않습니다 — 관측 화면에서 계속 확인하세요"
  ;;
crashloop)
  kc apply -f "$FAULT_DIR/k8s-crashloop.yaml" >/dev/null
  echo "    주입 시각(UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  wait_for "chaos-victim 컨테이너 강제 종료·재시작 시작" 180 bash -c \
    "$KUBECTL -n $FAULT_NS get pods -l app=$VICTIM -o jsonpath='{..restartCount}' | tr ' ' '\n' | grep -qv '^0$'" \
    || warn "아직 재시작이 보이지 않습니다 — 관측 화면에서 계속 확인하세요"
  ;;
esac
kc -n "$FAULT_NS" get pods -l "app=$VICTIM" -o wide 2>/dev/null | sed 's/^/    /' || true

echo
ok "장애 주입 완료 — 12-watch-pipeline.sh 로 파이프라인을 관측하세요"
echo "    예상 발화까지: disk ~3분 / oom ~2분 / crashloop ~3분"
