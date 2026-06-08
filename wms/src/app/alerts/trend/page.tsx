import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { getMonthlyTrend } from "@/lib/stats";
import AutoRefresh from "../AutoRefresh";
import MonthlyChart from "./MonthlyChart";

export const dynamic = "force-dynamic";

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

export default async function TrendPage() {
  const session = await getSession();
  if (!session) redirect("/login");

  const months = await getMonthlyTrend(session.userId);
  const grandTotal = months.reduce((s, m) => s + m.total, 0);

  return (
    <div className="wms-page wms-page--wide">
      <div className="top-bar top-bar--detail">
        <Link className="back" href="/alerts">
          &laquo; 대시보드로
        </Link>
      </div>

      <header className="status-detail-header">
        <div className="status-detail-header__chip" style={{ background: "#2563eb" }}>
          알람 발생 추이 (월별)
        </div>
        <div className="status-detail-header__count">
          누적 <strong>{grandTotal}</strong>건 · {months.length}개월
        </div>
      </header>

      <div className="trend-grid">
        {months.map((m) => {
          const [y, mm] = m.month.split("-");
          const label = `${y}년 ${MONTH_LABEL_KO[Number(mm) - 1]}`;
          return (
            <section className="dashboard__panel trend-month" key={m.month}>
              <div className="trend-month__header">
                <div className="dashboard__panel-title" style={{ marginBottom: 0 }}>
                  {label}
                </div>
                <div className="trend-month__total">
                  <strong>{m.total}</strong>건
                </div>
              </div>
              <MonthlyChart data={m.days} />
              <details className="trend-month__details">
                <summary>전체 일자 보기 ({m.days.length}일)</summary>
                <ul className="trend-month__days">
                  {m.days.map((d) => {
                    // 알람이 발생한 날만 링크로 노출 — 0건인 날은 비활성 시각 처리.
                    const dayLabel = `${d.date.slice(-2)}일`;
                    if (d.count > 0) {
                      return (
                        <li key={d.date} className="trend-day trend-day--has">
                          <Link
                            href={`/alerts/daily/${d.date}`}
                            className="trend-day__link"
                            title={`${d.date} 발생 알람 보기`}
                          >
                            <span className="trend-day__date">{dayLabel}</span>
                            <span className="trend-day__count">{d.count}</span>
                          </Link>
                        </li>
                      );
                    }
                    return (
                      <li key={d.date} className="trend-day">
                        <span className="trend-day__date">{dayLabel}</span>
                        <span className="trend-day__count">{d.count}</span>
                      </li>
                    );
                  })}
                </ul>
              </details>
            </section>
          );
        })}
      </div>

      <AutoRefresh intervalMs={30000} />
    </div>
  );
}
