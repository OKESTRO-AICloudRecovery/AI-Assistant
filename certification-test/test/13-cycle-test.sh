#!/usr/bin/env bash
# 13-cycle-test.sh — 장애 전주기 자동화 시험 및 성공률 산출 (서버2 에서 실행).
#
#   한 사이클 = 장애 주입 후 아래 5단계를 모두 통과하면 성공.
#     ① 장애 탐지 : Prometheus alertrule 발화 → Alertmanager → 공인시험 워크플로우 Webhook 수신
#     ② 대응 요청 : 로컬 sLLM 이 MCP 도구로 진단(ReAct) 후 해결 계획 생성 → WMS 에 알람·계획 저장
#     ③ 승인 전달 : 운영자 승인(WMS 승인 API) → 알람 in_progress, 조치 모듈(SAM)로 전달
#     ④ 결과 수신 : SAM 이 계획을 실행하고 결과를 회신 → 실행 결과 저장, 알람 done
#     ⑤ 장애 극복 : 장애 해소 신호(Alertmanager resolved) 수신 → 알람 resolved
#   성공률 = 성공 사이클 / 전체 사이클 × 100 (시나리오별 · 전체)
#
#   시나리오: disk(DiskAlmostFull) · oom(PodOOMKilled) · crashloop(PodCrashLooping)
#   --faults 에 여러 개를 주면 사이클마다 차례로 돌아가며 수행한다.
#   매 사이클 시작 전에 이전 장애를 회수하고, 알람 해소·워크플로우 실행 종료까지 기다린다.
#
#   사용:
#     ./13-cycle-test.sh --faults disk,oom,crashloop --iterations 3 --no-auto-approve   # 공인시험(시나리오별 1회, WMS 화면 승인)
#     ./13-cycle-test.sh --faults oom --iterations 1                                    # 단일 시나리오 점검
#   --no-auto-approve : ③ 승인을 운영자가 WMS 화면에서 수락 (없으면 스크립트가 WMS 승인 API 호출)
. "$(dirname "$0")/../lib/common.sh"
load_env
require_cmd curl python3 ssh
require_vars TARGET_NODE TARGET_NODE_IP SSH_USER WMS_URL CERTDISK_MOUNT

ITERATIONS=3
FAULTS="disk,oom,crashloop"
AUTO_APPROVE=1
T_CLEAN=${T_CLEAN:-1200}       # 사이클 시작 전 이전 알람 해소 대기
T_DETECT=${T_DETECT:-600}      # ① 탐지
T_PLAN=${T_PLAN:-1200}         # ② sLLM 진단·계획
T_FORWARD=${T_FORWARD:-300}    # ③ 승인 전달
T_RESULT=${T_RESULT:-900}      # ④ 조치 결과 수신
T_RESOLVE=${T_RESOLVE:-1200}   # ⑤ 장애 극복(resolved)

while [ $# -gt 0 ]; do
  case "$1" in
    --iterations) ITERATIONS="$2"; shift 2 ;;
    --faults|--fault) FAULTS="$2"; shift 2 ;;
    --no-auto-approve) AUTO_APPROVE=0; shift ;;
    -h|--help) awk 'NR>1 && /^#/ {print; next} NR>1 {exit}' "$0"; exit 0 ;;
    *) die "알 수 없는 옵션: $1" ;;
  esac
done
[ "$AUTO_APPROVE" = 1 ] || T_FORWARD=${T_FORWARD_MANUAL:-1800}
# WMS 계정은 자동 승인(승인 API 호출)에만 쓴다. 수동 승인(--no-auto-approve)이면 불필요.
if [ "$AUTO_APPROVE" = 1 ]; then require_vars WMS_ADMIN_ID WMS_ADMIN_PW; fi
IFS=',' read -r -a SCENARIOS <<< "$FAULTS"
for sc in "${SCENARIOS[@]}"; do scenario_alert "$sc" >/dev/null || die "지원하지 않는 시나리오: $sc (disk|oom|crashloop)"; done

CSV="$(result_path cycle-test).csv"
LOG="${CSV%.csv}.log"
WFID=""
if n8n_api_enabled; then
  WFID=$(cert_workflow_id) || true
  [ -n "$WFID" ] || die "공인시험 워크플로우('$CERT_WORKFLOW_NAME')를 n8n 에서 찾을 수 없습니다"
fi

log() { printf '%s\n' "$*" | tee -a "$LOG"; }
utc_now() { date -u +'%Y-%m-%dT%H:%M:%SZ'; }
sql_ts() { printf '%s' "$1" | sed 's/T/ /; s/Z$/+00/'; }

