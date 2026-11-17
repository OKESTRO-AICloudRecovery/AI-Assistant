import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { listAlertsByStatus } from "@/lib/alerts";
import { isAlertVisibleToOwner } from "@/lib/alertVisibility";
import {
  alertKoSummary,
  planKoSummary,
  resultKoSummary,
} from "@/lib/summary";
// planKoSummary 는 PlanHistory 의 각 차수 row 에서 사용한다.
import AutoRefresh from "../AutoRefresh";
import AlertListSection from "../AlertListSection";
import { STATUS_SECTION_TITLES } from "../sectionTitles";
import PlanModalButton from "./PlanModalButton";
import RawDataButton from "./RawDataButton";
import PlanActionButtons, { type ApprovalState } from "./PlanActionButtons";
import RollbackButton from "./RollbackButton";
import ToolResult from "./ToolResult";
import { extractCleanRollback } from "@/lib/rollback";

export const dynamic = "force-dynamic";

function safeParse(s: string | null): unknown | null {
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

function pretty(v: unknown): string {
  return JSON.stringify(v, null, 2);
}

// plan 페이로드에서 rollback 배열을 꺼내고 no-op step 을 정리한다 — @/lib/rollback 위임.
// 모든 step 이 no-op (id "none/noop/skip", command 가 ":"/"true"/"exit 0"/주석 등) 이면 빈 배열.
function extractRollbackArray(plan: unknown) {
  return extractCleanRollback(plan);
}

const HEADLINE_BY_STATUS: Record<string, string> = {
  unseen: "안 본 알람 상세",
  regenerating: "해결책 재생성 중 알람 상세",
  in_progress: "수행 중 알람 상세",
  done: "수행 완료 알람 상세 (해결 확인 대기)",
  resolved: "해결 완료 알람 상세",
};

export default async function AlertShow({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await getSession();
  if (!session) redirect("/login");

  const { id: idStr } = await params;
  const id = Number(idStr);
  if (!Number.isInteger(id)) notFound();

  const [alert, alertsByStatus] = await Promise.all([
    prisma.alert.findUnique({
      where: { id },
      include: { logs: { orderBy: { createdAt: "asc" } } },
    }),
    listAlertsByStatus(session.userId),
  ]);
  if (!alert) notFound();

  // 다른 사용자 노드에만 매칭된 알람은 볼 수 없게 막는다.
  // 노드 매칭이 전혀 없는 알람은 안전망으로 모두에게 허용 (alertVisibility 의 정책과 동일).
  const visible = await isAlertVisibleToOwner(
    { id: alert.id, instance: alert.instance, labels: alert.labels, ownerId: alert.ownerId },
    session.userId,
  );
  if (!visible) notFound();

  const labels = safeParse(alert.labels);
  const annotations = safeParse(alert.annotations);

  const koSummary = alertKoSummary({
    name: alert.name,
    severity: alert.severity,
    instance: alert.instance,
    summary: alert.summary,
    koSummary: alert.koSummary,
    annotations: alert.annotations,
    alertSummary: alert.alertSummary,
  });

  // 해결책 요약은 차수마다 달라서 상단에 하나만 보여주지 않고, PlanHistory 의 각 차수 아래에 노출한다.
  const latestResultLog = [...alert.logs].reverse().find((l) => l.result) ?? null;
  const koResult = latestResultLog
    ? resultKoSummary({
        result: latestResultLog.result,
        koResultSummary: latestResultLog.koResultSummary,
      })
    : null;

  return (
    <div className="wms-detail">
      <div className="top-bar top-bar--detail">
        <Link className="back" href="/alerts">
          &laquo; 알람 목록으로
        </Link>
      </div>

      <div className="detail-grid">
        {/* 중앙 — 알람 상세 본문 (좌측 공간은 비워둠) */}
        <main className="detail-main">
          <h1 className="detail-title">{HEADLINE_BY_STATUS[alert.status] ?? "알람 상세"}</h1>

          {/* 상단: 알람 정보 / 한글 요약 — 2열 분할 */}
          <div className="detail-two-col">
            <div className="box detail-info">
              <div className="box-title">알람 정보</div>
              <dl className="kv">
                <div className="kv__row">
                  <dt>제목</dt>
                  <dd>{alert.name}</dd>
                </div>
                <div className="kv__row">
                  <dt>심각도</dt>
                  <dd>
                    <SeverityBadge severity={alert.severity} />
                  </dd>
                </div>
                <div className="kv__row">
                  <dt>인스턴스</dt>
                  <dd>{alert.instance}</dd>
                </div>
                {alert.category && (
                  <div className="kv__row">
                    <dt>카테고리</dt>
                    <dd>{alert.category}</dd>
                  </div>
                )}
                {alert.fingerprint && (
                  <div className="kv__row">
                    {/* firing 저장 ↔ resolved 매칭 키. raw Alertmanager fingerprint 또는 grp:<groupKey해시>. */}
                    <dt>fingerprint</dt>
                    <dd><code>{alert.fingerprint}</code></dd>
                  </div>
                )}
              </dl>
            </div>

            <div className="box detail-summary">
              <div className="box-title">문제 요약</div>
              <p className="ko-summary">{koSummary}</p>
              {koResult && (
                <>
                  <div className="box-title" style={{ marginTop: 16 }}>
                    해결 결과
                  </div>
                  <p className="ko-summary">{koResult}</p>
                </>
              )}
            </div>
          </div>

          {/* 원본 데이터 — PlanHistory 위. 버튼 클릭 시 펼침, 내부는 세로 스택 */}
          <RawDataButton hint="알람 원문 · Labels · Annotations">
            <section>
              <div className="box-title">알람 상세 내용 (원문)</div>
              <pre>{alert.summary}</pre>
            </section>
            {labels !== null && (
              <section>
                <div className="box-title">Labels</div>
                <pre>{pretty(labels)}</pre>
              </section>
            )}
            {annotations !== null && (
              <section>
                <div className="box-title">Annotations</div>
                <pre>{pretty(annotations)}</pre>
              </section>
            )}
          </RawDataButton>

          {/* 모든 상태에서 plan 이력 + per-log 액션 노출.
             status 무관하게 사용자가 각 해결책을 수락/거절/검증할 수 있다. */}
          <PlanHistory
            alertId={alert.id}
            alertStatus={alert.status}
            allLogs={alert.logs}
            resultFirst={alert.status === "done"}
          />

          <StatusBanner
            status={alert.status}
            lastActivityAt={
              // 10분 경과 강조 여부 계산용 — done 상태에서만 의미가 있다.
              alert.logs.reduce<Date>(
                (acc, l) => (l.updatedAt > acc ? l.updatedAt : acc),
                alert.updatedAt,
              )
            }
          />
        </main>

        {/* 우측 — 알람 목록 네비게이션 (이전에 좌측에 있던 것) */}
        <aside className="detail-nav">
          <h2 className="detail-aside-title">알람 목록</h2>
          <AlertListSection
            title={STATUS_SECTION_TITLES.unseen.title}
            alerts={alertsByStatus.unseen}
            emptyText={STATUS_SECTION_TITLES.unseen.emptyText}
            variant="sidebar"
            activeId={id}
          />
          <AlertListSection
            title={STATUS_SECTION_TITLES.regenerating.title}
            alerts={alertsByStatus.regenerating}
            emptyText={STATUS_SECTION_TITLES.regenerating.emptyText}
            variant="sidebar"
            activeId={id}
          />
          <AlertListSection
            title={STATUS_SECTION_TITLES.in_progress.title}
            alerts={alertsByStatus.in_progress}
            emptyText={STATUS_SECTION_TITLES.in_progress.emptyText}
            variant="sidebar"
            activeId={id}
          />
          <AlertListSection
            title={STATUS_SECTION_TITLES.done.title}
            alerts={alertsByStatus.done}
            emptyText={STATUS_SECTION_TITLES.done.emptyText}
            variant="sidebar"
            activeId={id}
          />
          <AlertListSection
            title={STATUS_SECTION_TITLES.resolved.title}
            alerts={alertsByStatus.resolved}
            emptyText={STATUS_SECTION_TITLES.resolved.emptyText}
            variant="sidebar"
            activeId={id}
            showResolutionType
            seeMoreHref="/alerts/status/resolved"
            badgeText="3일 이내"
          />
        </aside>
      </div>

      <AutoRefresh intervalMs={10000} />
    </div>
  );
}

function SeverityBadge({ severity }: { severity: string }) {
  const cls = ["critical", "warning", "info"].includes(severity)
    ? `severity severity--${severity}`
    : "severity";
  return <span className={cls}>{severity}</span>;
}

type LogRow = {
  id: number;
  feedback: string | null;
  plan: string | null;
  result: string | null;
  isApprove: boolean | null;
  verifyResult: string | null;
  verifiedAt: Date | null;
  solutionType: string | null;
  solutionSummary: string | null;
  koPlanSummary: string | null;
  toolCalls: string | null;
  rollbackAppliedAt: Date | null;
  rollbackBy: string | null;
  rollbackResult: string | null;
};

// solution_type 은 자유 문자열 컬럼 — 화면에서만 알려진 값을 예쁘게 보여주고,
// 미래 확장(예: "ansible") 이 들어와도 원문 문자열을 그대로 노출하도록 한다.
// "ssh" 는 "node" 의 예전 이름이라(SAM 실행 경로 전환) 과거 이력도 Node 로 보여준다.
const SOLUTION_TYPE_LABELS: Record<string, string> = {
  k8s: "K8s",
  node: "Node",
};
const SOLUTION_TYPE_ALIASES: Record<string, string> = {
  ssh: "node",
};

function SolutionTypeBadge({ value }: { value: string | null }) {
  if (!value) return null;
  const raw = value.trim().toLowerCase();
  const key = SOLUTION_TYPE_ALIASES[raw] ?? raw;
  const label = SOLUTION_TYPE_LABELS[key] ?? value;
  // 알려진 값은 전용 modifier 로 톤을 다르게. 그 외는 default 톤.
  const modifier = key in SOLUTION_TYPE_LABELS ? `solution-type--${key}` : "solution-type--other";
  return (
    <span className={`solution-type ${modifier}`} title={`적용 방식: ${label}`}>
      {label}
    </span>
  );
}

type StoredVerifyResult = {
  verdict?: string;
  score?: number | null;
  short_comment?: string;
  reason?: string;
};

function parseVerify(s: string | null): StoredVerifyResult | null {
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? (v as StoredVerifyResult) : null;
  } catch {
    return null;
  }
}

function formatVerifiedAt(d: Date | null): string {
  if (!d) return "";
  const date = typeof d === "string" ? new Date(d) : d;
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

// n8n ReAct 루프가 저장한 도구 사용 내역.
// { mode, iterations, calls: [{ tool, server, args, result_preview }] } 형태의 JSON 문자열.
type ToolCall = {
  tool?: string;
  server?: string;
  args?: unknown;
  // result: 도구 결과 전체(신규). result_preview: 앞 500자(과거 데이터 호환용).
  result?: string;
  result_preview?: string;
  // turn: 이 도구가 호출된 ReAct 턴 번호(같은 턴의 병렬 호출은 동일). 턴별 그룹핑용.
  turn?: number;
  // purpose: 이 도구를 이 인자로 호출한 목적(요약 패스가 생성, 한국어).
  // finding: 이 결과가 보여주는 핵심을 요약한 문장(요약 패스가 생성, 한국어).
  purpose?: string;
  finding?: string;
  // (구버전 호환) thought/interpretation — 요약 패스 이전 데이터.
  thought?: string;
  interpretation?: string;
};
type StoredToolCalls = {
  mode?: string;
  iterations?: number;
  // conclusion: 최종 plan 요약 — 전체 조사 결과에 대한 AI 의 최종 결론.
  conclusion?: string;
  calls?: ToolCall[];
};

function parseToolCalls(s: string | null): StoredToolCalls | null {
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    if (!v || typeof v !== "object") return null;
    const obj = v as StoredToolCalls;
    // calls 가 배열이 아니면 표시할 게 없으므로 무시한다.
    if (!Array.isArray(obj.calls)) return null;
    return obj;
  } catch {
    return null;
  }
}

// 한 도구 호출 카드. seq = 전체 통산 호출 번호.
function ToolCallCard({
  c,
  seq,
  conclusion,
}: {
  c: ToolCall;
  seq: number;
  conclusion: string;
}) {
  const resultText = c.result ?? c.result_preview;
  // 목적: 요약 패스(purpose) 우선, 없으면 구버전 thought.
  const purpose = c.purpose || c.thought || "";
  // 결과 요약: finding 우선. 구버전 interpretation 은 결론과 같으면(=해석이 아니라 결론) 제외.
  const finding =
    c.finding ||
    (c.interpretation && c.interpretation !== conclusion ? c.interpretation : "");
  return (
    <li className="tool-calls__item">
      <div className="tool-calls__head">
        <span className="tool-calls__seq">{seq}</span>
        <span className="tool-calls__name">{c.tool ?? "(unknown)"}</span>
        {c.server && <span className="tool-calls__server">{c.server}</span>}
      </div>
      {purpose && (
        <div className="tool-calls__field">
          <span className="tool-calls__label">목적</span>
          <ToolResult text={purpose} variant="prose" expandLabel="전체 보기" />
        </div>
      )}
      {c.args !== undefined && c.args !== null && (
        <div className="tool-calls__field">
          <span className="tool-calls__label">인자</span>
          <pre>{pretty(c.args)}</pre>
        </div>
      )}
      {resultText && (
        <div className="tool-calls__field">
          <span className="tool-calls__label">결과</span>
          <ToolResult text={resultText} expandLabel="전체 결과 보기" />
        </div>
      )}
      {finding && (
        <div className="tool-calls__field">
          <span className="tool-calls__label">결과 요약</span>
          <ToolResult text={finding} variant="prose" expandLabel="전체 보기" />
        </div>
      )}
    </li>
  );
}

// ReAct 가 어떤 MCP 도구를 왜 호출했고 결과가 무엇을 뜻하는지 관리자가 검토하는 뷰.
// turn 정보가 있으면 ReAct 턴별로 묶어 보여주고(같은 턴의 병렬 호출은 한 그룹),
// 없으면(구버전 데이터) 평면 리스트로 보여준다. 각 호출은 [목적 → 인자 → 결과 → 결과 요약].
function ToolCallsView({ data }: { data: StoredToolCalls }) {
  const calls = data.calls ?? [];
  const conclusion = data.conclusion ?? "";

  // 모든 호출에 turn 이 있으면 턴별 그룹핑. (연속 호출을 turn 값 기준으로 묶음 — 같은 턴은 인접)
  const hasTurns =
    calls.length > 0 && calls.every((c) => typeof c.turn === "number");
  const groups: { calls: ToolCall[] }[] = [];
  if (hasTurns) {
    let prevTurn: number | undefined;
    for (const c of calls) {
      if (groups.length === 0 || c.turn !== prevTurn) groups.push({ calls: [c] });
      else groups[groups.length - 1].calls.push(c);
      prevTurn = c.turn;
    }
  }

  let seq = 0;
  return (
    <div className="tool-calls">
      <p className="tool-calls__meta">
        ReAct 루프에서 <strong>{calls.length}회</strong> 도구를 호출했습니다
        {hasTurns ? ` · ${groups.length}개 턴` : ""}.
      </p>
      {calls.length === 0 ? (
        <p style={{ margin: 0, color: "#64748b" }}>
          호출된 도구가 없습니다 — AI 가 도구 없이 해결책을 생성했습니다.
        </p>
      ) : hasTurns ? (
        <div className="tool-turns">
          {groups.map((g, gi) => (
            <div key={gi} className="tool-turn">
              <div className="tool-turn__header">
                <span className="tool-turn__badge">{gi + 1}턴</span>
                <span className="tool-turn__count">도구 {g.calls.length}개</span>
              </div>
              <ol className="tool-calls__list">
                {g.calls.map((c) => {
                  seq += 1;
                  return (
                    <ToolCallCard key={seq} c={c} seq={seq} conclusion={conclusion} />
                  );
                })}
              </ol>
            </div>
          ))}
        </div>
      ) : (
        <ol className="tool-calls__list">
          {calls.map((c) => {
            seq += 1;
            return <ToolCallCard key={seq} c={c} seq={seq} conclusion={conclusion} />;
          })}
        </ol>
      )}
      {conclusion && (
        <div className="tool-calls__conclusion">
          <span className="tool-calls__label">최종 결론 (수집한 근거에 대한 해석)</span>
          <p className="tool-result__prose">{conclusion}</p>
        </div>
      )}
    </div>
  );
}

// 모든 plan 이력을 최신순으로 보여주는 공통 컴포넌트.
// allLogs 는 createdAt asc 로 들어와야 한다.
// resultFirst=true 면 같은 차수 안에서 결과 박스를 계획 박스 위로 올린다 (done 화면용).
// 각 항목은 박스 본문이 아니라 명확한 "버튼" 행으로 노출 — 모든 버튼이 동일한
// 디자인 토큰을 사용한다. 모든 행에 수락/거절/검증 액션 부착.
function PlanHistory({
  alertId,
  alertStatus,
  allLogs,
  resultFirst = false,
}: {
  alertId: number;
  alertStatus: string;
  allLogs: LogRow[];
  resultFirst?: boolean;
}) {
  // 롤백은 알람이 "수행 완료(done)" 또는 "해결 완료(resolved)" 상태일 때만 가능.
  // 각 plan log 단위에서도 (1) 실제로 수락(isApprove=true) 되었고 (2) plan.rollback 배열이 비어있지 않아야 한다.
  const rollbackEnabledForAlert = alertStatus === "done" || alertStatus === "resolved";
  const planLogsAsc = allLogs.filter((l) => l.plan);
  const planLogsDesc = planLogsAsc
    .map((log, idx) => ({ log, order: idx + 1 }))
    .reverse();

  if (planLogsDesc.length === 0) {
    return (
      <div className="box">
        <div className="box-title">알람 해결 계획</div>
        <p style={{ margin: 0, color: "#64748b" }}>해결 계획이 아직 없습니다.</p>
      </div>
    );
  }

  return (
    <div className="box plan-history">
      <div className="box-title">해결 이력</div>
      <div className="plan-history__list">
        {planLogsDesc.map(({ log, order }) => {
          const planJson = safeParse(log.plan);
          const resultJson = log.result ? safeParse(log.result) : null;
          const approvalState: ApprovalState =
            log.isApprove === true ? "approved" : log.isApprove === false ? "rejected" : "pending";

          // 롤백 버튼 노출 여부 — "적용된 해결책" 인지로만 판단.
          // 즉 알람이 수행 완료(done) / 해결 완료(resolved) 이고 이 log 가 수락된(isApprove=true) 경우.
          // 활성/비활성/이미 실행됨 분기는 RollbackButton 내부에서 처리한다.
          const rollbackArr = extractRollbackArray(planJson);
          const showRollback = rollbackEnabledForAlert && log.isApprove === true;

          const planButton = (
            <PlanModalButton
              label={`${order}차 해결 계획 보기`}
              title={`${order}차 해결 계획`}
              variant="default"
            >
              {planJson ? <pre>{pretty(planJson)}</pre> : <pre>{log.plan}</pre>}
            </PlanModalButton>
          );

          const resultButton = log.result ? (
            <PlanModalButton
              label={`${order}차 적용 결과 보기`}
              title={`${order}차 해결책 적용 결과`}
              variant="default"
            >
              {resultJson ? <pre>{pretty(resultJson)}</pre> : <pre>{log.result}</pre>}
            </PlanModalButton>
          ) : null;

          const feedbackButton = log.feedback ? (
            <PlanModalButton
              label={`${order}차 거절 피드백 보기`}
              title={`${order}차 거절 피드백`}
              variant="default"
            >
              <pre>{log.feedback}</pre>
            </PlanModalButton>
          ) : null;

          const verify = parseVerify(log.verifyResult);
          const verifyButton = verify ? (
            <PlanModalButton
              label={`${order}차 검증 결과 보기`}
              title={`${order}차 해결책 검증 결과`}
              variant="default"
            >
              <dl className="kv" style={{ gap: 12 }}>
                <div className="kv__row">
                  <dt>점수</dt>
                  <dd>
                    <strong>
                      {typeof verify.score === "number"
                        ? `${Math.round(verify.score)}점`
                        : "-"}
                    </strong>
                  </dd>
                </div>
                <div className="kv__row">
                  <dt>평가</dt>
                  <dd>{verify.verdict ?? "-"}</dd>
                </div>
                <div className="kv__row">
                  <dt>한줄평</dt>
                  <dd>{verify.short_comment || "-"}</dd>
                </div>
                {verify.reason && (
                  <div className="kv__row">
                    <dt>근거</dt>
                    <dd>{verify.reason}</dd>
                  </div>
                )}
                {log.verifiedAt && (
                  <div className="kv__row">
                    <dt>검증 시각</dt>
                    <dd>{formatVerifiedAt(log.verifiedAt)}</dd>
                  </div>
                )}
              </dl>
            </PlanModalButton>
          ) : null;

          // ReAct 도구 사용 내역 — AI 가 도구를 제대로 호출했는지 관리자가 확인한다.
          const toolCalls = parseToolCalls(log.toolCalls);
          const toolCallsButton = toolCalls ? (
            <PlanModalButton
              label={`${order}차 도구 사용 내역 보기`}
              title={`${order}차 도구 사용 내역 (ReAct)`}
              variant="default"
            >
              <ToolCallsView data={toolCalls} />
            </PlanModalButton>
          ) : null;

          // 각 차수의 해결책 한글 요약 — solution_summary (LLM) → ko_plan_summary → plan.actions 순.
          const koPlan = planKoSummary({
            plan: log.plan,
            koPlanSummary: log.koPlanSummary,
            solutionSummary: log.solutionSummary,
          });

          return (
            <div key={log.id} className="plan-history__row">
              <div className="plan-history__row-main">
                <div className="plan-history__order">
                  {order}차
                  <SolutionTypeBadge value={log.solutionType} />
                </div>
                <div className="plan-history__buttons">
                  {resultFirst ? (
                    <>
                      {resultButton}
                      {planButton}
                      {feedbackButton}
                      {verifyButton}
                      {toolCallsButton}
                    </>
                  ) : (
                    <>
                      {planButton}
                      {resultButton}
                      {feedbackButton}
                      {verifyButton}
                      {toolCallsButton}
                    </>
                  )}
                  <span className="plan-history__divider" aria-hidden />
                  <PlanActionButtons
                    alertId={alertId}
                    logId={log.id}
                    approvalState={approvalState}
                  />
                  {showRollback && (
                    <RollbackButton
                      alertId={alertId}
                      logId={log.id}
                      rollback={rollbackArr}
                      appliedAt={log.rollbackAppliedAt}
                      appliedBy={log.rollbackBy}
                      result={log.rollbackResult}
                    />
                  )}
                </div>
              </div>
              {koPlan && (
                <p className="plan-history__summary">
                  <span className="plan-history__summary-label">해결책 요약</span>
                  {koPlan}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function StatusBanner({
  status,
  lastActivityAt,
}: {
  status: string;
  lastActivityAt?: Date;
}) {
  if (status === "in_progress") {
    return (
      <div className="box status-banner status-banner--in_progress">
        해결 계획대로 수행 중
      </div>
    );
  }
  if (status === "regenerating") {
    return (
      <div className="box status-banner status-banner--regenerating">
        해결책 재생성 중 — 새 해결책이 도착하면 자동으로 검토 대기 상태로 돌아갑니다.
      </div>
    );
  }
  if (status === "done") {
    // 1) 원래 있던 청록 톤의 상태 안내 — Alertmanager 의 resolved 대기 중임을 알린다.
    // 2) 추가로 노란 톤의 점검 안내 — 10분이 지나도 resolved 가 안 오면 직접 확인이 필요함을 강조.
    //    이미 마지막 활동으로부터 10분이 지났다면 추가 강조 뱃지를 붙인다.
    const stale =
      !!lastActivityAt &&
      Date.now() - lastActivityAt.getTime() >= 10 * 60 * 1000;
    return (
      <>
        <div className="box status-banner status-banner--done">
          해결책 적용 완료 — Alertmanager 의 resolved 알림을 기다리고 있습니다. 확인되면
          자동으로 &ldquo;해결 완료&rdquo; 로 전환됩니다.
        </div>
        <div className="box stale-notice" role="note">
          <strong>안내</strong> — 해결책 수행을 완료한 뒤 10분이 지나도 Alertmanager 가
          resolved 알림을 보내지 않으면 실제로 문제가 해결되지 않았을 수 있습니다. 해당
          알람은 직접 점검해 보세요.
          {stale && (
            <span className="stale-pill" style={{ marginLeft: 8 }}>
              10분 경과 — 점검 필요
            </span>
          )}
        </div>
      </>
    );
  }
  if (status === "resolved") {
    return (
      <div className="box status-banner status-banner--resolved">
        해결 완료 — Alertmanager 가 알람 해소를 확인했습니다.
      </div>
    );
  }
  return null;
}
