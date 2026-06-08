"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { RollbackStep } from "@/lib/rollback";

// 한 plan log (= 적용된 해결책) 단위의 "롤백" 버튼.
//
// 표시 상태는 둘 중 하나:
//   1) empty — plan.rollback 이 비어있거나 모든 step 이 no-op. disabled + "rollback 명령 없음" 안내.
//   2) ready — 실행 가능. 클릭 시 확인 모달 → "롤백 실행" → API POST.
//
// 정책상 롤백은 여러 번 실행 가능 (SRM 실패 시 재시도, 또는 일부만 적용되었을 때 재실행).
// 이전 실행 기록이 있으면 ready 모달 안에서 같이 노출하고, 버튼 라벨도 "롤백 재실행" 으로 바뀐다.

export default function RollbackButton({
  alertId,
  logId,
  rollback,
  appliedAt,
  appliedBy,
  result,
}: {
  alertId: number;
  logId: number;
  rollback: RollbackStep[];
  appliedAt: Date | string | null;
  appliedBy: string | null;
  result: string | null;
}) {
  if (rollback.length === 0) {
    return (
      <button
        type="button"
        className="btn btn--danger"
        disabled
        title="이 해결 계획에는 rollback 명령이 정의되어 있지 않습니다."
      >
        롤백 (rollback 명령 없음)
      </button>
    );
  }
  return (
    <ReadyView
      alertId={alertId}
      logId={logId}
      rollback={rollback}
      lastApplied={
        appliedAt != null
          ? { at: appliedAt, by: appliedBy, result }
          : null
      }
    />
  );
}

type LastApplied = {
  at: Date | string;
  by: string | null;
  result: string | null;
};