# 시나리오별 알람 식별 조건 설정 (사이클마다 호출)
LBL="(case when a.labels ~ '^[[:space:]]*[{]' then a.labels::jsonb end)"
set_scenario() {
  SC="$1"; ALERT_NAME=$(scenario_alert "$SC")
  if [ "$SC" = disk ]; then
    WMS_MATCH="a.name='DiskAlmostFull' and ${LBL}->>'mountpoint'='${CERTDISK_MOUNT}' and ${LBL}->>'instance'='${TARGET_NODE}'"
  else
    WMS_MATCH="a.name='${ALERT_NAME}' and ${LBL}->>'workload'='${VICTIM}'"
  fi
}

# ── 상태 판정 (성공 시 0) ───────────────────────────────────────────────────
am_firing() {        # Alertmanager 에 이번 시나리오 알람이 active 로 존재
  http_get "$AM_URL/api/v2/alerts?active=true&silenced=false&inhibited=false" | python3 -c "
import json,sys
name, node, mnt, victim = sys.argv[1:5]
try: alerts=json.load(sys.stdin)
except Exception: sys.exit(1)
for x in alerts:
    l=x['labels']
    if l.get('alertname')!=name: continue
    if name=='DiskAlmostFull':
        if l.get('instance')==node and l.get('mountpoint')==mnt: sys.exit(0)
    elif l.get('workload')==victim: sys.exit(0)
sys.exit(1)" "$ALERT_NAME" "$TARGET_NODE" "$CERTDISK_MOUNT" "$VICTIM"
}
exec_after() {       # 기준 시각 이후 시작된 공인시험 워크플로우 첫 실행 ID (API 없으면 빈 값)
  [ -n "$WFID" ] || return 0
  n8n_api GET "/executions?workflowId=$WFID&limit=20" 2>/dev/null | python3 -c "
import json,sys
t=sys.argv[1]
ids=[e['id'] for e in json.load(sys.stdin).get('data',[]) if (e.get('startedAt') or e.get('createdAt') or '')[:19] >= t[:19]]
print(min(ids, key=int) if ids else '')" "$1"
}
exec_status() { [ -n "$WFID" ] && [ -n "$1" ] && n8n_api GET "/executions/$1" 2>/dev/null | python3 -c "import json,sys; print(json.load(sys.stdin).get('status',''))"; }
running_execs() {
  [ -n "$WFID" ] || { echo 0; return; }
  n8n_api GET "/executions?workflowId=$WFID&status=running&limit=5" 2>/dev/null \
    | python3 -c "import json,sys; print(len(json.load(sys.stdin).get('data',[])))" 2>/dev/null || echo 0
}
open_alerts()  { wms_sql "select count(*) from alerts a where ${WMS_MATCH} and a.status <> 'resolved'" | tr -d ' '; }
alert_status() { wms_sql "select status from alerts where id=$1" | tr -d ' '; }
chaos_left() {       # 쿠버네티스 시나리오: 장애 원인(Chaos 객체)이 아직 남아 있는지
  case "$SC" in
    oom)       kc -n "$FAULT_NS" get stresschaos f1-oom -o name 2>/dev/null | grep -q . && echo yes || echo no ;;
    crashloop) kc -n "$FAULT_NS" get schedule f2-crashloop -o name 2>/dev/null | grep -q . && echo yes || echo no ;;
    *) echo - ;;
  esac
}

is_clean()   { ! am_firing && [ "$(open_alerts)" = 0 ] && [ "$(running_execs)" = 0 ]; }
detected()   { am_firing && { [ -z "$WFID" ] || [ -n "$(exec_after "$T0")" ]; }; }
plan_saved() { [ -n "$(wms_sql "select l.id from alert_logs l join alerts a on a.id=l.alert_id
                                 where ${WMS_MATCH} and l.plan is not null and l.created_at > '$(sql_ts "$T0")' limit 1")" ]; }
exec_failed() { case "$(exec_status "$1")" in error|crashed|canceled) return 0 ;; *) return 1 ;; esac; }
forwarded()  { case "$(alert_status "$AID")" in in_progress|done|resolved) return 0 ;; *) return 1 ;; esac; }
result_saved() { [ -n "$(wms_sql "select id from alert_logs where id=$LOGID and result is not null")" ] \
                 && case "$(alert_status "$AID")" in done|resolved) true ;; *) false ;; esac; }
resolved()   { [ "$(alert_status "$AID")" = resolved ]; }

