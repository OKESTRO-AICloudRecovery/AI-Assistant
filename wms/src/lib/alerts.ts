import { prisma } from "./prisma";
import type { AlertStatus } from "./stats";
import { filterAlertsForOwner } from "./alertVisibility";

export type ResolutionType = "manual" | "auto" | null;

export type AlertListItem = {
  id: number;
  name: string;
  status: AlertStatus;
  severity: string;
  createdAt: Date;
  lastActivityAt: Date;
  resolutionType: ResolutionType;
};

export type AlertsByStatus = Record<AlertStatus, AlertListItem[]> & {
  // resolved 만 별도: 메인 대시보드에서는 최근 3일치만 카드로 보이고 나머지는 "전체 보기" 로 넘긴다.
  resolvedTotal: number;
};

// 메인 대시보드 카드에 보일 resolved 알람의 최대 범위. 이보다 오래된 건 카운트만 남고 카드는 잘린다.
const RESOLVED_RECENT_DAYS = 3;

// ownerId 를 넘기면 그 사용자가 등록한 노드에 매칭되는 알람만 반환한다.
// 어느 노드에도 매칭되지 않는 알람은 모든 사용자에게 노출 (안전망 — 누구도 못 보면 운영상 위험).
export async function listAlertsByStatus(ownerId?: string): Promise<AlertsByStatus> {
  const rows = await prisma.alert.findMany({
    include: { logs: { select: { updatedAt: true } } },
  });

  // 사용자별 필터 — 노드 owner 기준 매칭. ownerId 가 없으면 전체.
  const visibleRows = ownerId
    ? await filterAlertsForOwner(
        rows.map((a) => ({ id: a.id, instance: a.instance, labels: a.labels, ownerId: a.ownerId })),
        ownerId,
      ).then((ids) => rows.filter((a) => ids.has(a.id)))
    : rows;

  const items: AlertListItem[] = visibleRows.map((a) => {
    const logsMax = a.logs.reduce<Date | null>(
      (acc, l) => (acc && acc > l.updatedAt ? acc : l.updatedAt),
      null,
    );
    const rt = a.resolutionType;
    return {
      id: a.id,
      name: a.name,
      status: a.status as AlertStatus,
      severity: a.severity,
      createdAt: a.createdAt,
      lastActivityAt: logsMax ?? a.updatedAt,
      resolutionType: rt === "manual" || rt === "auto" ? rt : null,
    };
  });

  items.sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());

  const buckets: Record<AlertStatus, AlertListItem[]> = {
    unseen: [],
    regenerating: [],
    in_progress: [],
    done: [],
    resolved: [],
  };
  for (const it of items) {
    if (it.status in buckets) buckets[it.status].push(it);
  }

  // resolved 는 별도 자르기: 최근 7일 안의 lastActivityAt 만 카드로 노출.
  const resolvedTotal = buckets.resolved.length;
  const cutoff = Date.now() - RESOLVED_RECENT_DAYS * 24 * 60 * 60 * 1000;
  buckets.resolved = buckets.resolved.filter(
    (it) => it.lastActivityAt.getTime() >= cutoff,
  );

  return { ...buckets, resolvedTotal };
}
