import { prisma } from "./prisma";
import { filterAlertsForOwner } from "./alertVisibility";

// 상태 흐름:
//  unseen        : 알람 도착, 사용자 확인 전
//  regenerating  : 사용자가 거절 → n8n 이 새 plan 만드는 중
//  in_progress   : 사용자가 수락 → 해결책 적용 중
//  done          : 해결책 적용 완료, 단 Alertmanager 가 resolved 를 아직 보내지 않은 "확인 대기" 상태
//  resolved      : Alertmanager 가 resolved 를 보낸 최종 상태 ("진짜 해결됨")
export type AlertStatus =
  | "unseen"
  | "regenerating"
  | "in_progress"
  | "done"
  | "resolved";

export type StatusCounts = Record<AlertStatus, number>;

export type CategoryCount = { category: string; count: number };

export type DailyPoint = { date: string; count: number };

export type DashboardStats = {
  total: number;
  counts: StatusCounts;
  // "해결률" 은 Alertmanager 가 확정한 resolved 건만 분자로 사용. done(수행 완료)은 미반영.
  resolutionRate: number;
  // resolved 안에서 "사용자가 적용한 해결책 덕분(manual)" 과 "알람이 알아서 해소(auto)" 비율.
  // manual + auto + 마이그레이션 이전 NULL = counts.resolved 와 동일하지 않을 수 있다.
  resolvedManual: number;
  resolvedAuto: number;
  topCategories: CategoryCount[];
  daily: DailyPoint[];
};

const STATUSES: AlertStatus[] = [
  "unseen",
  "regenerating",
  "in_progress",
  "done",
  "resolved",
];

function emptyCounts(): StatusCounts {
  return { unseen: 0, regenerating: 0, in_progress: 0, done: 0, resolved: 0 };
}

// 카테고리는 알람의 풀네임(alert.name) 을 그대로 사용한다.
// DB 의 alerts.category 컬럼은 향후 별도 분류용으로 남겨두되, 통계에서는 무시.

export async function getDashboardStats(ownerId?: string): Promise<DashboardStats> {
  // 상태별 count + 카테고리 + 7일 추이를 한 번에 집계.
  // 알람 양이 크지 않다고 가정하고 단일 findMany 로 가져와 메모리에서 집계한다
  // (인덱스 추가 + 데이터 규모 작음을 전제). 규모 커지면 groupBy / raw SQL 로 교체.
  const sevenDaysAgo = new Date();
  sevenDaysAgo.setHours(0, 0, 0, 0);
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);

  const rawAll = await prisma.alert.findMany({
    select: {
      id: true,
      name: true,
      status: true,
      resolutionType: true,
      createdAt: true,
      instance: true,
      labels: true,
      ownerId: true,
    },
  });

  const all = ownerId
    ? await filterAlertsForOwner(
        rawAll.map((a) => ({ id: a.id, instance: a.instance, labels: a.labels, ownerId: a.ownerId })),
        ownerId,
      ).then((set) => rawAll.filter((a) => set.has(a.id)))
    : rawAll;

  const counts = emptyCounts();
  const catMap = new Map<string, number>();
  const dayMap = new Map<string, number>();
  let resolvedManual = 0;
  let resolvedAuto = 0;

  for (let i = 0; i < 7; i++) {
    const d = new Date(sevenDaysAgo);
    d.setDate(sevenDaysAgo.getDate() + i);
    dayMap.set(toDateKey(d), 0);
  }

  for (const a of all) {
    if (STATUSES.includes(a.status as AlertStatus)) {
      counts[a.status as AlertStatus] += 1;
    }
    if (a.status === "resolved") {
      if (a.resolutionType === "manual") resolvedManual += 1;
      else if (a.resolutionType === "auto") resolvedAuto += 1;
      // NULL(마이그레이션 이전 데이터)은 어느 쪽에도 집계하지 않는다.
    }
    // 카테고리는 알람 풀네임 그대로
    const cat = a.name;
    catMap.set(cat, (catMap.get(cat) ?? 0) + 1);

    if (a.createdAt >= sevenDaysAgo) {
      const key = toDateKey(a.createdAt);
      if (dayMap.has(key)) dayMap.set(key, (dayMap.get(key) ?? 0) + 1);
    }
  }

  const total = all.length;
  // 해결률은 Alertmanager 가 resolved 처리한 건만 분자에 둔다.
  // 수행만 완료(done)된 건은 알람이 실제로 해소된지 확인 안 되었으므로 제외.
  const resolutionRate = total > 0 ? counts.resolved / total : 0;

  const topCategories: CategoryCount[] = Array.from(catMap.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const daily: DailyPoint[] = Array.from(dayMap.entries())
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));

  return {
    total,
    counts,
    resolutionRate,
    resolvedManual,
    resolvedAuto,
    topCategories,
    daily,
  };
}

function toDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// 전체 카테고리(상한 없음) — 자세히 페이지에서 사용.
// 각 카테고리별 상태별 카운트와 총합을 함께 반환한다.
export type CategoryFullRow = {
  category: string;
  total: number;
  perStatus: StatusCounts;
};

export async function getAllCategories(ownerId?: string): Promise<CategoryFullRow[]> {
  const rawAll = await prisma.alert.findMany({
    select: { id: true, name: true, status: true, instance: true, labels: true, ownerId: true },
  });
  const all = ownerId
    ? await filterAlertsForOwner(
        rawAll.map((a) => ({ id: a.id, instance: a.instance, labels: a.labels, ownerId: a.ownerId })),
        ownerId,
      ).then((set) => rawAll.filter((a) => set.has(a.id)))
    : rawAll;
  const map = new Map<string, CategoryFullRow>();
  for (const a of all) {
    const key = a.name;
    let row = map.get(key);
    if (!row) {
      row = {
        category: key,
        total: 0,
        perStatus: emptyCounts(),
      };
      map.set(key, row);
    }
    row.total += 1;
    if (STATUSES.includes(a.status as AlertStatus)) {
      row.perStatus[a.status as AlertStatus] += 1;
    }
  }
  return Array.from(map.values()).sort((a, b) => b.total - a.total);
}

// 월별로 묶은 일자별 카운트 — /alerts/trend 페이지에서 사용.
// 데이터가 있는 가장 오래된 달부터 현재 달까지 모든 월 표시.
// 각 월은 1일~말일 전부 채워서(0 포함) 반환한다.
export type MonthlyDailyGroup = {
  month: string; // "YYYY-MM"
  total: number;
  days: { date: string; count: number }[];
};

export async function getMonthlyTrend(ownerId?: string): Promise<MonthlyDailyGroup[]> {
  const rawRows = await prisma.alert.findMany({
    select: { id: true, createdAt: true, instance: true, labels: true, ownerId: true },
    orderBy: { createdAt: "asc" },
  });
  const rows = ownerId
    ? await filterAlertsForOwner(
        rawRows.map((a) => ({ id: a.id, instance: a.instance, labels: a.labels, ownerId: a.ownerId })),
        ownerId,
      ).then((set) => rawRows.filter((a) => set.has(a.id)))
    : rawRows;
  if (rows.length === 0) {
    // 빈 경우 현재 달만 반환
    const now = new Date();
    return [buildMonth(now.getFullYear(), now.getMonth() + 1, new Map())];
  }

  // 일별 카운트 맵 — 데이터 기준
  const dayMap = new Map<string, number>();
  for (const r of rows) {
    const k = toDateKey(r.createdAt);
    dayMap.set(k, (dayMap.get(k) ?? 0) + 1);
  }

  // 첫 알람의 달부터 오늘이 속한 달까지 전부 만든다
  const first = rows[0].createdAt;
  const now = new Date();
  const startY = first.getFullYear();
  const startM = first.getMonth() + 1;
  const endY = now.getFullYear();
  const endM = now.getMonth() + 1;

  const months: MonthlyDailyGroup[] = [];
  let y = startY;
  let m = startM;
  while (y < endY || (y === endY && m <= endM)) {
    months.push(buildMonth(y, m, dayMap));
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  // 최신 월이 위로 오도록
  return months.reverse();
}

function buildMonth(
  y: number,
  m: number,
  dayMap: Map<string, number>,
): MonthlyDailyGroup {
  const last = new Date(y, m, 0).getDate(); // m 은 1-12, Date(y, m, 0) → m월의 마지막 날
  const monthKey = `${y}-${String(m).padStart(2, "0")}`;
  const days: { date: string; count: number }[] = [];
  let total = 0;
  for (let d = 1; d <= last; d++) {
    const key = `${monthKey}-${String(d).padStart(2, "0")}`;
    const count = dayMap.get(key) ?? 0;
    total += count;
    days.push({ date: key, count });
  }
  return { month: monthKey, total, days };
}

// 상태 라벨 — 한글 표기 통일.
// done 은 사용자가 해결책을 적용했지만 Alertmanager 의 resolved 알림은 아직 못 받은 "확인 대기" 단계.
export const STATUS_LABEL: Record<AlertStatus, string> = {
  unseen: "안 본 알람",
  regenerating: "해결책 재생성 중",
  in_progress: "수행 중",
  done: "수행 완료 (해결 확인 대기)",
  resolved: "해결 완료",
};

export const STATUS_COLOR: Record<AlertStatus, string> = {
  unseen: "#2563eb", // blue
  regenerating: "#f59e0b", // amber
  in_progress: "#0ea5e9", // sky
  done: "#14b8a6", // teal — 수행은 완료, 해결 확정 대기 중
  resolved: "#16a34a", // green — 진짜 해결됨
};
