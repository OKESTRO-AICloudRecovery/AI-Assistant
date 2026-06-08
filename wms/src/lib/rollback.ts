// rollback 단계의 "의미 있음" 여부 판정 — n8n 측 정리 로직과 같은 기준을 둔다.
// (참고: n8n 워크플로우 cleanStep / isNoOpCommand / isNoRollbackId 와 동일)
//
// 사용처:
//  - UI: PlanHistory 가 "rollback 명령 없음" 비활성 버튼을 띄울지 결정
//  - API: SRM 으로 보낼 때 의미 없는 step 은 제거하고 보낸다
//
// 단일 step 의 의미 없음 기준:
//   1) command 가 no-op (null/빈문자열/true/exit 0/콜론/주석 등)
//   2) id 가 "none", "noop", "skip", "norollback" 등 정규화 매칭

export type RollbackStep = {
  id: string;
  command: string;
  description: string;
};

function isNoOpCommand(cmd: unknown): boolean {
  if (cmd === null || cmd === undefined) return true;
  if (typeof cmd !== "string") return false;
  const trimmed = cmd.trim().toLowerCase();
  if (trimmed === "") return true;
  if (trimmed === "true") return true;
  if (trimmed === ":") return true;
  if (trimmed === "exit 0") return true;
  if (trimmed === "/bin/true") return true;
  if (trimmed.startsWith("#")) return true;
  return false;
}

function isNoRollbackId(id: unknown): boolean {
  if (typeof id !== "string") return false;
  const normalized = id.trim().toLowerCase().replace(/[-_\s]/g, "");
  return (
    ["none", "noop", "skip"].includes(normalized) ||
    normalized.includes("norollback")
  );
}

// step 객체에서 의미 있는 필드만 추리고 (id, command, description), 객체가 아니면 null.
function cleanStep(step: unknown): RollbackStep | null {
  if (!step || typeof step !== "object") return null;
  const s = step as Record<string, unknown>;
  return {
    id: typeof s.id === "string" ? s.id : "",
    command: typeof s.command === "string" ? s.command : "",
    description: typeof s.description === "string" ? s.description : "",
  };
}

// plan.rollback 배열을 정리해 의미 있는 step 만 남긴 결과를 반환한다.
// 모든 step 이 no-op 이면 빈 배열 반환 — UI 는 이걸로 "rollback 없음" 을 판정한다.
export function cleanRollbackSteps(raw: unknown): RollbackStep[] {
  if (!Array.isArray(raw)) return [];
  const cleaned = raw
    .map(cleanStep)
    .filter((s): s is RollbackStep => s !== null);
  if (cleaned.length === 0) return [];
  const allNoOp = cleaned.every(
    (s) => isNoOpCommand(s.command) || isNoRollbackId(s.id),
  );
  return allNoOp ? [] : cleaned;
}

// plan 페이로드(unknown) 에서 rollback 부분만 추출 후 cleansing.
// plan 이 객체가 아니거나 rollback 이 없거나 의미 있는 step 이 없으면 빈 배열.
export function extractCleanRollback(plan: unknown): RollbackStep[] {
  if (!plan || typeof plan !== "object") return [];
  const r = (plan as { rollback?: unknown }).rollback;
  return cleanRollbackSteps(r);
}
