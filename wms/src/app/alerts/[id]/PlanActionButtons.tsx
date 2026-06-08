"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

// 각 plan log 단위의 수락/거절/검증 버튼. logId 로 백엔드에 어떤 plan 에 대한
// 액션인지 명시한다 (없으면 백엔드가 최신 plan 으로 fallback).
//
// - 수락: 즉시 POST → 성공 시 alert 목록으로 이동
// - 거절: 모달로 feedback textarea 입력 → POST
// - 검증: 모달 안에서 POST 후 verdict/score/comment 표시
//
// approved 라벨이 들어오면 이미 처리된 plan 으로 간주해 disabled 시각 강조.
export type ApprovalState = "pending" | "approved" | "rejected";

type VerifyResult = {
  verdict?: "good" | "bad" | "uncertain";
  short_comment?: string;
  score?: number | null;
  reason?: string;
};

export default function PlanActionButtons({
  alertId,
  logId,
  approvalState,
}: {
  alertId: number;
  logId: number;
  approvalState: ApprovalState;
}) {
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function approve() {
    if (busy) return;
    setBusy("approve");
    setError(null);
    try {
      const form = new FormData();
      form.set("decision", "approved");
      form.set("feedback", "");
      form.set("log_id", String(logId));
      const res = await fetch(`/alerts/${alertId}/action`, { method: "POST", body: form });
      const data: { ok?: boolean; error?: string } = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        window.location.href = "/alerts";
        return;
      }
      if (res.status === 401) {
        window.location.href = "/login";
        return;
      }
      setError(humanizeError(data.error));
    } catch (e) {
      console.error("approve failed", e);
      setError("요청 처리 중 오류가 발생했습니다.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <button
        type="button"
        className="btn btn--approve"
        disabled={busy !== null}
        onClick={approve}
        title="이 해결책을 수락하고 적용 단계로 진입"
      >
        {busy === "approve" ? "처리 중..." : "수락"}
      </button>

      <RejectButton
        alertId={alertId}
        logId={logId}
        onBusy={(v) => setBusy(v ? "reject" : null)}
        busy={busy === "reject"}
        disabled={busy !== null && busy !== "reject"}
      />

      <VerifyButton alertId={alertId} logId={logId} />

      {approvalState === "approved" && (
        <span className="approval-badge approval-badge--approved">수락됨</span>
      )}
      {approvalState === "rejected" && (
        <span className="approval-badge approval-badge--rejected">거절됨</span>
      )}

      {error && <span className="error">{error}</span>}
    </>
  );
}

function humanizeError(code: string | undefined): string {
  switch (code) {
    case "feedback_required":
      return "거절 시 피드백을 반드시 입력해야 합니다.";
    case "db_failed":
      return "알람 상태 저장에 실패했습니다.";
    case "alert_not_found":
      return "해당 알람을 찾을 수 없습니다.";
    case "log_not_found":
      return "해당 해결책을 찾을 수 없습니다.";
    default:
      return "요청 처리 중 오류가 발생했습니다.";
  }
}

// ── 거절 모달 ─────────────────────────────────────────────
function RejectButton({
  alertId,
  logId,
  busy,
  disabled,
  onBusy,
}: {
  alertId: number;
  logId: number;
  busy: boolean;
  disabled: boolean;
  onBusy: (v: boolean) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState<string | null>(null);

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
      if (!inside) close();
    }
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, []);

  function open() {
    setError(null);
    ref.current?.showModal();
    // 모달이 열리자마자 textarea 에 자동 포커스 → 사용자가 곧바로 피드백 입력 가능
    requestAnimationFrame(() => textareaRef.current?.focus());
  }
  function close() {
    ref.current?.close();
  }

  const canSubmit = feedback.trim().length > 0 && !busy;

  async function submit() {
    if (busy) return;
    const trimmed = feedback.trim();
    if (!trimmed) {
      setError("거절 시 피드백을 반드시 입력해야 합니다.");
      return;
    }
    onBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("decision", "rejected");
      form.set("feedback", trimmed);
      form.set("log_id", String(logId));
      const res = await fetch(`/alerts/${alertId}/action`, { method: "POST", body: form });
      const data: { ok?: boolean; error?: string } = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        window.location.href = "/alerts";
        return;
      }
      if (res.status === 401) {
        window.location.href = "/login";
        return;
      }
      setError(humanizeError(data.error));
    } catch (e) {
      console.error("reject failed", e);
      setError("요청 처리 중 오류가 발생했습니다.");
    } finally {
      onBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="btn btn--danger"
        disabled={disabled || busy}
        onClick={open}
        title="이 해결책을 거절하고 재생성 요청"
      >
        거절
      </button>
      <dialog ref={ref} className="modal">
        <div className="modal__header">
          <h3 className="modal__title">해결책 거절</h3>
          <button type="button" className="modal__close" aria-label="닫기" onClick={close}>
            ×
          </button>
        </div>
        <div className="modal__body">
          <label className="feedback-label" htmlFor="reject-feedback">
            <span>
              거절 피드백 <span className="required-mark">*</span> (필수)
            </span>
            <span className="feedback-hint">
              새 해결책 생성 시 이 내용이 반영됩니다.
            </span>
          </label>
          <textarea
            ref={textareaRef}
            id="reject-feedback"
            className="feedback-textarea"
            value={feedback}
            onChange={(e) => setFeedback(e.currentTarget.value)}
            placeholder="예) 디스크 정리 외에 root partition 추가 확장도 필요합니다."
            rows={5}
            disabled={busy}
            aria-required="true"
          />
          {error && <div className="error">{error}</div>}
        </div>
        <div className="modal__footer">
          <button type="button" className="btn" onClick={close} disabled={busy}>
            취소
          </button>
          <button
            type="button"
            className="btn btn--danger"
            onClick={submit}
            disabled={!canSubmit}
            title={canSubmit ? "거절 제출" : "피드백을 입력해야 제출할 수 있습니다."}
          >
            {busy ? "처리 중..." : "거절 제출"}
          </button>
        </div>
      </dialog>
    </>
  );
}

