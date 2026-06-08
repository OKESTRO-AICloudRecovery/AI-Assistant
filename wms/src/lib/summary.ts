// 한글 요약 fallback — DB에 koSummary/koPlanSummary 가 비어있을 때 사용.
// LLM 호출 없이 기존 데이터 + 한글 템플릿으로 한 문장을 만든다.

export type AlertCoreFields = {
  name: string;
  severity: string;
  instance: string;
  summary: string;
  koSummary: string | null;
  annotations: string | null;
  // n8n LLM 이 만든 alert_summary — JSON.stringify 된 문자열로 저장된다.
  // 단순 문자열일 수도 객체일 수도 있다 (LLM 출력 형태에 따라 달라짐).
  alertSummary?: string | null;
};

// alert_summary / solution_summary 가 JSON.stringify 되어 저장돼 있으므로 꺼낼 때 한 번 풀어준다.
// 문자열 그대로 / { text: "..." } / { summary: "..." } / { ko: "..." } 등 여러 모양을 흡수.
function extractStoredText(stored: string | null | undefined): string | null {
  if (!stored) return null;
  try {
    const v: unknown = JSON.parse(stored);
    if (typeof v === "string") return v.trim() || null;
    if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      for (const k of ["ko", "text", "summary", "message", "description"]) {
        const s = obj[k];
        if (typeof s === "string" && s.trim()) return s.trim();
      }
      // 모르는 구조면 그대로 JSON 으로 보여준다 — 적어도 사용자가 원본을 확인 가능.
      return JSON.stringify(v);
    }
    return null;
  } catch {
    // JSON 이 아니면 단순 문자열로 간주
    const t = String(stored).trim();
    return t || null;
  }
}

const SEVERITY_KO: Record<string, string> = {
  critical: "심각",
  warning: "경고",
  info: "정보",
};

export function alertKoSummary(a: AlertCoreFields): string {
  // 1순위 — n8n LLM 이 만든 alert_summary (JSON 으로 저장된 문자열 / 객체)
  const fromLlm = extractStoredText(a.alertSummary);
  if (fromLlm) return fromLlm;

  // 2순위 — 기존 ko_summary 컬럼 (구버전 데이터 호환)
  if (a.koSummary && a.koSummary.trim()) return a.koSummary;

  // 3순위 — Prometheus annotations.summary (한글일 수도 있음)
  try {
    if (a.annotations) {
      const v = JSON.parse(a.annotations);
      if (v && typeof v === "object") {
        const s = (v as Record<string, unknown>).summary;
        if (typeof s === "string" && s.trim()) return s;
      }
    }
  } catch {
    // ignore — fallback 으로 내려간다
  }

  const sev = SEVERITY_KO[a.severity] ?? a.severity;
  return `${a.instance}에서 ${a.name} 알람이 발생했습니다. (심각도: ${sev})`;
}

export type PlanCoreFields = {
  koPlanSummary: string | null;
  plan: string | null;
  // n8n LLM 이 만든 solution_summary — JSON.stringify 된 문자열로 저장.
  solutionSummary?: string | null;
};

export function planKoSummary(log: PlanCoreFields): string {
  // 1순위 — n8n LLM 이 만든 solution_summary
  const fromLlm = extractStoredText(log.solutionSummary);
  if (fromLlm) return fromLlm;

  // 2순위 — 기존 ko_plan_summary 컬럼 (구버전 데이터 호환)
  if (log.koPlanSummary && log.koPlanSummary.trim()) return log.koPlanSummary;

  // 3순위 — plan 안의 actions[].description 을 모아 한 문장으로
  if (!log.plan) return "해결 계획이 아직 도착하지 않았습니다.";
  try {
    const v = JSON.parse(log.plan);
    if (v && typeof v === "object") {
      const actions = (v as Record<string, unknown>).actions;
      if (Array.isArray(actions) && actions.length > 0) {
        const descs = actions
          .map((a) => {
            if (a && typeof a === "object") {
              const d = (a as Record<string, unknown>).description;
              if (typeof d === "string" && d.trim()) return d.trim();
            }
            return null;
          })
          .filter((s): s is string => Boolean(s));
        if (descs.length > 0) {
          return descs.length === 1
            ? descs[0]
            : `${descs[0]} 외 ${descs.length - 1}건의 조치를 순차 적용합니다.`;
        }
      }
    }
  } catch {
    // ignore
  }
  return "도착한 해결 계획을 검토해 주세요.";
}

export type ResultCoreFields = {
  koResultSummary: string | null;
  result: string | null;
};

export function resultKoSummary(log: ResultCoreFields): string | null {
  if (log.koResultSummary && log.koResultSummary.trim()) return log.koResultSummary;
  if (!log.result) return null;
  try {
    const v = JSON.parse(log.result);
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      const notes = typeof o.notes === "string" ? o.notes : null;
      const status = typeof o.status === "string" ? o.status : null;
      if (notes && notes.trim()) return notes;
      if (status) return `해결책 적용 결과: ${status}`;
    }
  } catch {
    // ignore
  }
  return "해결책 적용 결과가 기록되었습니다.";
}
