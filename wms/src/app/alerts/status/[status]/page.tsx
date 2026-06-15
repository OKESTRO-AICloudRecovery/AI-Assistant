import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { alertKoSummary } from "@/lib/summary";
import { filterAlertsForOwner } from "@/lib/alertVisibility";
import {
  STATUS_COLOR,
  STATUS_LABEL,
  type AlertStatus,
} from "@/lib/stats";
import AutoRefresh from "../../AutoRefresh";
import PaginatedAlertTable, { type AlertTableItem } from "../../PaginatedAlertTable";

export const dynamic = "force-dynamic";

const VALID: AlertStatus[] = [
  "unseen",
  "regenerating",
  "in_progress",
  "done",
  "resolved",
];

function isValid(s: string): s is AlertStatus {
  return (VALID as string[]).includes(s);
}

export default async function StatusDetail({
  params,
}: {
  params: Promise<{ status: string }>;
}) {
  const session = await getSession();
  if (!session) redirect("/login");

  const { status } = await params;
  if (!isValid(status)) notFound();

  const rawRows = await prisma.alert.findMany({
    where: { status },
    include: {
      logs: {
        orderBy: { createdAt: "asc" },
        select: {
          updatedAt: true,
          plan: true,
          result: true,
          feedback: true,
          isApprove: true,
        },
      },
    },
  });

  // 본인이 등록한 노드에 매칭된 알람 + 어떤 노드에도 매칭 안 된 알람만 노출.
  const visibleIds = await filterAlertsForOwner(
    rawRows.map((a) => ({ id: a.id, instance: a.instance, labels: a.labels, ownerId: a.ownerId })),
    session.userId,
  );
  const rows = rawRows.filter((a) => visibleIds.has(a.id));

  const items = rows
    .map((a) => {
      const logsMax = a.logs.reduce<Date | null>(
        (acc, l) => (acc && acc > l.updatedAt ? acc : l.updatedAt),
        null,
      );
      const planCount = a.logs.filter((l) => l.plan).length;
      const rejectCount = a.logs.filter((l) => l.isApprove === false).length;
      return {
        id: a.id,
        name: a.name,
        severity: a.severity,
        instance: a.instance,
        category: a.category,
        resolutionType: a.resolutionType,
        koSummary: alertKoSummary({
          name: a.name,
          severity: a.severity,
          instance: a.instance,
          summary: a.summary,
          koSummary: a.koSummary,
          annotations: a.annotations,
          alertSummary: a.alertSummary,
        }),
        lastActivityAt: logsMax ?? a.updatedAt,
        createdAt: a.createdAt,
        planCount,
        rejectCount,
      };
    })
    .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());

  const label = STATUS_LABEL[status];
  const color = STATUS_COLOR[status];

  // "수행 완료 (해결 확인 대기)" 페이지: 마지막 활동 후 10분 넘게 resolved 가 안 오면
  // 실제로는 해결되지 않았을 수 있다는 안내를 띄운다. 행 단위로도 같은 기준으로 경고 표시.
  const STALE_THRESHOLD_MS = 10 * 60 * 1000;
  const now = Date.now();
  const isDoneStatus = status === "done";
  const staleCount = isDoneStatus
    ? items.filter((a) => now - a.lastActivityAt.getTime() >= STALE_THRESHOLD_MS).length
    : 0;

  // 클라이언트 표 컴포넌트로 넘길 직렬화 안전 형태 (Date → ISO).
  const tableItems: AlertTableItem[] = items.map((a) => ({
    id: a.id,
    name: a.name,
    severity: a.severity,
    instance: a.instance,
    koSummary: a.koSummary ?? "",
    lastActivityAt: a.lastActivityAt.toISOString(),
    planCount: a.planCount,
    rejectCount: a.rejectCount,
    resolutionType: (a.resolutionType as "manual" | "auto" | null) ?? null,
  }));

  return (
    <div className="wms-page wms-page--wide">
      <div className="top-bar top-bar--detail">
        <Link className="back" href="/alerts">
          &laquo; 대시보드로
        </Link>
      </div>

      <header className="status-detail-header" style={{ borderColor: color }}>
        <div className="status-detail-header__chip" style={{ background: color }}>
          {label}
        </div>
        <div className="status-detail-header__count">
          전체 <strong>{items.length}</strong>건
          {isDoneStatus && staleCount > 0 && (
            <span className="status-detail-header__stale">
              · 10분 경과 <strong>{staleCount}</strong>건
            </span>
          )}
        </div>
      </header>

      {isDoneStatus && (
        <div className="box stale-notice" role="note">
          <strong>안내</strong> — 해결책 수행을 완료한 뒤 10분이 지나도 Alertmanager 가
          resolved 알림을 보내지 않으면 실제로 문제가 해결되지 않았을 수 있습니다. 해당
          알람은 직접 점검해 보세요. (10분 경과한 항목은 행에 표시됩니다.)
        </div>
      )}

      <PaginatedAlertTable items={tableItems} variant="status" status={status} />

      <AutoRefresh intervalMs={10000} />
    </div>
  );
}
