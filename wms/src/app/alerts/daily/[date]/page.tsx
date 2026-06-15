import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { alertKoSummary } from "@/lib/summary";
import { type AlertStatus } from "@/lib/stats";
import { filterAlertsForOwner } from "@/lib/alertVisibility";
import AutoRefresh from "../../AutoRefresh";
import PaginatedAlertTable, { type AlertTableItem } from "../../PaginatedAlertTable";

export const dynamic = "force-dynamic";

// "YYYY-MM-DD" 만 허용. 그 외는 404.
function parseDateKey(s: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mm = Number(m[2]);
  const dd = Number(m[3]);
  if (!Number.isInteger(y) || !Number.isInteger(mm) || !Number.isInteger(dd)) return null;
  if (mm < 1 || mm > 12) return null;
  const last = new Date(y, mm, 0).getDate();
  if (dd < 1 || dd > last) return null;
  return { y, m: mm, d: dd };
}

const MONTH_LABEL_KO = [
  "1월",
  "2월",
  "3월",
  "4월",
  "5월",
  "6월",
  "7월",
  "8월",
  "9월",
  "10월",
  "11월",
  "12월",
];

export default async function DailyAlertsPage({
  params,
}: {
  params: Promise<{ date: string }>;
}) {
  const session = await getSession();
  if (!session) redirect("/login");

  const { date: dateStr } = await params;
  const parsed = parseDateKey(dateStr);
  if (!parsed) notFound();

  // 로컬 시간대 기준 해당 일자의 [00:00:00, 다음날 00:00:00)
  // stats.ts 의 일자 키와 동일한 기준(로컬 시간) 으로 맞춘다.
  const start = new Date(parsed.y, parsed.m - 1, parsed.d, 0, 0, 0, 0);
  const end = new Date(parsed.y, parsed.m - 1, parsed.d + 1, 0, 0, 0, 0);

  const rawRows = await prisma.alert.findMany({
    where: { createdAt: { gte: start, lt: end } },
    include: {
      logs: {
        orderBy: { createdAt: "asc" },
        select: {
          updatedAt: true,
          plan: true,
          isApprove: true,
        },
      },
    },
  });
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
        status: a.status as AlertStatus,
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
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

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
    status: a.status,
  }));

  const title = `${parsed.y}년 ${MONTH_LABEL_KO[parsed.m - 1]} ${parsed.d}일`;

  return (
    <div className="wms-page wms-page--wide">
      <div className="top-bar top-bar--detail">
        <Link className="back" href="/alerts/trend">
          &laquo; 월별 추이로
        </Link>
      </div>

      <header className="status-detail-header">
        <div className="status-detail-header__chip" style={{ background: "#2563eb" }}>
          {title} 발생 알람
        </div>
        <div className="status-detail-header__count">
          전체 <strong>{items.length}</strong>건
        </div>
      </header>

      <PaginatedAlertTable items={tableItems} variant="daily" />

      <AutoRefresh intervalMs={30000} />
    </div>
  );
}
