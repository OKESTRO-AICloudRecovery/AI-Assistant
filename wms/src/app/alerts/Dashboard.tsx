import Link from "next/link";
import { CategoryBarChart, DailyTrendChart } from "./DashboardCharts";
import {
  STATUS_COLOR,
  STATUS_LABEL,
  type AlertStatus,
  type DashboardStats,
} from "@/lib/stats";

// 메인 페이지 상단의 대시보드 — 상태 카드 5개 + 해결률 + Top 5 + 7일 추이.
// 각 상태 카드(및 해결률 카드)는 클릭 시 /alerts/status/[status] 로 이동.
export default function Dashboard({ stats }: { stats: DashboardStats }) {
  const pct = Math.round(stats.resolutionRate * 100);

  return (
    <section className="dashboard">
      <div className="dashboard__cards">
        <StatusCard
          status="unseen"
          label={STATUS_LABEL.unseen}
          value={stats.counts.unseen}
          color={STATUS_COLOR.unseen}
        />
        <StatusCard
          status="regenerating"
          label={STATUS_LABEL.regenerating}
          value={stats.counts.regenerating}
          color={STATUS_COLOR.regenerating}
        />
        <StatusCard
          status="in_progress"
          label={STATUS_LABEL.in_progress}
          value={stats.counts.in_progress}
          color={STATUS_COLOR.in_progress}
        />
        <StatusCard
          status="done"
          label={STATUS_LABEL.done}
          value={stats.counts.done}
          color={STATUS_COLOR.done}
        />
        <StatusCard
          status="resolved"
          label={STATUS_LABEL.resolved}
          value={stats.counts.resolved}
          color={STATUS_COLOR.resolved}
        />
      </div>

      <div className="dashboard__row">
        <Link href="/alerts/status/resolved" className="dashboard__panel dashboard__panel--rate dashboard__panel--link">
          <div className="dashboard__panel-title">해결률 →</div>
          <div className="rate">
            <div className="rate__value">
              {pct}
              <span className="rate__unit">%</span>
            </div>
            <div className="rate__meta">
              전체 {stats.total}건 중 해결 완료 {stats.counts.resolved}건
            </div>
            <div className="rate__bar" aria-hidden>
              <div className="rate__bar-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="resolution-stat">
              <span
                className="resolution-stat__chip resolution-stat__chip--manual"
                title="AI 해결책을 적용해 해결된 알람"
              >
                AI 조치 {stats.resolvedManual}
              </span>
              <span
                className="resolution-stat__chip resolution-stat__chip--auto"
                title="별도 조치 없이 자가 회복된 알람"
              >
                자가 회복 {stats.resolvedAuto}
              </span>
            </div>
          </div>
        </Link>

        <Link href="/alerts/categories" className="dashboard__panel dashboard__panel--link">
          <div className="dashboard__panel-title">자주 발생하는 알람 카테고리 →</div>
          <CategoryBarChart data={stats.topCategories} />
        </Link>

        <Link href="/alerts/trend" className="dashboard__panel dashboard__panel--link">
          <div className="dashboard__panel-title">최근 7일 발생 추이 →</div>
          <DailyTrendChart data={stats.daily} />
        </Link>
      </div>
    </section>
  );
}

function StatusCard({
  status,
  label,
  value,
  color,
}: {
  status: AlertStatus;
  label: string;
  value: number;
  color: string;
}) {
  return (
    <Link
      href={`/alerts/status/${status}`}
      className="status-card status-card--link"
      style={{ borderTopColor: color }}
    >
      <div className="status-card__label">{label}</div>
      <div className="status-card__value">{value}</div>
      <div className="status-card__cta">자세히 →</div>
    </Link>
  );
}
