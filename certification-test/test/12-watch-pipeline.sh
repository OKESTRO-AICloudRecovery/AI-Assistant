#!/usr/bin/env bash
# 12-watch-pipeline.sh — 장애 대응 파이프라인 전 구간을 한 화면에서 관측한다 (서버2 에서 실행).
#
#   ⓪ 장애 주입 상태 → ① Prometheus(alertrule 발화) → ② Alertmanager(라우팅) → ③ n8n(공인시험 워크플로우)
#   → ④ Local sLLM(서버6 vLLM) → ⑤ WMS(알람·계획·승인) → ⑥ SAM(조치 결과) → resolved
#
#   사용: ./12-watch-pipeline.sh          # 1회 출력
#         ./12-watch-pipeline.sh -w       # 15초마다 갱신 (Ctrl+C 로 종료)
. "$(dirname "$0")/../lib/common.sh"
load_env
require_vars PROM_URL AM_URL SLLM_URL

WFID=""
n8n_api_enabled && WFID=$(cert_workflow_id || true)

render() {
  printf '%s\n' "════════ 파이프라인 상태  $(date '+%Y-%m-%d %H:%M:%S') ════════"

  printf '\n%s\n' "⓪ 장애 주입 상태 (서버4 / chaos-victim)"
  kc -n "$FAULT_NS" get job/fault-disk-fill stresschaos/f1-oom schedule/f2-crashloop --ignore-not-found \
      -o custom-columns='종류:.kind,이름:.metadata.name,생성:.metadata.creationTimestamp' --no-headers 2>/dev/null \
    | sed 's/^/    /' | grep . || echo "    주입된 장애 없음"
  kc -n "$FAULT_NS" get pods -l "app=$VICTIM" --no-headers \
      -o custom-columns='파드:.metadata.name,상태:.status.phase,재시작:.status.containerStatuses[0].restartCount,직전종료:.status.containerStatuses[0].lastState.terminated.reason' 2>/dev/null \
    | sed 's/^/    /' || true
  node_ssh "$TARGET_NODE_IP" "df -h ${CERTDISK_MOUNT} | tail -1" 2>/dev/null | awk '{printf "    %s 사용률 %s\n", $6, $5}' || true

  printf '\n%s\n' "① Prometheus — 발화 중인 알람 (alertrule)"
  http_get "$PROM_URL/api/v1/alerts" | python3 -c "
import json,sys
try: a=json.load(sys.stdin)['data']['alerts']
except Exception: print('    (조회 실패)'); raise SystemExit
fire=[x for x in a if x['state']=='firing']
if not fire: print('    발화 중인 알람 없음')
for x in fire[:10]:
    l=x['labels']
    print('    %-18s %-9s %-16s %s' % (l.get('alertname'), l.get('severity'), l.get('instance','-'), l.get('mountpoint') or l.get('workload') or l.get('pod') or ''))
" 2>/dev/null || echo "    (조회 실패)"

  printf '\n%s\n' "② Alertmanager — 수신기별 전달 대상"
  http_get "$AM_URL/api/v2/alerts?active=true" | python3 -c "
import json,sys
try: a=json.load(sys.stdin)
except Exception: print('    (조회 실패)'); raise SystemExit
if not a: print('    보유 알람 없음')
for x in a[:10]:
    l=x['labels']; rc=','.join(r['name'] for r in x.get('receivers',[]))
    print('    %-18s %-16s %-14s → %s' % (l.get('alertname'), l.get('instance','-'), l.get('mountpoint') or l.get('workload') or '', rc))
" 2>/dev/null || echo "    (조회 실패)"

  printf '\n%s\n' "③ n8n — 공인시험 워크플로우 최근 실행 (서버5)"
  if [ -n "$WFID" ]; then
    n8n_api GET "/executions?workflowId=$WFID&limit=5" 2>/dev/null | python3 -c "
import json,sys
d=json.load(sys.stdin).get('data',[])
if not d: print('    실행 이력 없음')
for e in d:
    print('    exec#%-7s %-9s 시작 %s  종료 %s' % (e['id'], e.get('status'), (e.get('startedAt') or '-')[11:19], (e.get('stoppedAt') or '-')[11:19]))
" 2>/dev/null || echo "    (조회 실패)"
  else
    echo "    (N8N_API_KEY 없음 — n8n 화면의 Executions 에서 확인)"
  fi

  printf '\n%s\n' "④ Local sLLM — vLLM 추론 상태 (서버6)"
  http_get "$SLLM_URL/metrics" 5 | python3 -c "
import re,sys
t=sys.stdin.read()
def g(n):
    m=re.search(r'^vllm:%s\{[^}]*\} ([0-9.eE+-]+)' % n, t, re.M); return float(m.group(1)) if m else None
run,wait,kv=g('num_requests_running'),g('num_requests_waiting'),g('kv_cache_usage_perc')
if run is None: print('    (조회 실패)')
else: print('    처리 중 %d건 · 대기 %d건 · GPU KV 캐시 사용률 %.1f%%' % (run, wait or 0, (kv or 0)*100))
" 2>/dev/null || echo "    (조회 실패)"

  printf '\n%s\n' "⑤ WMS — 알람 생명주기 (서버1)"
  wms_sql "select id, name, status, coalesce(resolution_type,'-'), to_char(created_at at time zone 'Asia/Seoul','HH24:MI:SS')
           from alerts order by id desc limit 8" \
    | awk -F'|' '{printf "    #%-5s %-18s %-13s %-8s %s\n", $1,$2,$3,$4,$5}' || echo "    (DB 조회 실패)"

  printf '\n%s\n' "⑥ SAM — 최근 조치 결과 (서버1)"
  wms_sql "select alert_id, coalesce(solution_type,'-'),
                  case when result is null then '대기' else left(regexp_replace(result, '\s+', ' ', 'g'), 70) end
           from alert_logs where plan is not null order by id desc limit 5" \
    | awk -F'|' '{printf "    alert#%-5s %-4s %s\n", $1,$2,$3}' || echo "    (DB 조회 실패)"

  printf '\n%s\n' "바로가기: WMS $WMS_URL/alerts  |  Prometheus $PROM_URL/alerts  |  n8n $N8N_URL"
}

if [ "${1:-}" = "-w" ] || [ "${1:-}" = "--watch" ]; then
  while :; do clear; render; sleep 15; done
else
  render
fi