# poll <제한시간> <판정함수> [인자] → 경과초 출력. 성공 0 / 시간초과 1 / 중단조건 2
ABORT_FN=""
poll() {
  local timeout="$1"; shift
  local start; start=$(date +%s)
  while :; do
    if "$@" >/dev/null 2>&1; then echo $(( $(date +%s) - start )); return 0; fi
    if [ -n "$ABORT_FN" ] && $ABORT_FN >/dev/null 2>&1; then echo $(( $(date +%s) - start )); return 2; fi
    [ $(( $(date +%s) - start )) -ge "$timeout" ] && { echo "$timeout"; return 1; }
    sleep 5
  done
}

wms_login() {
  curl -fsS -X POST "$WMS_URL/api/auth/login" -H 'content-type: application/json' \
    -d "$(python3 -c 'import json,sys; print(json.dumps({"id":sys.argv[1],"password":sys.argv[2]}))' "$WMS_ADMIN_ID" "$WMS_ADMIN_PW")" \
    | python3 -c "import json,sys; print(json.load(sys.stdin)['token'])"
}

# ── 결과 집계 ───────────────────────────────────────────────────────────────
DONE=0
summarize() {
  [ "$DONE" -gt 0 ] || return 0
  {
  printf '\n%s\n' "════════════════════════════════════════════════════════════════"
  printf '%s\n' " 시험 결과"
  printf '%s\n' "════════════════════════════════════════════════════════════════"
  python3 - "$CSV" <<'PY'
import csv, sys
rows = list(csv.DictReader(open(sys.argv[1], encoding="utf-8")))
names = ["① 장애 탐지", "② 대응 요청", "③ 승인 전달", "④ 결과 수신", "⑤ 장애 극복"]
cols = ["s1_detect_sec", "s2_plan_sec", "s3_forward_sec", "s4_result_sec", "s5_resolve_sec"]
label = {"disk": "디스크 포화(DiskAlmostFull)", "oom": "메모리 초과(PodOOMKilled)", "crashloop": "반복 종료(PodCrashLooping)"}

def rate(rs):
    ok = [r for r in rs if r["result"] == "OK"]
    return len(ok), len(rs), (len(ok) / len(rs) * 100 if rs else 0.0)

s, t, p = rate(rows)
print(" 전주기 자동화 성공률 : %d / %d = %.2f%%" % (s, t, p))
print(" 판정기준 99%% 이상   : %s" % ("충족" if p >= 99.0 else "미충족"))
print()
print(" 시나리오별 성공률")
for sc in dict.fromkeys(r["scenario"] for r in rows):
    s2, t2, p2 = rate([r for r in rows if r["scenario"] == sc])
    print("   %-28s %3d / %3d  (%.2f%%)" % (label.get(sc, sc), s2, t2, p2))
print()
print(" 단계별 통과")
for n, c in zip(names, cols):
    passed = sum(1 for r in rows if r[c] not in ("", "-1") and not (r["result"] != "OK" and r["fail_stage"] == c))
    print("   %-12s %3d / %3d  (%.2f%%)" % (n, passed, t, passed / t * 100 if t else 0))
ok = [r for r in rows if r["result"] == "OK"]
if ok:
    print()
    print(" 성공 사이클 소요(초)")
    for n, c in zip(names, cols):
        v = [int(r[c]) for r in ok]
        print("   %-12s 평균 %7.1f   최소 %5d   최대 %5d" % (n, sum(v) / len(v), min(v), max(v)))
    tt = [int(r["total_sec"]) for r in ok]
    print("   %-12s 평균 %7.1f   최소 %5d   최대 %5d" % ("전체", sum(tt) / len(tt), min(tt), max(tt)))
left = [r for r in ok if r.get("chaos_left_at_resolve") == "yes"]
if left:
    print()
    print(" ※ resolved 시점에 장애 원인(Chaos 객체)이 남아 있던 성공 사이클: %d건 — 로그 확인 권장" % len(left))
fails = [r for r in rows if r["result"] != "OK"]
if fails:
    print()
    print(" 실패 사이클")
    for r in fails:
        print("   #%-4s [%s] %s" % (r["iter"], r["scenario"], r["note"]))
PY
  printf '\n%s\n' " 원본 결과 : $CSV"
  printf '%s\n'   " 실행 로그 : $LOG"
  } | tee -a "$LOG"
}
on_exit() { "$TEST_DIR/11-inject-fault.sh" --clear >/dev/null 2>&1 || true; summarize; }
trap on_exit EXIT

