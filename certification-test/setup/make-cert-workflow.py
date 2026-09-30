#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
make-cert-workflow.py — 운영용 n8n 워크플로우로부터 "공인시험 Local sLLM" 워크플로우 JSON 을 만든다.

운영 워크플로우(n8n/AI_Assistant_ReAct_MCP.json)는 외부 상용 LLM API 를 호출한다.
공인시험은 같은 파이프라인(알람 수신 → ReAct 진단 → 계획 → 승인 → 조치)을 그대로 쓰되,
LLM 만 로컬에 배포한 sLLM(GPU 서버의 vLLM + Llama 3.1)으로 바꿔야 한다.
노드 구조·프롬프트·파서는 유지하고 LLM 호출 경로만 치환한 **새 워크플로우**를 만든다.
기본은 운영 워크플로우와 **같은 Webhook 경로**를 쓴다. 시험 기간에는 n8n 에서 운영 워크플로우를 Unpublish 하고
이 워크플로우만 Publish 하면 Alertmanager · WMS(수락·거절 / 검증) 설정을 바꾸지 않고도 모든 요청이 로컬 sLLM 으로 간다.
(시험 후에는 반대로 전환. n8n 은 같은 경로의 워크플로우 두 개를 동시에 활성화하지 않는다.)

바뀌는 것
  1) LLM 호출 3곳(ReAct / 계획 검증 / 도구 호출 요약)
       - 호출 대상 : 외부 상용 LLM API → --llm-url (OpenAI 호환 /v1/chat/completions)
                     vLLM 기본. llama.cpp server · Ollama(/v1) 도 같은 규격이라 그대로 동작한다.
       - API 키 자격증명 제거
       - 앞뒤에 변환 노드 삽입
           ToLocalLLM(...)   : 워크플로우 내부 메시지 구조 → Chat Completions 요청
                               (도구 스키마 변환, 최종 계획 턴은 계획 JSON 스키마로 출력 강제)
           FromLocalLLM(...) : Chat Completions 응답 → 워크플로우가 해석하는 메시지 구조
                               (ReAct 가 계획 JSON 없이 끝나면 스키마 강제 재요청 1회)
  2) Webhook : 경로는 운영과 동일(alert / wms-approval / verify-plan), webhookId 만 새로 발급
       --webhook-prefix cert- 를 주면 cert-alert … 로 분리해 운영 워크플로우와 함께 활성화할 수도 있다
       (그 경우 Alertmanager 라우트 · WMS Webhook 주소를 따로 바꿔야 한다)
  3) MCP / WMS / SAM 주소 : --keep-addresses 면 운영 값 그대로, 아니면 --host 로 치환
  4) ReAct 예산 / 출력 상한, 워크플로우 이름, 노드·변수·주석의 상용 LLM 명칭 제거

사용 (기존 환경 + GPU 서버):
  python3 make-cert-workflow.py --in ../../n8n/AI_Assistant_ReAct_MCP.json --out cert-sllm-workflow.json \\
      --keep-addresses --llm-url http://10.0.1.116:8000/v1/chat/completions --model llama-3.1-8b-instruct
