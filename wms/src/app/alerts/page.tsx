import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { listAlertsByStatus } from "@/lib/alerts";
import { getDashboardStats } from "@/lib/stats";
import AutoRefresh from "./AutoRefresh";
import Dashboard from "./Dashboard";
import AlertListSection from "./AlertListSection";
import { STATUS_SECTION_TITLES } from "./sectionTitles";

export const dynamic = "force-dynamic";

export default async function AlertsIndex() {
  const session = await getSession();
  if (!session) redirect("/login");

  const [alertsByStatus, stats] = await Promise.all([
    listAlertsByStatus(session.userId),
    getDashboardStats(session.userId),
  ]);

  return (
    <div className="wms-page wms-page--wide">
      <h1>알람 관제 대시보드</h1>

      <Dashboard stats={stats} />

      {/* 1줄: 안 본 알람(폭 100%) — 가장 먼저 봐야 하는 영역이라 단독 행으로 분리.
          2줄: 해결책 재생성 중 / 수행 중 — 진행 중인 작업.
          3줄: 수행 완료(해결 확인 대기) / 해결 완료 — 최종 상태. */}
      <div className="alert-grid alert-grid--single">
        <AlertListSection
          title={STATUS_SECTION_TITLES.unseen.title}
          alerts={alertsByStatus.unseen}
          emptyText={STATUS_SECTION_TITLES.unseen.emptyText}
        />
      </div>
      <div className="alert-grid alert-grid--double">
        <AlertListSection
          title={STATUS_SECTION_TITLES.regenerating.title}
          alerts={alertsByStatus.regenerating}
          emptyText={STATUS_SECTION_TITLES.regenerating.emptyText}
        />
        <AlertListSection
          title={STATUS_SECTION_TITLES.in_progress.title}
          alerts={alertsByStatus.in_progress}
          emptyText={STATUS_SECTION_TITLES.in_progress.emptyText}
        />
      </div>
      <div className="alert-grid alert-grid--double">
        <AlertListSection
          title={STATUS_SECTION_TITLES.done.title}
          alerts={alertsByStatus.done}
          emptyText={STATUS_SECTION_TITLES.done.emptyText}
        />
        <AlertListSection
          title={STATUS_SECTION_TITLES.resolved.title}
          alerts={alertsByStatus.resolved}
          emptyText={STATUS_SECTION_TITLES.resolved.emptyText}
          showResolutionType
          seeMoreHref="/alerts/status/resolved"
          badgeText="3일 이내"
        />
      </div>

      <AutoRefresh intervalMs={5000} />
    </div>
  );
}
