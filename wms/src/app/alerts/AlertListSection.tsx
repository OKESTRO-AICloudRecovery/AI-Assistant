"use client";

import Link from "next/link";
import { useState } from "react";
import { diffForHumans } from "@/lib/time";
import type { AlertListItem } from "@/lib/alerts";

export { STATUS_SECTION_TITLES } from "./sectionTitles";

// 메인 페이지의 상태별 알람 목록 섹션 + 상세 페이지 사이드바에서 공통으로 쓰는 컴포넌트.
// variant 가 "sidebar" 면 폭이 좁아지고 활성 알람을 강조한다.
//
// 추가 옵션 (resolved 섹션 전용):
//   showResolutionType — 각 아이템에 "AI 조치 / 자가 회복" 구분 chip 을 보여줄지
//   seeMoreHref        — 헤더 우측 상단에 "이전 알람 더보기 →" 링크 (3일 너머 전체 보기 페이지)
//   badgeText          — 숫자 배지를 텍스트 배지로 대체 (예: "3일 이내")
//   collapseAfter      — N건을 넘기는 알람은 처음엔 숨겨두고 펼치기 토글로 확인.
//                        예: 3일 이내 알람이 5건을 넘어가면 첫 5건만 노출.
const DEFAULT_COLLAPSE_AFTER = 5;

export default function AlertListSection({
  title,
  alerts,
  emptyText,
  variant = "main",
  activeId,
  showResolutionType,
  seeMoreHref,
  badgeText,
  collapseAfter,
}: {
  title: string;
  alerts: AlertListItem[];
  emptyText: string;
  variant?: "main" | "sidebar";
  activeId?: number;
  showResolutionType?: boolean;
  seeMoreHref?: string;
  badgeText?: string;
  collapseAfter?: number;
}) {
  const shown = alerts.length;
  // 펼치기 토글 상태 — 기본은 접힘.
  // collapseAfter 가 지정됐고 알람이 그보다 많으면 첫 N 건만 보이고 나머지는 토글로 펼쳐서 본다.
  const limit = collapseAfter ?? DEFAULT_COLLAPSE_AFTER;
  const collapsible = variant === "main" && alerts.length > limit;
  const [expanded, setExpanded] = useState(false);
  const visibleAlerts = collapsible && !expanded ? alerts.slice(0, limit) : alerts;
  const hiddenCount = collapsible ? alerts.length - limit : 0;

  return (
    <section className={`alert-section alert-section--${variant}`}>
      <h2 className="alert-section__title">
        <span>{title}</span>
        <span
          className={`alert-section__badge${badgeText ? " alert-section__badge--text" : ""}`}
        >
          {badgeText ?? shown}
        </span>
        {/* 우측 상단 — "이전 알람 더보기 →". 3일 너머 전체 보기 페이지로 이동.
            seeMoreHref 가 지정된 섹션은 잘려있지 않더라도 항상 노출. */}
        {seeMoreHref && (
          <Link
            href={seeMoreHref}
            className="alert-section__more alert-section__more--with-arrow"
            title={`${title} 전체(이전 알람 포함) 보기`}
          >
            이전 알람 더보기 <span aria-hidden>→</span>
          </Link>
        )}
      </h2>
      <div className="alert-list">
        {alerts.length === 0 ? (
          <p>{emptyText}</p>
        ) : (
          <>
            {visibleAlerts.map((a) => (
              <AlertRow
                key={a.id}
                alert={a}
                activeId={activeId}
                showResolutionType={showResolutionType}
              />
            ))}
            {collapsible && (
              <button
                type="button"
                className="alert-list__toggle"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
              >
                {expanded ? "접기 ▲" : `${hiddenCount}건 더 보기 ▼`}
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function AlertRow({
  alert: a,
  activeId,
  showResolutionType,
}: {
  alert: AlertListItem;
  activeId?: number;
  showResolutionType?: boolean;
}) {
  return (
    <div
      className={`alert-item${a.id === activeId ? " alert-item--active" : ""}`}
    >
      <Link href={`/alerts/${a.id}`}>
        <span className="alert-item__id">[{a.id}]</span>
        <span className="alert-item__badges">
          <SeverityBadge severity={a.severity} />
          {showResolutionType && a.resolutionType && (
            <ResolutionBadge type={a.resolutionType} />
          )}
        </span>
        <span className="alert-item__name">{a.name}</span>
        <span className="alert-item__time">{diffForHumans(a.lastActivityAt)}</span>
      </Link>
    </div>
  );
}

function SeverityBadge({ severity }: { severity: string }) {
  const cls = ["critical", "warning", "info"].includes(severity)
    ? `severity severity--${severity}`
    : "severity";
  return <span className={cls}>{severity}</span>;
}

function ResolutionBadge({ type }: { type: "manual" | "auto" }) {
  // manual = AI 가 만든 해결책을 적용해서 닫힌 알람
  // auto   = 아무 조치도 안 했는데 Alertmanager 가 알아서 해소
  return (
    <span
      className={`resolution resolution--${type}`}
      title={type === "manual" ? "AI 해결책을 적용해 해결됨" : "별도 조치 없이 자가 회복됨"}
    >
      {type === "manual" ? "AI 조치" : "자가 회복"}
    </span>
  );
}

// STATUS_SECTION_TITLES 는 ./sectionTitles 에서 직접 import 하거나, 본 파일의 re-export 를 사용.
