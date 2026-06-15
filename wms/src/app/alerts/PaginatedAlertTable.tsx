"use client";

import Link from "next/link";
import { diffForHumans } from "@/lib/time";
import { STATUS_COLOR, STATUS_LABEL, type AlertStatus } from "@/lib/stats";
import { usePagination, PaginationControls } from "../Pagination";

// 알람 전체 목록 표 — 상태별 페이지(/alerts/status/[status])와 일자별 페이지(/alerts/daily/[date])
// 공용. 서버에서 매핑한 items 배열을 받아 클라이언트에서 20행씩 페이지네이션한다.
export type AlertTableItem = {
  id: number;
  name: string;
  severity: string;
  instance: string;
  koSummary: string;
  lastActivityAt: string; // ISO 문자열 (직렬화 안전)
  planCount: number;
  rejectCount: number;
  status?: AlertStatus; // daily variant 의 상태 컬럼
  resolutionType?: "manual" | "auto" | null; // status=resolved 의 구분 pill
};

const STALE_MS = 10 * 60 * 1000;

export default function PaginatedAlertTable({
  items,
  variant,
  status,
}: {
  items: AlertTableItem[];
  variant: "status" | "daily";
  status?: AlertStatus;
}) {
  const { pageItems, page, setPage, totalPages } = usePagination(items, 20);

  if (items.length === 0) {
    return (
      <div className="box" style={{ textAlign: "center", color: "#64748b" }}>
        {variant === "daily" ? "이 날 발생한 알람이 없습니다." : "해당 상태의 알람이 없습니다."}
      </div>
    );
  }

  const isDone = variant === "status" && status === "done";
  const isResolved = variant === "status" && status === "resolved";
  const now = Date.now();

  return (
    <>
      <table className="alert-table">
        <thead>
          <tr>
            <th>ID</th>
            <th>알람명</th>
            <th>심각도</th>
            <th>인스턴스</th>
            <th>한글 요약</th>
            {variant === "daily" && <th>상태</th>}
            <th>해결 계획</th>
            <th>마지막 활동</th>
          </tr>
        </thead>
        <tbody>
          {pageItems.map((a) => {
            const last = new Date(a.lastActivityAt);
            const stale = isDone && now - last.getTime() >= STALE_MS;
            return (
              <tr key={a.id} className={stale ? "alert-row--stale" : undefined}>
                <td className="num">
                  <Link href={`/alerts/${a.id}`}>[{a.id}]</Link>
                </td>
                <td>
                  <Link href={`/alerts/${a.id}`} className="name-link">
                    {a.name}
                  </Link>
                  {isResolved && a.resolutionType && (
                    <span
                      className={`resolution-pill resolution-pill--${a.resolutionType}`}
                      title={
                        a.resolutionType === "manual"
                          ? "AI 해결책을 적용해 해결됨"
                          : "별도 조치 없이 자가 회복됨"
                      }
                    >
                      {a.resolutionType === "manual" ? "AI 조치" : "자가 회복"}
                    </span>
                  )}
                </td>
                <td>
                  <SeverityBadge severity={a.severity} />
                </td>
                <td className="mono">{a.instance}</td>
                <td className="summary-cell">{a.koSummary}</td>
                {variant === "daily" && (
                  <td>{a.status && <StatusPill status={a.status} />}</td>
                )}
                <td className="num">
                  {a.planCount}차
                  {a.rejectCount > 0 && (
                    <span className="reject-pill" title="거절 횟수">
                      거절 {a.rejectCount}
                    </span>
                  )}
                </td>
                <td className="num">
                  {diffForHumans(last)}
                  {stale && (
                    <span className="stale-pill" title="10분 경과 — 직접 점검 필요">
                      점검 필요
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <PaginationControls page={page} totalPages={totalPages} onChange={setPage} />
    </>
  );
}

function SeverityBadge({ severity }: { severity: string }) {
  const cls = ["critical", "warning", "info"].includes(severity)
    ? `severity severity--${severity}`
    : "severity";
  return <span className={cls}>{severity}</span>;
}

function StatusPill({ status }: { status: AlertStatus }) {
  return (
    <span
      className="status-pill"
      style={{
        background: `${STATUS_COLOR[status]}1a`,
        color: STATUS_COLOR[status],
        borderColor: `${STATUS_COLOR[status]}55`,
      }}
    >
      {STATUS_LABEL[status]}
    </span>
  );
}