// ── 검증 모달 ─────────────────────────────────────────────
function VerifyButton({ alertId, logId }: { alertId: number; logId: number }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<VerifyResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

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
      if (!inside) close();
    }
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, []);

  function open() {
    setResult(null);
    setError(null);
    ref.current?.showModal();
    void run();
  }
  function close() {
    ref.current?.close();
  }

  async function run() {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await fetch(`/api/alerts/${alertId}/verify-plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ log_id: logId }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as VerifyResult;
      setResult(data);
      // 서버에서 verify_result/verified_at 이 저장되었으므로 RSC payload 를 재요청해
      // "{order}차 검증 결과 보기" 버튼이 즉시 노출되도록 한다.
      router.refresh();
    } catch (e) {
      console.error(e);
      setError("검증에 실패했습니다. 잠시 후 다시 시도해 주세요.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="btn"
        onClick={open}
        title="이 해결책의 적합성을 자동 검증"
      >
        검증
      </button>
      <dialog ref={ref} className="modal">
        <div className="modal__header">
          <h3 className="modal__title">해결책 검증 결과</h3>
          <button type="button" className="modal__close" aria-label="닫기" onClick={close}>
            ×
          </button>
        </div>
        <div className="modal__body">
          {busy && (
            <p style={{ margin: 0, color: "#475569" }}>
              검증 중... (최대 10분 소요될 수 있습니다)
            </p>
          )}
          {error && <div className="error">{error}</div>}
          {result && (
            <dl className="kv" style={{ gap: 12 }}>
              <div className="kv__row">
                <dt>점수</dt>
                <dd>
                  <strong>
                    {typeof result.score === "number"
                      ? `${Math.round(result.score)}점`
                      : "-"}
                  </strong>
                </dd>
              </div>
              <div className="kv__row">
                <dt>평가</dt>
                <dd>{result.verdict ?? "-"}</dd>
              </div>
              <div className="kv__row">
                <dt>한줄평</dt>
                <dd>{result.short_comment || "-"}</dd>
              </div>
              {result.reason && (
                <div className="kv__row">
                  <dt>근거</dt>
                  <dd>{result.reason}</dd>
                </div>
              )}
            </dl>
          )}
        </div>
        <div className="modal__footer">
          <button type="button" className="btn" onClick={run} disabled={busy}>
            다시 검증
          </button>
          <button type="button" className="btn btn--primary" onClick={close}>
            닫기
          </button>
        </div>
      </dialog>
    </>
  );
}
