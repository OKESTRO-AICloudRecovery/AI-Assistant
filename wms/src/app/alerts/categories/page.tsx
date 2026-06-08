import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { getAllCategories, STATUS_LABEL } from "@/lib/stats";
import AutoRefresh from "../AutoRefresh";
import CategoriesChart from "./CategoriesChart";

export const dynamic = "force-dynamic";

export default async function CategoriesPage() {
  const session = await getSession();
  if (!session) redirect("/login");

  const rows = await getAllCategories(session.userId);
  const chartData = rows.map((r) => ({ category: r.category, count: r.total }));
  const grandTotal = rows.reduce((s, r) => s + r.total, 0);

  return (
    <div className="wms-page wms-page--wide">
      <div className="top-bar top-bar--detail">
        <Link className="back" href="/alerts">
          &laquo; 대시보드로
        </Link>
      </div>

      <header className="status-detail-header">
        <div className="status-detail-header__chip" style={{ background: "#2563eb" }}>
          전체 알람 카테고리
        </div>
        <div className="status-detail-header__count">
          종류 <strong>{rows.length}</strong>건 · 누적 <strong>{grandTotal}</strong>건
        </div>
      </header>

      <section className="dashboard__panel" style={{ marginBottom: 24 }}>
        <div className="dashboard__panel-title">카테고리별 발생 횟수 (전체)</div>
        <CategoriesChart data={chartData} />
      </section>

      {rows.length > 0 && (
        <table className="alert-table">
          <thead>
            <tr>
              <th>카테고리 (알람명)</th>
              <th className="num">총 발생</th>
              <th className="num">{STATUS_LABEL.unseen}</th>
              <th className="num">{STATUS_LABEL.regenerating}</th>
              <th className="num">{STATUS_LABEL.in_progress}</th>
              <th className="num">{STATUS_LABEL.done}</th>
              <th className="num">{STATUS_LABEL.resolved}</th>
              <th className="num">해결률</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              // 해결률은 Alertmanager 가 확정한 resolved 만 분자에 둔다 — done 은 미반영.
              const rate =
                r.total > 0
                  ? Math.round((r.perStatus.resolved / r.total) * 100)
                  : 0;
              return (
                <tr key={r.category}>
                  <td>
                    <span className="name-link">{r.category}</span>
                  </td>
                  <td className="num">
                    <strong>{r.total}</strong>
                  </td>
                  <td className="num">{r.perStatus.unseen}</td>
                  <td className="num">{r.perStatus.regenerating}</td>
                  <td className="num">{r.perStatus.in_progress}</td>
                  <td className="num">{r.perStatus.done}</td>
                  <td className="num">{r.perStatus.resolved}</td>
                  <td className="num">{rate}%</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <AutoRefresh intervalMs={10000} />
    </div>
  );
}
