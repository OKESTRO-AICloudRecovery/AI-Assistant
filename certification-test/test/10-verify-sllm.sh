#!/usr/bin/env bash
# 10-verify-sllm.sh — "워크플로우 자동화 도구 기반 Local sLLM 지원" 항목별 확인 및 증빙 생성.
#
#   (가) 로컬에 배포한 추론 엔진(vLLM, 서버6)이 응답하고 지정 모델을 서빙하는가
#   (나) 로컬 sLLM 이 도구 호출(tool calling)을 생성하는가 — ReAct 진단의 전제
#   (다) 추론이 서버6 의 GPU 에서 수행되는가 (GPU KV 캐시 사용)
#   (라) n8n(서버5)의 공인시험 워크플로우가 활성 상태이고, LLM 호출이 모두 로컬 sLLM 을 향하며
#        외부 상용 LLM 주소·식별자가 없는가
#   결과: results/sllm-verify-<일시>.txt
. "$(dirname "$0")/../lib/common.sh"
load_env
require_cmd curl python3
require_vars SERVER6_IP SLLM_URL SLLM_MODEL N8N_URL

OUT="$(result_path sllm-verify).txt"
PASS=0; FAIL=0
record() { printf '%s\n' "$*" >> "$OUT"; }
pass()   { ok "$1"; record "[PASS] $1"; PASS=$((PASS+1)); }
fail()   { warn "$1"; record "[FAIL] $1"; FAIL=$((FAIL+1)); }
check()  { local d="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$d"; else fail "$d"; fi; }

record "=== Local sLLM 지원 검증 $(date '+%Y-%m-%d %H:%M:%S') ==="
record "로컬 sLLM: $SLLM_URL (서버6)   모델: $SLLM_MODEL"
record ""