"""

import argparse
import json
import re
import sys
import uuid

VENDOR_URL = "https://api.anthropic.com/v1/messages"
# 변환 결과에 남아 있으면 안 되는 상용 LLM 식별자(대소문자 무시)
FORBIDDEN = re.compile(
    r"anthropic|claude|openai|api\.openai\.com|generativelanguage\.googleapis|gemini|cohere\.ai",
    re.I,
)
# 이전 환경 주소 — --host 로 치환한 경우 남아 있으면 안 된다
OLD_HOSTS = ("10.0.2.41", "10.0.1.102")

# LLM 노드 → (새 이름, 종류, 요청 body 필드명)
LLM_NODES = {
    "Claude(ReAct)": ("sLLM(ReAct)", "react", "anthropicBody"),
    "Al Assistant(Verify)": ("sLLM(Verify)", "verify", "anthropicBody"),
    "ToolCallSummarizer": ("sLLM(ToolCallSummary)", "summary", "summaryBody"),
}

# 코드·문자열 안의 상용 LLM 명칭 → 중립 명칭 (위에서부터 순서대로 적용)
RENAMES = [
    (r"anthropicBody", "llmBody"),
    (r"claudeTools", "llmTools"),
    (r"claudeResp", "llmResp"),
    (r"_claude\b", "_llm"),
    (r"Claude Messages API", "LLM 메시지 API"),
    (r"Anthropic API", "LLM API"),
    (r"\(Claude API version\)", "(LLM API version)"),
    (r"Claude", "LLM"),
    (r"claude", "llm"),
    (r"Anthropic", "LLM"),
    (r"anthropic", "llm"),
]

# ── 계획 JSON 스키마 (최종 계획 턴의 출력 강제용, 워크플로우 PLAN_RULES 와 동일 구조) ──
_STEP = {
    "type": "object",
    "properties": {
        "id": {"type": "string"},
        "command": {"type": "string"},
        "description": {"type": "string"},
    },
    "required": ["id", "command", "description"],
}
PLAN_SCHEMA = {
    "type": "object",
    "properties": {
        "version": {"type": "string"},
        "solution_type": {"type": "string", "enum": ["k8s", "ssh"]},
        "alert_summary": {"type": "string"},
        "solution_summary": {"type": "string"},
        "alert": {
            "type": "object",
            "properties": {
                "id": {"type": "null"},
                "name": {"type": "string"},
                "severity": {"type": "string"},
                "instance": {"type": "string"},
                "summary": {"type": "string"},
                "labels": {"type": "object"},
                "annotations": {"type": "object"},
            },
            "required": ["id", "name", "severity", "instance", "summary", "labels", "annotations"],
        },
        "prechecks": {"type": "array", "items": _STEP},
        "actions": {"type": "array", "items": _STEP, "minItems": 1},
        "rollback": {"type": "array", "items": _STEP, "minItems": 1},
    },
    "required": ["version", "solution_type", "alert_summary", "solution_summary",
                 "alert", "prechecks", "actions", "rollback"],
}
# 도구 호출 요약: 객체로 감싼 배열 (FromLocalLLM 이 배열만 꺼내 워크플로우에 넘긴다)
SUMMARY_SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "index": {"type": "integer"},
                    "purpose": {"type": "string"},
                    "finding": {"type": "string"},
                },
                "required": ["index", "purpose", "finding"],
            },
        },
    },
    "required": ["items"],
}

# ── 삽입 노드 코드 ─────────────────────────────────────────────────────────
TO_LOCAL_JS = r"""// ToLocalLLM: 워크플로우의 LLM 요청 구조(system / messages / tools)를
// 로컬 sLLM 의 Chat Completions(/v1) 요청으로 변환한다.  [공인시험 변환기가 삽입한 노드]
const CFG = __CFG__;
const PLAN_SCHEMA = __PLAN_SCHEMA__;
const SUMMARY_SCHEMA = __SUMMARY_SCHEMA__;

const textOf = (c) => {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((b) => (typeof b === 'string' ? b : (b && b.type === 'text' ? (b.text || '') : ''))).join('');
};

const toLocalRequest = (body) => {
  const messages = [];
  const system = textOf(body.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const m of body.messages || []) {
    if (m.role === 'assistant') {
      const uses = Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'tool_use') : [];
      const msg = { role: 'assistant', content: textOf(m.content) };
      if (uses.length) {
        msg.tool_calls = uses.map((u) => ({
          id: u.id, type: 'function',
          function: { name: u.name, arguments: JSON.stringify(u.input || {}) },
        }));
      }
      messages.push(msg);
      continue;
    }
    if (!Array.isArray(m.content)) {
      messages.push({ role: m.role || 'user', content: textOf(m.content) });
      continue;
    }
    const texts = [];
    for (const b of m.content) {
      if (b && b.type === 'tool_result') {
        messages.push({
          role: 'tool',
          tool_call_id: b.tool_use_id,
          content: typeof b.content === 'string' ? b.content : textOf(b.content),
        });
      } else if (typeof b === 'string') {
        texts.push(b);
      } else if (b && b.type === 'text') {
        texts.push(b.text || '');
      }
    }
    const joined = texts.join('').trim();
    if (joined) messages.push({ role: m.role || 'user', content: joined });
  }

  const tools = (body.tools || []).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: String(t.description || '').slice(0, 4000),
      parameters: t.input_schema || { type: 'object', properties: {} },
    },
  }));

  const req = {
    model: CFG.model,
    messages,
    temperature: CFG.temperature,
    max_tokens: Math.max(256, Math.min(Number(body.max_tokens) || CFG.maxTokens, CFG.maxTokens)),
  };
  if (tools.length) {
    req.tools = tools;                       // ReAct 조사 턴: 도구 호출 허용
    req.tool_choice = 'auto';
    // 조사 턴의 출력은 "생각 + 도구 호출"이면 충분하다. 상한을 둬 장황한 생성으로 시간이 새지 않게 한다.
    req.max_tokens = Math.min(req.max_tokens, CFG.toolTurnMaxTokens);
  } else if (CFG.kind === 'react') {
    // 최종 계획 턴: 계획 JSON 스키마로 출력 강제
    req.response_format = { type: 'json_schema', json_schema: { name: 'remediation_plan', schema: PLAN_SCHEMA } };
  } else if (CFG.kind === 'summary') {
    req.response_format = { type: 'json_schema', json_schema: { name: 'tool_call_summaries', schema: SUMMARY_SCHEMA } };
  } else {
    req.response_format = { type: 'json_object' };   // 계획 검증: JSON 객체
  }
  return req;
};