// ── ready (실행 가능) ─────────────────────────────────────────────
function ReadyView({
  alertId,
  logId,
  rollback,
  lastApplied,
}: {
  alertId: number;
  logId: number;
  rollback: RollbackStep[];
  lastApplied: LastApplied | null;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failureResult, setFailureResult] = useState<unknown>(null);
  const [successResult, setSuccessResult] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const router = useRouter();

  useDialogBackdropClose(ref);

  function open() {
    setError(null);
    setFailureResult(null);
    setSuccessResult(null);
    setDone(null);
    ref.current?.showModal();
  }
  function close() {
    ref.current?.close();
  }

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setFailureResult(null);
    setSuccessResult(null);
    setDone(null);
    try {
      const res = await fetch(`/api/alerts/${alertId}/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ log_id: logId }),
      });
      const data: {
        ok?: boolean;
        error?: string;
        result?: unknown;
        body?: string;
        srm_response?: unknown;
      } = await res.json().catch(() => ({}));
      if (res.status === 401) {
        window.location.href = "/login";
        return;
      }
      if (res.ok && data.ok) {
        setDone("롤백 실행이 완료되었습니다. SRM 응답을 확인하세요.");
        // SRM 응답 본문 — string 으로 왔으면 JSON parse 시도 후 보관
        const sr =
          typeof data.srm_response === "string"
            ? (safeJson(data.srm_response) ?? data.srm_response)
            : data.srm_response;
        if (sr != null) setSuccessResult(sr);
        // 서버측에서 rollback_applied_at 이 채워졌으므로 RSC payload 를 재요청해
        // 다음 렌더에 lastApplied 가 갱신된다.
        router.refresh();
        return;
      }
      setError(humanizeError(data.error));
      // srm_rollback_failed → result 구조화된 JSON, srm_failed → body 텍스트
      if (data.result != null) setFailureResult(data.result);
      else if (typeof data.body === "string" && data.body.length > 0) {
        setFailureResult(safeJson(data.body) ?? data.body);
      }
    } catch (e) {
      console.error("rollback failed", e);
      setError("요청 처리 중 오류가 발생했습니다.");
    } finally {
      setBusy(false);
    }
  }

  const hasHistory = lastApplied != null;
  const lastAt = hasHistory ? formatTs(lastApplied.at) : null;
  const lastParsed = hasHistory ? safeJson(lastApplied.result) : null;

  return (
    <>
      <button
        type="button"
        className="btn btn--danger"
        onClick={open}
        title={
          hasHistory
            ? `이전 실행: ${lastAt}${lastApplied.by ? ` · ${lastApplied.by}` : ""} — 다시 실행할 수 있습니다`
            : "이 해결책을 롤백 — SRM 으로 실행 요청을 보냅니다"
        }
      >
        {hasHistory ? `롤백 재실행 (마지막 ${lastAt})` : "롤백"}
      </button>
      <dialog ref={ref} className="modal">
        <div className="modal__header">
          <h3 className="modal__title">
            {hasHistory ? "롤백 재실행" : "롤백 실행"}
          </h3>
          <button type="button" className="modal__close" aria-label="닫기" onClick={close}>
            ×
          </button>
        </div>
        <div className="modal__body">
          {hasHistory && (
            <div
              style={{
                marginBottom: 12,
                padding: 12,
                background: "#f1f5f9",
                color: "#334155",
                border: "1px solid #cbd5e1",
                borderRadius: 6,
                textAlign: "left",
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: 6 }}>이전 실행 기록</div>
              <dl className="kv" style={{ gap: 4, margin: 0 }}>
                <div className="kv__row">
                  <dt>실행 시각</dt>
                  <dd>{lastAt}</dd>
                </div>
                {lastApplied.by && (
                  <div className="kv__row">
                    <dt>실행자</dt>
                    <dd>{lastApplied.by}</dd>
                  </div>
                )}
                <div className="kv__row">
                  <dt>SRM 응답</dt>
                  <dd>
                    {lastApplied.result && lastApplied.result.length > 0 ? (
                      <pre style={{ margin: 0, maxHeight: 160, overflow: "auto" }}>
                        {lastParsed
                          ? JSON.stringify(lastParsed, null, 2)
                          : lastApplied.result}
                      </pre>
                    ) : (
                      <span style={{ color: "#64748b" }}>(빈 응답)</span>
                    )}
                  </dd>
                </div>
              </dl>
            </div>
          )}
          <p style={{ margin: "0 0 12px", color: "#475569" }}>
            아래 롤백 단계가 SRM 으로 {hasHistory ? "다시 " : ""}전송됩니다. 진행하시겠습니까?
          </p>
          <ul className="rollback-steps">
            {rollback.map((step, i) => (
              <li key={i}>
                <div className="rollback-steps__id">
                  {step.id.trim().length > 0 ? step.id : `step-${i + 1}`}
                </div>
                {step.description && (
                  <div className="rollback-steps__desc">{step.description}</div>
                )}
                {step.command && (
                  <pre className="rollback-steps__cmd">{step.command}</pre>
                )}
              </li>
            ))}
          </ul>
          {done && (
            <div
              className="status-banner status-banner--resolved"
              style={{ marginTop: 12 }}
            >
              {done}
            </div>
          )}
          {successResult != null && (
            <SuccessDetail result={successResult} />
          )}
          {error && (
            <div className="error" style={{ marginTop: 12 }}>
              {error}
            </div>
          )}
          {failureResult != null && (
            <FailureDetail result={failureResult} />
          )}
        </div>
        <div className="modal__footer">
          <button type="button" className="btn" onClick={close} disabled={busy}>
            취소
          </button>
          <button
            type="button"
            className="btn btn--danger"
            onClick={submit}
            disabled={busy || done !== null}
          >
            {busy ? "전송 중..." : hasHistory ? "롤백 재실행" : "롤백 실행"}
          </button>
        </div>
      </dialog>
    </>
  );
}

// ── 성공 상세 표시 ─────────────────────────────────────────────
// submit 직후 SRM 이 동기로 돌려준 응답을 모달 안에서 바로 보여준다.
// 실패 표시와 동일한 SRM 스키마를 인식하되 색상만 성공 톤.
function SuccessDetail({ result }: { result: unknown }) {
  if (typeof result === "string") {
    return (
      <pre
        style={{
          marginTop: 12,
          padding: 8,
          background: "#f0fdf4",
          color: "#14532d",
          maxHeight: 240,
          overflow: "auto",
          whiteSpace: "pre-wrap",
        }}
      >
        {result}
      </pre>
    );
  }
  if (!result || typeof result !== "object") return null;

  const r = result as { result?: unknown };
  const inner =
    r.result && typeof r.result === "object"
      ? (r.result as { overallStatus?: unknown; rollbackResults?: unknown })
      : null;
  const overall =
    inner && typeof inner.overallStatus === "string" ? inner.overallStatus : null;
  const steps =
    inner && Array.isArray(inner.rollbackResults)
      ? (inner.rollbackResults as SrmStep[])
      : null;

  if (!overall && !steps) {
    return (
      <pre
        style={{
          marginTop: 12,
          padding: 8,
          background: "#f0fdf4",
          color: "#14532d",
          maxHeight: 240,
          overflow: "auto",
        }}
      >
        {JSON.stringify(result, null, 2)}
      </pre>
    );
  }

  return (
    <div
      style={{
        marginTop: 12,
        padding: 12,
        background: "#f0fdf4",
        border: "1px solid #bbf7d0",
        borderRadius: 6,
      }}
    >
      {overall && (
        <div style={{ fontWeight: 600, color: "#166534", marginBottom: 8 }}>
          SRM overallStatus: {overall}
        </div>
      )}
      {steps?.map((s, i) => {
        const id = typeof s.id === "string" ? s.id : `step-${i + 1}`;
        const status = typeof s.status === "string" ? s.status : "?";
        const failed = status.toUpperCase() === "FAILED";
        const stderr = typeof s.stderr === "string" ? s.stderr : "";
        const stdout = typeof s.stdout === "string" ? s.stdout : "";
        const exit = typeof s.exitCode === "number" ? s.exitCode : null;
        return (
          <div
            key={i}
            style={{
              marginTop: i === 0 ? 0 : 10,
              paddingTop: i === 0 ? 0 : 10,
              borderTop: i === 0 ? "none" : "1px dashed #bbf7d0",
            }}
          >
            <div style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
              <span style={{ fontWeight: 600 }}>{id}</span>
              <span
                style={{
                  fontSize: 12,
                  padding: "1px 6px",
                  borderRadius: 4,
                  background: failed ? "#dc2626" : "#16a34a",
                  color: "#fff",
                }}
              >
                {status}
              </span>
              {exit != null && (
                <span style={{ fontSize: 12, color: "#64748b" }}>
                  exitCode {exit}
                </span>
              )}
            </div>
            {typeof s.description === "string" && s.description.length > 0 && (
              <div style={{ marginTop: 4, color: "#475569", fontSize: 13 }}>
                {s.description}
              </div>
            )}
            {typeof s.command === "string" && s.command.length > 0 && (
              <pre
                style={{
                  marginTop: 6,
                  padding: 6,
                  background: "#1e293b",
                  color: "#e2e8f0",
                  fontSize: 12,
                  whiteSpace: "pre-wrap",
                  maxHeight: 120,
                  overflow: "auto",
                }}
              >
                {s.command}
              </pre>
            )}
            {stdout && (
              <div style={{ marginTop: 6 }}>
                <div style={{ fontSize: 12, color: "#166534", fontWeight: 600 }}>
                  stdout
                </div>
                <pre
                  style={{
                    margin: 0,
                    padding: 6,
                    background: "#fff",
                    color: "#14532d",
                    fontSize: 12,
                    whiteSpace: "pre-wrap",
                    maxHeight: 160,
                    overflow: "auto",
                  }}
                >
                  {stdout}
                </pre>
              </div>
            )}
            {stderr && (
              <div style={{ marginTop: 6 }}>
                <div style={{ fontSize: 12, color: "#7f1d1d", fontWeight: 600 }}>
                  stderr
                </div>
                <pre
                  style={{
                    margin: 0,
                    padding: 6,
                    background: "#fff",
                    color: "#7f1d1d",
                    fontSize: 12,
                    whiteSpace: "pre-wrap",
                    maxHeight: 160,
                    overflow: "auto",
                  }}
                >
                  {stderr}
                </pre>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── 실패 상세 표시 ─────────────────────────────────────────────
// SRM 응답에서 단계별 실패 정보를 구조화해서 보여준다.
// 알려진 SRM 스키마 (overallStatus + rollbackResults[]) 를 우선 인식하고,
// 그 외의 경우엔 JSON 그대로 pre 로 fallback.
type SrmStep = {
  id?: unknown;
  description?: unknown;
  command?: unknown;
  status?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  exitCode?: unknown;
};

function FailureDetail({ result }: { result: unknown }) {
  if (typeof result === "string") {
    return (
      <pre
        style={{
          marginTop: 12,
          padding: 8,
          background: "#fef2f2",
          color: "#7f1d1d",
          maxHeight: 240,
          overflow: "auto",
          whiteSpace: "pre-wrap",
        }}
      >
        {result}
      </pre>
    );
  }
  if (!result || typeof result !== "object") return null;

  const r = result as { result?: unknown };
  const inner = r.result && typeof r.result === "object" ? (r.result as { overallStatus?: unknown; rollbackResults?: unknown }) : null;
  const overall = inner && typeof inner.overallStatus === "string" ? inner.overallStatus : null;
  const steps =
    inner && Array.isArray(inner.rollbackResults)
      ? (inner.rollbackResults as SrmStep[])
      : null;

  if (!overall && !steps) {
    return (
      <pre
        style={{
          marginTop: 12,
          padding: 8,
          background: "#fef2f2",
          color: "#7f1d1d",
          maxHeight: 240,
          overflow: "auto",
        }}
      >
        {JSON.stringify(result, null, 2)}
      </pre>
    );
  }

  return (
    <div
      style={{
        marginTop: 12,
        padding: 12,
        background: "#fef2f2",
        border: "1px solid #fecaca",
        borderRadius: 6,
      }}
    >
      {overall && (
        <div style={{ fontWeight: 600, color: "#991b1b", marginBottom: 8 }}>
          SRM overallStatus: {overall}
        </div>
      )}
      {steps?.map((s, i) => {
        const id = typeof s.id === "string" ? s.id : `step-${i + 1}`;
        const status = typeof s.status === "string" ? s.status : "?";
        const failed = status.toUpperCase() === "FAILED";
        const stderr = typeof s.stderr === "string" ? s.stderr : "";
        const stdout = typeof s.stdout === "string" ? s.stdout : "";
        const exit = typeof s.exitCode === "number" ? s.exitCode : null;
        return (
          <div
            key={i}
            style={{
              marginTop: i === 0 ? 0 : 10,
              paddingTop: i === 0 ? 0 : 10,
              borderTop: i === 0 ? "none" : "1px dashed #fecaca",
            }}
          >
            <div style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
              <span style={{ fontWeight: 600 }}>{id}</span>
              <span
                style={{
                  fontSize: 12,
                  padding: "1px 6px",
                  borderRadius: 4,
                  background: failed ? "#dc2626" : "#16a34a",
                  color: "#fff",
                }}
              >
                {status}
              </span>
              {exit != null && (
                <span style={{ fontSize: 12, color: "#64748b" }}>
                  exitCode {exit}
                </span>
              )}
            </div>
            {typeof s.description === "string" && s.description.length > 0 && (
              <div style={{ marginTop: 4, color: "#475569", fontSize: 13 }}>
                {s.description}
              </div>
            )}
            {typeof s.command === "string" && s.command.length > 0 && (
              <pre
                style={{
                  marginTop: 6,
                  padding: 6,
                  background: "#1e293b",
                  color: "#e2e8f0",
                  fontSize: 12,
                  whiteSpace: "pre-wrap",
                  maxHeight: 120,
                  overflow: "auto",
                }}
              >
                {s.command}
              </pre>
            )}
            {stderr && (
              <div style={{ marginTop: 6 }}>
                <div style={{ fontSize: 12, color: "#7f1d1d", fontWeight: 600 }}>
                  stderr
                </div>
                <pre
                  style={{
                    margin: 0,
                    padding: 6,
                    background: "#fff",
                    color: "#7f1d1d",
                    fontSize: 12,
                    whiteSpace: "pre-wrap",
                    maxHeight: 160,
                    overflow: "auto",
                  }}
                >
                  {stderr}
                </pre>
              </div>
            )}
            {stdout && (
              <div style={{ marginTop: 6 }}>
                <div style={{ fontSize: 12, color: "#475569", fontWeight: 600 }}>
                  stdout
                </div>
                <pre
                  style={{
                    margin: 0,
                    padding: 6,
                    background: "#fff",
                    color: "#334155",
                    fontSize: 12,
                    whiteSpace: "pre-wrap",
                    maxHeight: 160,
                    overflow: "auto",
                  }}
                >
                  {stdout}
                </pre>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── 공통 헬퍼 ─────────────────────────────────────────────
function useDialogBackdropClose(ref: React.RefObject<HTMLDialogElement | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    function onClick(e: MouseEvent) {
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const inside =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (!inside) el.close();
    }
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, [ref]);
}

function safeJson(s: string | null): unknown {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function formatTs(d: Date | string): string {
  const date = typeof d === "string" ? new Date(d) : d;
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

function humanizeError(code: string | undefined): string {
  switch (code) {
    case "rollback_not_allowed":
      return "수행 완료 또는 해결 완료 상태의 알람만 롤백할 수 있습니다.";
    case "log_not_approved":
      return "수락된 해결책만 롤백할 수 있습니다.";
    case "no_rollback_in_plan":
      return "이 해결 계획에는 롤백 단계가 없습니다.";
    case "rollback_already_applied":
      return "이 해결책에는 이미 롤백이 실행되었습니다.";
    case "alert_not_found":
      return "해당 알람을 찾을 수 없습니다.";
    case "log_not_found":
      return "해당 해결책을 찾을 수 없습니다.";
    case "srm_failed":
    case "rollback_forward_failed":
      return "SRM 에 롤백 요청을 보내지 못했습니다.";
    case "srm_rollback_failed":
      return "SRM 이 롤백을 실행했지만 실패로 끝났습니다. 아래 단계별 결과를 확인하세요.";
    case "log_id_required":
      return "log_id 가 누락되었습니다.";
    default:
      return "요청 처리 중 오류가 발생했습니다.";
  }
}