step "(가) 로컬 추론 엔진(vLLM) 동작 · 모델 서빙"
VER=$(http_get "$SLLM_URL/version" 5)
record "추론 엔진: vLLM $VER"; echo "    vLLM $VER"
check "로컬 추론 엔진 응답 ($SLLM_URL)" test -n "$VER"
MODELS=$(http_get "$SLLM_URL/v1/models" 10 | python3 -c "
import json,sys
for m in json.load(sys.stdin).get('data',[]): print('%s (max_model_len=%s, 원본=%s)' % (m['id'], m.get('max_model_len'), m.get('root')))
" 2>/dev/null || true)
record "서빙 모델: $MODELS"; echo "    서빙 모델: $MODELS"
check "지정 모델($SLLM_MODEL) 서빙" bash -c "echo '$MODELS' | grep -q '^$SLLM_MODEL '"

step "(나) 도구 호출(tool calling) 생성"
TRESP=$(sllm_chat "{\"model\":\"$SLLM_MODEL\",\"max_tokens\":256,\"temperature\":0.1,\"tool_choice\":\"auto\",
  \"messages\":[{\"role\":\"system\",\"content\":\"You are an SRE agent. Use the tool to inspect before answering.\"},
               {\"role\":\"user\",\"content\":\"노드 ${TARGET_NODE:-k3s-worker-svc} 의 파일시스템 사용률을 조회해줘.\"}],
  \"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"filesystem_usage\",\"description\":\"노드 파일시스템 사용률 조회\",
             \"parameters\":{\"type\":\"object\",\"properties\":{\"node\":{\"type\":\"string\"}},\"required\":[\"node\"]}}}]}" 2>/dev/null || true)
CALLS=$(printf '%s' "$TRESP" | python3 -c "
import json,sys
m=json.load(sys.stdin)['choices'][0]['message']
print('; '.join('%s %s' % (c['function']['name'], c['function']['arguments']) for c in (m.get('tool_calls') or [])))" 2>/dev/null || true)
record "도구 호출: ${CALLS:-없음}"; echo "    도구 호출: ${CALLS:-없음}"
check "로컬 sLLM 이 도구 호출을 생성" test -n "$CALLS"

step "(다) 서버6 GPU 추론"
GPU=$(http_get "$SLLM_URL/metrics" 10 | python3 -c "
import re,sys
t=sys.stdin.read()
m=re.search(r'^vllm:(?:kv|gpu)_cache_usage_perc\{[^}]*\} ([0-9.eE+-]+)', t, re.M)
c=re.search(r'^vllm:cache_config_info\{([^}]*)\}', t, re.M)
util=re.search(r'gpu_memory_utilization=\"([^\"]+)\"', c.group(1)).group(1) if c and 'gpu_memory_utilization' in c.group(1) else '?'
blocks=re.search(r'num_gpu_blocks=\"([^\"]+)\"', c.group(1)).group(1) if c and 'num_gpu_blocks' in c.group(1) else '?'
print('GPU KV 캐시 블록 %s개 · GPU 메모리 사용 설정 %s · 현재 KV 캐시 사용률 %s' % (blocks, util, m.group(1) if m else '?') if (m or c) else '')
" 2>/dev/null || true)
record "GPU: ${GPU:-확인 불가}"; echo "    ${GPU:-확인 불가}"
check "추론 엔진이 GPU KV 캐시로 동작(GPU 추론)" bash -c "echo '$GPU' | grep -q 'GPU KV 캐시 블록 [0-9]'"
echo "    ※ 서버6 에서 'nvidia-smi' 로 vLLM 프로세스의 GPU 메모리 점유도 함께 확인한다"

step "(라) 공인시험 워크플로우 (n8n, 서버5)"
if n8n_api_enabled; then
  WFID=$(cert_workflow_id)
  WFJSON=$( [ -n "$WFID" ] && n8n_api GET "/workflows/$WFID" 2>/dev/null || true)
  if [ -z "$WFJSON" ]; then
    fail "공인시험 워크플로우('$CERT_WORKFLOW_NAME')를 n8n 에서 찾을 수 없습니다"
  else
    SUMMARY=$(printf '%s' "$WFJSON" | python3 -c "
import json,re,sys
w=json.load(sys.stdin); local=sys.argv[1]
llm=[n for n in w['nodes'] if n['type'].endswith('httpRequest') and (n['parameters'].get('url') or '').endswith('/v1/chat/completions')]
raw=json.dumps(w['nodes'], ensure_ascii=False)
vendor=sorted(set(m.group(0).lower() for m in re.finditer(r'anthropic|claude|openai|generativelanguage|gemini|cohere', raw, re.I)))
hooks=[n['parameters']['path'] for n in w['nodes'] if n['type'].endswith('webhook')]
print(w.get('active')); print(len(llm)); print(sum(1 for n in llm if n['parameters']['url']==local)); print(','.join(vendor) or '-')
print('    이름    : ' + w.get('name',''))
print('    Webhook : ' + ', '.join('/webhook/'+h for h in hooks))
for n in llm: print('    LLM 호출: %-22s → %s' % (n['name'], n['parameters']['url']))
" "$SLLM_URL/v1/chat/completions")
    ACTIVE=$(echo "$SUMMARY" | sed -n 1p); N_LLM=$(echo "$SUMMARY" | sed -n 2p)
    N_LOCAL=$(echo "$SUMMARY" | sed -n 3p); VENDOR=$(echo "$SUMMARY" | sed -n 4p)
    echo "$SUMMARY" | tail -n +5; record "$(echo "$SUMMARY" | tail -n +5)"
    check "공인시험 워크플로우 활성 상태" test "$ACTIVE" = True
    check "LLM 호출 ${N_LLM}곳이 모두 로컬 sLLM($SLLM_URL/v1/chat/completions)을 호출" \
      bash -c "[ '${N_LLM:-0}' -ge 3 ] && [ '$N_LLM' = '$N_LOCAL' ]"
    check "워크플로우에 외부 상용 LLM 주소·식별자 없음" test "$VENDOR" = "-"
  fi
else
  warn "N8N_API_KEY 가 없어 건너뜁니다 — n8n 화면에서 워크플로우 활성 상태와 sLLM 노드 주소를 확인하세요"
  record "[INFO] (라) N8N_API_KEY 없음 — n8n 화면에서 확인"
fi

record ""
record "=== 결과: PASS ${PASS} / FAIL ${FAIL} ==="
echo
echo "증빙 파일: $OUT"
[ "$FAIL" -eq 0 ] && ok "Local sLLM 지원 검증 통과 (${PASS}항목)" || die "실패 ${FAIL}항목 — $OUT 확인"