# ── 시작 ───────────────────────────────────────────────────────────────────
{
printf '%s\n' "════════════════════════════════════════════════════════════════"
printf '%s\n' " 장애 전주기 자동화 시험"
printf '%s\n' "   시나리오    : ${SCENARIOS[*]} (사이클마다 차례로)"
printf '%s\n' "   사이클 수   : $ITERATIONS"
printf '%s\n' "   장애 대상   : $TARGET_NODE (서버4) · $VICTIM"
printf '%s\n' "   LLM         : Local sLLM ${SLLM_MODEL} (${SLLM_URL}, 서버6 GPU) — 외부 상용 LLM 미사용"
printf '%s\n' "   워크플로우  : ${CERT_WORKFLOW_NAME} ${WFID:+(ID $WFID)}"
printf '%s\n' "   승인        : $([ "$AUTO_APPROVE" = 1 ] && echo '자동(운영자 승인 API 호출)' || echo '수동(WMS 화면에서 승인)')"
printf '%s\n' "   결과 파일   : $CSV"
printf '%s\n' "════════════════════════════════════════════════════════════════"
[ -n "$WFID" ] || printf '%s\n' "   ※ N8N_API_KEY 없음 — ① 은 Alertmanager 발화까지만 확인"
} | tee "$LOG"

echo "iter,scenario,start_utc,alert_id,log_id,exec_alert,s1_detect_sec,s2_plan_sec,s3_forward_sec,s4_result_sec,s5_resolve_sec,total_sec,react_iterations,mcp_tool_calls,solution_type,sam_status,chaos_left_at_resolve,fail_stage,result,note" > "$CSV"