const out = [];
for (const item of $input.all()) {
  const raw = item.json[CFG.bodyField];
  const body = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
  out.push({ json: { ...item.json, llmRequest: JSON.stringify(toLocalRequest(body)) } });
}
return out;
"""

FROM_LOCAL_JS = r"""// FromLocalLLM: 로컬 sLLM 의 Chat Completions 응답을 워크플로우가 해석하는 메시지 구조
// (content[] / stop_reason / usage)로 되돌린다.  [공인시험 변환기가 삽입한 노드]
const CFG = __CFG__;
const PLAN_SCHEMA = __PLAN_SCHEMA__;

const newId = () => 'call_' + Math.random().toString(36).slice(2, 12);

const toMessage = (r) => {
  const choice = (r && Array.isArray(r.choices) && r.choices[0]) || {};
  const msg = choice.message || {};
  const text = typeof msg.content === 'string' ? msg.content : '';
  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const content = [];
  if (text.trim()) content.push({ type: 'text', text });
  for (const c of calls) {
    const fn = (c && c.function) || {};
    let args = fn.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch (e) { args = { _raw: args }; }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    content.push({ type: 'tool_use', id: (c && c.id) || newId(), name: fn.name, input: args });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  const usage = (r && r.usage) || {};
  return {
    type: 'message',
    role: 'assistant',
    model: (r && r.model) || CFG.model,
    content,
    stop_reason: calls.length ? 'tool_use' : (choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn'),
    usage: { input_tokens: Number(usage.prompt_tokens || 0), output_tokens: Number(usage.completion_tokens || 0) },
    local_llm: { plan_retry: false },
  };
};

const textOfMessage = (m) => m.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();

// ReAct 가 도구 호출 없이 끝났을 때, 텍스트에 실행 가능한 계획(actions 1개 이상)이 있는지 확인
const hasPlan = (text) => {
  const t = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const ok = (o) => !!(o && typeof o === 'object' && Array.isArray(o.actions) && o.actions.length > 0);
  try { if (ok(JSON.parse(t))) return true; } catch (e) { /* 아래에서 부분 추출 시도 */ }
  const s = t.indexOf('{');
  const e = t.lastIndexOf('}');
  if (s >= 0 && e > s) {
    try { if (ok(JSON.parse(t.slice(s, e + 1)))) return true; } catch (e2) { /* 계획 아님 */ }
  }
  return false;
};

// 요약 응답 {"items":[...]} 에서 배열만 꺼낸다(워크플로우는 배열을 기대한다).
const unwrapArray = (text) => {
  try {
    const o = JSON.parse(text);
    if (Array.isArray(o)) return text;
    if (o && typeof o === 'object') {
      const arr = Object.values(o).find((v) => Array.isArray(v));
      if (arr) return JSON.stringify(arr);
    }
  } catch (e) { /* 원문 유지 */ }
  return text;
};

const out = [];
for (const item of $input.all()) {
  let message = toMessage(item.json);

  if (CFG.kind === 'react' && message.stop_reason !== 'tool_use' && !hasPlan(textOfMessage(message))) {
    // 경량 모델이 계획 JSON 없이 대화를 끝낸 경우: 같은 맥락에 계획 JSON 스키마를 걸어 1회 재요청한다.
    const req = JSON.parse($(CFG.requestNode).first().json.llmRequest);
    delete req.tools;
    delete req.tool_choice;
    req.max_tokens = CFG.maxTokens;
    req.response_format = { type: 'json_schema', json_schema: { name: 'remediation_plan', schema: PLAN_SCHEMA } };
    req.messages = req.messages.concat([
      { role: 'assistant', content: textOfMessage(message) },
      { role: 'user', content: 'Stop investigating. Output ONLY the final remediation plan as a single JSON object that follows the schema and rules in the system prompt.' },
    ]);
    const retry = await this.helpers.httpRequest({
      method: 'POST', url: CFG.url, body: req, json: true, timeout: CFG.timeoutMs,
    });
    message = toMessage(retry);
    message.local_llm.plan_retry = true;
  }

  if (CFG.kind === 'summary') {
    const t = textOfMessage(message);
    if (t) message.content = [{ type: 'text', text: unwrapArray(t) }];
  }

  out.push({ json: message });
}
return out;
"""


def js_literal(obj):
    return json.dumps(obj, ensure_ascii=False)


def patch_code(code, a):
    """Code 노드의 상수 선언(예산 / 모델명, 필요 시 주소)을 시험 환경 값으로 치환한다."""
    code = re.sub(r"(const MAX_ITERATIONS\s*=\s*)\d+", r"\g<1>%d" % a.max_iterations, code)
    code = re.sub(r"(const MAX_TOKENS\s*=\s*)\d+", r"\g<1>%d" % a.max_tokens, code)
    code = re.sub(r"(const MODEL\s*=\s*')[^']+(')", r"\g<1>%s\g<2>" % a.model, code)
    code = re.sub(r'(model:\s*")claude[^"]*(")', r"\g<1>%s\g<2>" % a.model, code)
    if a.keep_addresses:
        return code
    code = re.sub(r"(prometheus:\s*')https?://[^']+(')", r"\g<1>http://%s:8081\g<2>" % a.host, code)
    code = re.sub(r"(loki:\s*')https?://[^']+(')", r"\g<1>http://%s:8082\g<2>" % a.host, code)
    code = re.sub(r"(k8s:\s*')https?://[^']+(')", r"\g<1>http://%s:8083\g<2>" % a.host, code)
    code = re.sub(r"(node_diag:\s*')https?://[^']+(')", r"\g<1>http://%s:8084\g<2>" % a.host, code)
    code = re.sub(r'(const callbackUrl\s*=\s*")https?://[^"]+(")',
                  r'\g<1>http://%s:%d/webhook/%swms-approval\g<2>' % (a.host, a.n8n_port, a.webhook_prefix), code)
    code = re.sub(r"https?://[0-9.]+:3000", "http://%s:3000" % a.host, code)
    code = re.sub(r"https?://[0-9.]+:9100", "http://%s:9100" % a.host, code)
    return code


def rename_text(s):
    for pat, rep in RENAMES:
        s = re.sub(pat, rep, s)
    return s


def new_code_node(name, code, position):
    return {
        "parameters": {"jsCode": code},
        "id": str(uuid.uuid4()),
        "name": name,
        "type": "n8n-nodes-base.code",
        "typeVersion": 2,
        "position": position,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="src", required=True, help="원본(운영) 워크플로우 JSON")
    ap.add_argument("--out", dest="dst", required=True, help="생성할 공인시험 워크플로우 JSON")
    ap.add_argument("--llm-url", required=True,
                    help="로컬 sLLM Chat Completions 주소 (예: http://<GPU 서버>:8000/v1/chat/completions)")
    ap.add_argument("--model", required=True, help="로컬 sLLM 모델 이름 (vLLM --served-model-name)")
    ap.add_argument("--keep-addresses", action="store_true",
                    help="MCP/WMS/SAM/승인 콜백 주소를 운영 워크플로우 값 그대로 둔다(기존 환경에서 시험)")
    ap.add_argument("--host", help="MCP/WMS/SAM/n8n 서버 IP (--keep-addresses 가 아닐 때)")
    ap.add_argument("--n8n-port", type=int, default=5678)
    ap.add_argument("--temperature", type=float, default=0.1)
    ap.add_argument("--max-iterations", type=int, default=4, help="ReAct 도구 호출 턴 수")
    ap.add_argument("--max-tokens", type=int, default=4096, help="LLM 호출 1회 출력 상한")
    ap.add_argument("--tool-turn-max-tokens", type=int, default=1536,
                    help="도구 호출 턴의 출력 상한(장황한 턴으로 시간이 새지 않도록 제한)")
    ap.add_argument("--http-timeout-sec", type=int, default=600)
    ap.add_argument("--webhook-prefix", default="",
                    help="Webhook 경로 접두사(기본 없음 = 운영과 같은 경로, 전환 방식). "
                         "예: cert- → 운영 워크플로우와 함께 활성화(라우트·WMS 주소 별도 변경 필요)")
    ap.add_argument("--name", default="AI Assistant (ReAct + MCP) — 공인시험 Local sLLM")
    a = ap.parse_args()
    if not a.keep_addresses and not a.host:
        ap.error("--host 또는 --keep-addresses 가 필요합니다")

    with open(a.src, encoding="utf-8") as f:
        wf = json.load(f)

    llm_url = a.llm_url
    timeout_ms = a.http_timeout_sec * 1000
    nodes = wf["nodes"]
    conns = wf["connections"]
    by_name = {n["name"]: n for n in nodes}
    count = {"llm": 0, "wms": 0, "sam": 0, "code": 0}

    missing = [n for n in LLM_NODES if n not in by_name]
    if missing:
        print("오류: 원본 워크플로우에서 LLM 노드를 찾지 못했습니다: %s" % missing, file=sys.stderr)
        return 1

    # 1) Webhook ID 새로 발급(경로는 접두사가 있을 때만 분리) / 주소 / 상수 치환
    for node in nodes:
        params = node.get("parameters") or {}
        if node["type"] == "n8n-nodes-base.webhook":
            if a.webhook_prefix:
                params["path"] = a.webhook_prefix + params["path"]
            node["webhookId"] = str(uuid.uuid4())
        elif node["type"] == "n8n-nodes-base.httpRequest" and not a.keep_addresses:
            url = params.get("url") or ""
            if VENDOR_URL not in url:
                if ":3000/" in url:
                    params["url"] = re.sub(r"https?://[0-9.]+:3000", "http://%s:3000" % a.host, url)
                    count["wms"] += 1
                elif ":9100/" in url:
                    params["url"] = re.sub(r"https?://[0-9.]+:9100", "http://%s:9100" % a.host, url)
                    count["sam"] += 1
        elif node["type"] == "n8n-nodes-base.code":
            code = params.get("jsCode") or ""
            new = patch_code(code, a)
            if new != code:
                params["jsCode"] = new
                count["code"] += 1

    # 2) LLM 노드 → 로컬 sLLM 호출 + 변환 노드 삽입
    for old, (new_name, kind, body_field) in LLM_NODES.items():
        llm = by_name[old]
        if VENDOR_URL not in (llm["parameters"].get("url") or ""):
            print("오류: %s 노드의 호출 대상이 예상과 다릅니다" % old, file=sys.stderr)
            return 1
        label = {"react": "ReAct", "verify": "Verify", "summary": "ToolCallSummary"}[kind]
        to_name = "ToLocalLLM(%s)" % label
        from_name = "FromLocalLLM(%s)" % label

        llm["name"] = new_name
        llm["parameters"] = {
            "method": "POST",
            "url": llm_url,
            "sendHeaders": True,
            "headerParameters": {"parameters": [{"name": "content-type", "value": "application/json"}]},
            "sendBody": True,
            "specifyBody": "json",
            "jsonBody": "={{ $json.llmRequest }}",
            "options": {"timeout": timeout_ms},
        }
        llm.pop("credentials", None)
        count["llm"] += 1

        cfg_to = {"kind": kind, "bodyField": rename_text(body_field), "model": a.model,
                  "temperature": a.temperature, "maxTokens": a.max_tokens,
                  "toolTurnMaxTokens": a.tool_turn_max_tokens}
        cfg_from = {"kind": kind, "model": a.model, "url": llm_url, "timeoutMs": timeout_ms,
                    "maxTokens": a.max_tokens, "requestNode": to_name}
        to_code = (TO_LOCAL_JS.replace("__CFG__", js_literal(cfg_to))
                   .replace("__PLAN_SCHEMA__", js_literal(PLAN_SCHEMA))
                   .replace("__SUMMARY_SCHEMA__", js_literal(SUMMARY_SCHEMA)))
        from_code = (FROM_LOCAL_JS.replace("__CFG__", js_literal(cfg_from))
                     .replace("__PLAN_SCHEMA__", js_literal(PLAN_SCHEMA)))
        x, y = llm.get("position", [0, 0])
        nodes.append(new_code_node(to_name, to_code, [x - 120, y + 220]))
        nodes.append(new_code_node(from_name, from_code, [x + 120, y + 220]))

        # 연결 재배선: (상류) → ToLocalLLM → sLLM → FromLocalLLM → (하류)
        for src, spec in conns.items():
            for outputs in spec.get("main", []):
                for edge in outputs or []:
                    if edge.get("node") == old:
                        edge["node"] = to_name
        downstream = conns.pop(old, {"main": [[]]})
        conns[to_name] = {"main": [[{"node": new_name, "type": "main", "index": 0}]]}
        conns[new_name] = {"main": [[{"node": from_name, "type": "main", "index": 0}]]}
        conns[from_name] = downstream

    # 3) 노드·변수·주석의 상용 LLM 명칭 제거 (코드 안 $('노드명') 참조 포함)
    for node in nodes:
        params = node.get("parameters") or {}
        if node["type"] == "n8n-nodes-base.code" and "jsCode" in params:
            params["jsCode"] = rename_text(params["jsCode"])
        node["name"] = rename_text(node["name"])
        if isinstance(node.get("notes"), str):
            node["notes"] = rename_text(node["notes"])
    wf["connections"] = json.loads(rename_text(json.dumps(conns, ensure_ascii=False)))
    for k in ("pinData", "id", "versionId", "activeVersionId", "meta", "tags"):
        wf.pop(k, None)
    wf["name"] = a.name
    wf["active"] = False

    raw = json.dumps(wf, ensure_ascii=False, indent=2)

    # 4) 검증
    problems = []
    hits = sorted(set(m.group(0).lower() for m in FORBIDDEN.finditer(raw)))
    if hits:
        problems.append("상용 LLM 식별자가 남아 있습니다: %s" % ", ".join(hits))
    if not a.keep_addresses and a.host not in OLD_HOSTS:
        left = [h for h in OLD_HOSTS if h in raw]
        if left:
            problems.append("이전 환경 주소가 남아 있습니다: %s" % ", ".join(left))
    if raw.count(llm_url) != 3 + 3:   # HTTP 노드 3 + FromLocalLLM 재요청 설정 3
        problems.append("로컬 sLLM 엔드포인트 참조 수가 예상과 다릅니다(%d)" % raw.count(llm_url))
    names = [n["name"] for n in wf["nodes"]]
    if len(names) != len(set(names)):
        problems.append("노드 이름이 중복됩니다")
    for src, spec in wf["connections"].items():
        for outputs in spec.get("main", []):
            for edge in outputs or []:
                if edge["node"] not in names:
                    problems.append("연결 대상 노드가 없습니다: %s → %s" % (src, edge["node"]))
    if problems:
        for p in problems:
            print("오류: " + p, file=sys.stderr)
        return 1

    with open(a.dst, "w", encoding="utf-8") as f:
        f.write(raw)

    hooks = [n["parameters"]["path"] for n in wf["nodes"] if n["type"] == "n8n-nodes-base.webhook"]
    print("생성: %s" % a.dst)
    print("  이름                 : %s" % a.name)
    print("  LLM 호출 치환        : %d곳 → %s (%s)" % (count["llm"], llm_url, a.model))
    print("  변환 노드 삽입       : %d개 (ToLocalLLM / FromLocalLLM)" % (count["llm"] * 2))
    print("  Webhook 경로         : %s" % ", ".join(hooks))
    if a.keep_addresses:
        print("  MCP / WMS / SAM 주소 : 운영 워크플로우 값 유지")
    else:
        print("  WMS / SAM 주소 치환  : %d곳 / %d곳 → %s" % (count["wms"], count["sam"], a.host))
    print("  ReAct 예산           : %d턴 / 최대 %d토큰" % (a.max_iterations, a.max_tokens))
    print("  검증                 : 외부 상용 LLM 호출·식별자 없음 ✔")
    return 0


if __name__ == "__main__":
    sys.exit(main())