RUN_START=$(date +%s)
PREV_FAILED=0
for i in $(seq 1 "$ITERATIONS"); do
  set_scenario "${SCENARIOS[$(( (i - 1) % ${#SCENARIOS[@]} ))]}"
  log ""
  log "──── 사이클 $i/$ITERATIONS [$SC → $ALERT_NAME]  ($(date '+%Y-%m-%d %H:%M:%S')) ────"
  s1=-1; s2=-1; s3=-1; s4=-1; s5=-1; AID=""; LOGID=""; EXEC_A=""; LEFT="-"
  ITERS=""; TOOLS=""; STYPE=""; SAMST=""; FAIL_STAGE=""; NOTE=""; RESULT=FAIL; T0=""
  record_row() {
    local total=-1
    [ "$RESULT" = OK ] && total=$((s1+s2+s3+s4+s5))
    echo "$i,$SC,$T0,$AID,$LOGID,$EXEC_A,$s1,$s2,$s3,$s4,$s5,$total,$ITERS,$TOOLS,$STYPE,$SAMST,$LEFT,$FAIL_STAGE,$RESULT,\"$NOTE\"" >> "$CSV"
    DONE=$((DONE+1))
  }
  fail_cycle() { FAIL_STAGE="$1"; NOTE="$2"; PREV_FAILED=1; log "  ✘ $NOTE"; record_row; }

  # ── 시작 조건: 이전 장애 회수 + 알람 해소 + 워크플로우 실행 종료 ────────────
  "$TEST_DIR/11-inject-fault.sh" --clear >/dev/null 2>&1 || true
  ABORT_FN=""
  if w=$(poll "$T_CLEAN" is_clean); then log "  · 시작 조건 확인 (${w}s)"
  else log "  ! 시작 조건 대기 ${T_CLEAN}s 초과 — 잔여 알람/실행이 있는 상태로 진행"; fi
  # 이전 사이클이 실패했으면 Alertmanager 의 해소 통지가 나갈 시간(group_interval 2분)을 더 준다.
  if [ "$PREV_FAILED" = 1 ]; then sleep 150; PREV_FAILED=0; fi

  T0=$(utc_now)
  if ! "$TEST_DIR/11-inject-fault.sh" "$SC" >>"$LOG" 2>&1; then
    fail_cycle s1_detect_sec "장애 주입 실패"; continue
  fi
  log "  · 장애 주입 완료 ($SC)"

  # ── ① 장애 탐지 ──────────────────────────────────────────────────────────
  if ! s1=$(poll "$T_DETECT" detected); then
    if am_firing; then fail_cycle s1_detect_sec "① 알람 발화는 확인됐으나 워크플로우 Webhook 미수신(${T_DETECT}s)"
    else fail_cycle s1_detect_sec "① 알람 미발화(${T_DETECT}s 초과)"; fi
    continue
  fi
  EXEC_A=$(exec_after "$T0" || true)
  log "  ✔ ① 장애 탐지 ${s1}s — Alertmanager 발화${EXEC_A:+ → 워크플로우 실행 #$EXEC_A}"

  # ── ② 대응 요청: sLLM ReAct 진단 → 계획 저장 ─────────────────────────────
  if [ -n "$EXEC_A" ]; then ABORT_FN="exec_failed $EXEC_A"; else ABORT_FN=""; fi
  s2=$(poll "$T_PLAN" plan_saved) || {
    rc=$?
    if [ $rc = 2 ]; then fail_cycle s2_plan_sec "② 워크플로우 실행 오류(exec #$EXEC_A, $(exec_status "$EXEC_A"))"
    else fail_cycle s2_plan_sec "② sLLM 대응안 생성 시간 초과(${T_PLAN}s)"; fi
    continue; }
  ABORT_FN=""
  read -r LOGID AID < <(wms_sql "select l.id, l.alert_id from alert_logs l join alerts a on a.id=l.alert_id
                                 where ${WMS_MATCH} and l.plan is not null and l.created_at > '$(sql_ts "$T0")'
                                 order by l.id desc limit 1" | tr '|' ' ') || true
  ITERS=$(wms_sql "select coalesce((tool_calls::jsonb)->>'iterations','') from alert_logs where id=$LOGID" | tr -d ' ' || true)
  TOOLS=$(wms_sql "select coalesce(jsonb_array_length((tool_calls::jsonb)->'calls'),0) from alert_logs where id=$LOGID" | tr -d ' ' || true)
  STYPE=$(wms_sql "select coalesce(solution_type,'') from alert_logs where id=$LOGID" | tr -d ' ')
  log "  ✔ ② 대응 요청 ${s2}s — WMS alert #$AID / plan #$LOGID (ReAct ${ITERS:-?}턴, MCP 도구 호출 ${TOOLS:-?}회, 유형 ${STYPE:-?})"

  # ── ③ 승인 전달 ──────────────────────────────────────────────────────────
  if [ "$AUTO_APPROVE" = 1 ]; then
    WT=$(wms_login) || { fail_cycle s3_forward_sec "③ WMS 로그인 실패"; continue; }
    curl -fsS -X POST "$WMS_URL/alerts/$AID/action" -H "Cookie: wms_auth_token=$WT" \
         --data-urlencode "decision=approved" --data-urlencode "log_id=$LOGID" >/dev/null 2>&1 \
      || { fail_cycle s3_forward_sec "③ 승인 API 호출 실패"; continue; }
  else
    log "  · WMS 화면에서 alert #$AID 를 승인하세요 → $WMS_URL/alerts/$AID"
  fi
  s3=$(poll "$T_FORWARD" forwarded) || { fail_cycle s3_forward_sec "③ 승인 전달 실패(${T_FORWARD}s 초과, status=$(alert_status "$AID"))"; continue; }
  log "  ✔ ③ 승인 전달 ${s3}s — 알람 $(alert_status "$AID")"

  # ── ④ 결과 수신: SAM 실행 결과가 WMS 에 기록 ─────────────────────────────
  s4=$(poll "$T_RESULT" result_saved) || { fail_cycle s4_result_sec "④ 조치 결과 수신 시간 초과(${T_RESULT}s, status=$(alert_status "$AID"))"; continue; }
  SAMST=$(wms_sql "select coalesce(result::jsonb->>'overallStatus','') from alert_logs where id=$LOGID" | tr -d ' ' || true)
  log "  ✔ ④ 결과 수신 ${s4}s — SAM overallStatus=${SAMST:-?}"

  # ── ⑤ 장애 극복: Alertmanager resolved → WMS resolved ───────────────────
  s5=$(poll "$T_RESOLVE" resolved) || { fail_cycle s5_resolve_sec "⑤ 장애 극복 실패(${T_RESOLVE}s 초과, status=$(alert_status "$AID"), SAM=${SAMST:-?})"; continue; }
  RTYPE=$(wms_sql "select coalesce(resolution_type,'-') from alerts where id=$AID" | tr -d ' ')
  LEFT=$(chaos_left)
  log "  ✔ ⑤ 장애 극복 ${s5}s — resolution=$RTYPE$([ "$LEFT" = yes ] && echo ' (주의: 장애 원인 Chaos 객체가 남아 있음)')"

  RESULT=OK; NOTE="resolution=$RTYPE"
  record_row
  ELAPSED=$(( $(date +%s) - RUN_START ))
  REMAIN=$(( ELAPSED / i * (ITERATIONS - i) ))
  log "  ► 사이클 $i 성공 (총 $((s1+s2+s3+s4+s5))s) · 누적 $((ELAPSED/60))분 · 남은 예상 $((REMAIN/60))분"
done
